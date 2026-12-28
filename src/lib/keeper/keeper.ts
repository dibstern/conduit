// The Keeper (ADR-0020): the only acceptor on the fixed endpoints. It binds the
// CLI socket at start, the main and onboarding ports when a Daemon Generation
// serves, and passes every connection unread to the generation it routes to.
// Each generation, the first boot's included, comes through a Replace, which
// overlaps the serving generation with the next; one lost unasked is restarted.
// It never reads a byte and never opens the store, so it stays free of Effect.

import { type ChildProcess, fork } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import {
	type AddressInfo,
	createConnection,
	createServer,
	type ListenOptions,
	type Server,
	type Socket,
} from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	bindTarget,
	type DaemonMessage,
	daemonBuildPath,
	describeBindError,
	isLinkMessage,
	KEEPER_DAEMON_ENV,
	type KeeperEndpoint,
	type KeeperMessage,
	type PortBinding,
	type PortEndpoint,
	type PortRequest,
	SUPERVISED_RESTART_EXIT_CODE,
} from "./protocol.js";

export interface KeeperOptions {
	/** The CLI socket, which the config directory names, so it binds at start. */
	readonly socketPath: string;
	/**
	 * The build the first generation runs, which the build record names until
	 * a generation takes over and names its own.
	 */
	readonly buildId: string;
	/** The Daemon Generation's entry module and arguments, forked with an IPC channel. */
	readonly daemon: {
		readonly modulePath: string;
		readonly args: readonly string[];
		/**
		 * The Keeper's own environment by default. CONDUIT_WARM_UP_MS and
		 * CONDUIT_STEP_DOWN_MS set the Replace's deadlines, CONDUIT_BACKOFF_MS
		 * the first restart's delay, and CONDUIT_HOLD_MS the hold cap.
		 */
		readonly env?: NodeJS.ProcessEnv;
	};
	/**
	 * The files the Keeper runs: a Replace that finds one changed exits 75, so
	 * the supervisor starts the new Keeper. This module and protocol.js by default.
	 */
	readonly ownFiles?: readonly string[];
	readonly stderr: { write(text: string): void };
	/** Takes what the daemon sends off the link: the Keeper's own parent by default. */
	readonly relay?: (message: unknown) => void;
	/** Delivers SIGTERM and SIGINT: the Keeper's own process by default. */
	readonly signals?: Pick<NodeJS.EventEmitter, "on" | "off">;
}

/** A forked Daemon Generation. */
interface Generation {
	readonly child: ChildProcess;
	/** Settles once the child has exited, or could not start. */
	readonly exited: Promise<void>;
	/** It sent warmed in time, so new connections wait for it. */
	warmed: boolean;
}

/** What the Keeper holds: its listeners, the connections not yet passed on, and its generations. */
interface Keeper {
	readonly socketPath: string;
	readonly stderr: KeeperOptions["stderr"];
	readonly daemon: KeeperOptions["daemon"];
	readonly relay: (message: unknown) => void;
	/**
	 * How long a candidate has to warm up, the generation it replaces to step
	 * down, the first restart to wait, and a connection to stay held.
	 */
	readonly deadlines: {
		readonly warmUp: number;
		readonly stepDown: number;
		readonly backoff: number;
		readonly hold: number;
	};
	/** True once the Keeper's own files changed on disk: a newer Keeper is built. */
	readonly updated: () => boolean;
	readonly ports: Map<
		PortEndpoint,
		{ readonly server: Server; readonly host: string }
	>;
	readonly held: Array<{ endpoint: KeeperEndpoint; socket: Socket }>;
	/** Settles runKeeper with the Keeper's exit code. */
	readonly finish: (code: number) => void;
	cli?: Server;
	/** The serving generation, until it exits. */
	serving: Generation | undefined;
	/** The next generation, while a Replace is in flight. */
	candidate: Generation | undefined;
	/** A replace asked for during a Replace, run once it ends. */
	replaceQueued: boolean;
	/** Restarts since a generation last served; each doubles the delay, up to 30s. */
	backoff: number;
	/** True once any generation finished its startup. Until then an exit is a failed start. */
	started: boolean;
	/** The Keeper's one stop decision; it decides the exit code. */
	stepDown?: { readonly keepChildren: boolean };
}

const socketAnswers = (path: string) =>
	new Promise<boolean>((resolve) => {
		const probe = createConnection(path);
		probe.once("connect", () => {
			probe.destroy();
			resolve(true);
		});
		probe.once("error", () => resolve(false));
	});

/** Clears a stale CLI socket file; false when a server still answers on it. */
const claimSocket = async (socketPath: string): Promise<boolean> => {
	const existing = lstatSync(socketPath, { throwIfNoEntry: false });
	if (!existing) return true;
	if (await socketAnswers(socketPath)) return false;
	try {
		// Only the stale file probed above: a start racing this one may have bound since.
		const current = lstatSync(socketPath, { throwIfNoEntry: false });
		if (current?.ino === existing.ino) unlinkSync(socketPath);
	} catch {
		// Another start removed it first; binding decides.
	}
	return true;
};

/**
 * Names the generation's build for the CLI, which refuses a mismatched one
 * before any RPC, and this Keeper's pid, which `conduit service` sees.
 */
const recordBuild = (socketPath: string, buildId: string) => {
	const path = daemonBuildPath(socketPath);
	writeFileSync(`${path}.tmp`, JSON.stringify({ buildId, pid: process.pid }), {
		mode: 0o600,
	});
	renameSync(`${path}.tmp`, path);
};

const listen = (
	target: ListenOptions,
	accept: (socket: Socket) => void,
): Promise<Server> =>
	new Promise((resolve, reject) => {
		const server = createServer({ pauseOnConnect: true }, accept);
		server.once("error", reject);
		server.listen(target, () => {
			server.off("error", reject);
			resolve(server);
		});
	});

const portOf = (server: Server) => (server.address() as AddressInfo).port;

/**
 * Nobody while a warmed candidate waits to take over, or once the serving
 * generation's channel closed: new connections wait for the next one.
 */
const routeTo = ({ serving, candidate }: Keeper) =>
	candidate?.warmed || !serving?.child.connected ? undefined : serving;

/** Hands a connection over unread. A daemon that is gone never took it. */
const pass = (
	daemon: ChildProcess,
	endpoint: KeeperEndpoint,
	socket: Socket,
) => {
	const message: KeeperMessage = { keeper: "connection", endpoint };
	if (!daemon.connected) socket.destroy();
	else daemon.send(message, socket, (error) => error && socket.destroy());
};

/** Holds a connection until a generation takes it, and closes it once held past the hold cap. */
const hold = (keeper: Keeper, endpoint: KeeperEndpoint, socket: Socket) => {
	const entry = { endpoint, socket };
	keeper.held.push(entry);
	setTimeout(() => {
		const index = keeper.held.indexOf(entry);
		if (index === -1) return;
		keeper.held.splice(index, 1);
		socket.destroy();
	}, keeper.deadlines.hold).unref();
};

/** Accepts on an endpoint, holding each connection until a generation takes it. */
const bind = async (
	keeper: Keeper,
	endpoint: KeeperEndpoint,
	target: ListenOptions,
) => {
	const server = await listen(target, (socket) => {
		socket.on("error", () => socket.destroy());
		const daemon = routeTo(keeper);
		if (daemon) pass(daemon.child, endpoint, socket);
		else hold(keeper, endpoint, socket);
	});
	server.on("error", (error) =>
		keeper.stderr.write(`Keeper ${endpoint} listener: ${error.message}\n`),
	);
	return server;
};

const bindCli = async (keeper: Keeper): Promise<boolean> => {
	try {
		// A first start finds no config directory; the daemon would create it too late.
		mkdirSync(dirname(keeper.socketPath), { recursive: true });
		keeper.cli = await bind(keeper, "cli", { path: keeper.socketPath });
		chmodSync(keeper.socketPath, 0o600);
		return true;
	} catch (error) {
		keeper.stderr.write(
			`Could not bind ${keeper.socketPath}: ${String(error)}\n`,
		);
		keeper.cli?.close();
		return false;
	}
};

/**
 * Puts an endpoint on the port asked for. One already there stays; a changed
 * one binds before the old one closes, and keeps the old one when it can't.
 */
const bindPort = async (
	keeper: Keeper,
	endpoint: PortEndpoint,
	target: PortRequest,
): Promise<PortBinding> => {
	const old = keeper.ports.get(endpoint);
	const oldPort = old && portOf(old.server);
	if (
		old &&
		old.host === target.host &&
		(target.port === 0 || target.port === oldPort)
	)
		return { port: portOf(old.server) };
	try {
		const server = await bind(keeper, endpoint, target);
		old?.server.close();
		keeper.ports.set(endpoint, { server, host: target.host });
		return { port: portOf(server) };
	} catch (error) {
		const bindError = describeBindError(error, target);
		return old ? { port: portOf(old.server), bindError } : { bindError };
	}
};

/** Binds the ports a generation serves on, and closes those it no longer asks for. */
const bindPorts = async (
	keeper: Keeper,
	requests: Partial<Record<PortEndpoint, PortRequest>>,
) => {
	const bindings: Partial<Record<PortEndpoint, PortBinding>> = {};
	for (const [endpoint, request] of Object.entries(requests) as Array<
		[PortEndpoint, PortRequest]
	>)
		bindings[endpoint] = await bindPort(
			keeper,
			endpoint,
			bindTarget(endpoint, request, bindings),
		);
	for (const [endpoint, { server }] of keeper.ports)
		if (!bindings[endpoint]) {
			server.close();
			keeper.ports.delete(endpoint);
		}
	return bindings;
};

const send = (daemon: ChildProcess, message: KeeperMessage) => {
	if (daemon.connected) daemon.send(message);
};

/** Resolves with the generation's next message of this kind: none if it exits or the deadline passes first. */
const hear = (
	{ child, exited }: Generation,
	kind: DaemonMessage["keeper"],
	deadline?: number,
) =>
	new Promise<DaemonMessage | undefined>((resolve) => {
		const onMessage = (message: unknown) => {
			if (isLinkMessage<DaemonMessage>(message) && message.keeper === kind)
				done(message);
		};
		const done = (message?: DaemonMessage) => {
			clearTimeout(timer);
			child.off("message", onMessage);
			resolve(message);
		};
		const timer =
			deadline === undefined ? undefined : setTimeout(done, deadline);
		child.on("message", onMessage);
		void exited.then(() => done());
	});

/** A candidate that holds nothing yet: killed at once. */
const kill = ({ child, exited }: Generation) => {
	child.kill("SIGKILL");
	return exited;
};

/** Steps the serving generation down, keeping its children, and SIGKILLs it at the deadline. */
const replaceServing = async (
	keeper: Keeper,
	{ child, exited }: Generation,
) => {
	send(child, { keeper: "stepDown", keepChildren: true });
	const timer = setTimeout(() => {
		keeper.stderr.write(
			`Daemon Generation ${child.pid} did not step down within ${keeper.deadlines.stepDown}ms, so it was killed.\n`,
		);
		child.kill("SIGKILL");
	}, keeper.deadlines.stepDown);
	await exited;
	clearTimeout(timer);
};

/**
 * ADR-0012: 0 is a full stop and stays stopped, 75 a signal or a self-update
 * and is restarted, and 1 a first start that failed before the main port bound.
 */
const exitCode = ({ stepDown }: Keeper): number =>
	!stepDown ? 1 : stepDown.keepChildren ? SUPERVISED_RESTART_EXIT_CODE : 0;

/**
 * The serving generation steps down, and so does a candidate taking over; any
 * other candidate holds nothing and is killed.
 */
const stopGenerations = (
	{ serving, candidate }: Keeper,
	message: KeeperMessage,
) => {
	// A warmed candidate's Replace has already stepped the serving generation down.
	if (serving && !candidate?.warmed) send(serving.child, message);
	if (candidate?.warmed && !serving) send(candidate.child, message);
	else candidate?.child.kill("SIGKILL");
};

/**
 * The Keeper's one stop decision; the first request wins. With no generation,
 * as during a backoff, the Keeper exits at once.
 */
const decide = (keeper: Keeper, keepChildren: boolean) => {
	if (keeper.stepDown) return;
	keeper.stepDown = { keepChildren };
	if (!keeper.serving && !keeper.candidate)
		return keeper.finish(exitCode(keeper));
	stopGenerations(keeper, { keeper: "stepDown", keepChildren });
};

/**
 * Nothing serves and no Replace is in flight. A Keeper that decided to stop, or
 * whose first generation never finished starting, exits. Any other restarts
 * the generation on the build on disk after a backoff, holding new connections.
 */
const recover = (keeper: Keeper) => {
	if (keeper.stepDown || !keeper.started)
		return keeper.finish(exitCode(keeper));
	const delay = Math.min(
		keeper.deadlines.backoff * 2 ** keeper.backoff++,
		30_000,
	);
	keeper.stderr.write(
		`No Daemon Generation serves; starting one in ${delay}ms.\n`,
	);
	setTimeout(() => {
		if (!keeper.stepDown) void replace(keeper);
	}, delay).unref();
};

/** Ends a Replace: routes to the generation serving, runs a queued one, or recovers with none left. */
const endReplace = (keeper: Keeper) => {
	keeper.candidate = undefined;
	const { serving } = keeper;
	if (!serving) return recover(keeper);
	for (const { endpoint, socket } of keeper.held.splice(0))
		pass(serving.child, endpoint, socket);
	if (keeper.replaceQueued && !keeper.stepDown) void replace(keeper);
};

/**
 * Warm-up: the candidate's warmed message, or none once it exited, missed the
 * deadline or a stop was decided; it is then killed, as it holds nothing yet.
 */
const warmUp = async (keeper: Keeper, candidate: Generation) => {
	const warmed = await hear(candidate, "warmed", keeper.deadlines.warmUp);
	if (warmed?.keeper === "warmed" && !keeper.stepDown) return warmed;
	const { child } = candidate;
	if (!keeper.stepDown)
		keeper.stderr.write(
			`Daemon Generation ${child.pid} ${child.exitCode !== null || child.signalCode !== null ? "exited during Warm-up" : `did not warm up within ${keeper.deadlines.warmUp}ms, so it was killed`}.\n`,
		);
	await kill(candidate);
	return undefined;
};

/**
 * Takeover: the candidate may hold the store from here, so it stops only by
 * stepping down. It serves once its endpoints are bound.
 */
const takeOver = async (
	keeper: Keeper,
	candidate: Generation,
	buildId: string,
) => {
	send(candidate.child, { keeper: "takeOver" });
	recordBuild(keeper.socketPath, buildId);
	const serving = await hear(candidate, "serving");
	if (serving?.keeper !== "serving") return;
	const bindings = await bindPorts(keeper, serving.endpoints);
	send(candidate.child, { keeper: "listening", endpoints: bindings });
	// An endpoint with no port fails the daemon's start, and it exits.
	if (Object.values(bindings).some((binding) => !("port" in binding)))
		await candidate.exited;
	else {
		keeper.serving = candidate;
		keeper.backoff = 0;
	}
};

/**
 * Spawns the next Daemon Generation and hands the endpoints to it once it has
 * warmed up and the serving one has exited. A candidate that fails before
 * Takeover leaves the serving generation serving, and tells it so. A newer
 * Keeper on disk steps down instead, keeping the children, and exits 75 for
 * its supervisor to start.
 */
const replace = async (keeper: Keeper): Promise<void> => {
	keeper.replaceQueued = false;
	if (keeper.updated()) {
		keeper.stderr.write("The Keeper was updated on disk, so it restarts.\n");
		return decide(keeper, true);
	}
	const candidate = spawn(keeper);
	keeper.candidate = candidate;
	const warmed = await warmUp(keeper, candidate);
	if (warmed) {
		candidate.warmed = true;
		if (keeper.serving) await replaceServing(keeper, keeper.serving);
		if (keeper.stepDown) await kill(candidate);
		else await takeOver(keeper, candidate, warmed.buildId);
	} else if (keeper.serving && !keeper.stepDown)
		send(keeper.serving.child, { keeper: "replaceFailed" });
	endReplace(keeper);
};

/** Its asks: ask{stop} only from the generation routed to; ask{replace} from the serving one. */
const hearAsk = (keeper: Keeper, from: Generation, ask: "replace" | "stop") => {
	// A generation not routed to is stepping down for a Replace; it answers from that.
	if (ask === "stop") {
		if (from === routeTo(keeper)) decide(keeper, false);
	} else if (from === keeper.serving && !keeper.stepDown) {
		if (keeper.candidate) keeper.replaceQueued = true;
		else void replace(keeper);
	}
};

/** The serving generation's exit, with no Replace in flight, leaves the Keeper to recover. */
const settle = (keeper: Keeper, generation: Generation) => {
	if (keeper.serving !== generation) return;
	keeper.serving = undefined;
	if (!keeper.candidate) recover(keeper);
};

/** Forks a Daemon Generation. Its asks reach the Keeper; anything else off the link goes up the relay. */
const spawn = (keeper: Keeper): Generation => {
	const { modulePath, args, env = process.env } = keeper.daemon;
	const child = fork(modulePath, args, {
		env: { ...env, [KEEPER_DAEMON_ENV]: "1" },
	});
	const generation: Generation = {
		child,
		warmed: false,
		exited: new Promise((resolve) => {
			child.once("exit", () => resolve());
			child.on("error", (error) => {
				// Only a child that never started exits without saying so.
				if (child.pid !== undefined)
					return keeper.stderr.write(
						`Daemon Generation ${child.pid}: ${error.message}\n`,
					);
				keeper.stderr.write(`Could not start the daemon: ${error.message}\n`);
				resolve();
			});
		}),
	};
	child.on("message", (message: unknown) => {
		if (!isLinkMessage<DaemonMessage>(message)) keeper.relay(message);
		else if (message.keeper === "started") keeper.started = true;
		else if (message.keeper === "ask") hearAsk(keeper, generation, message.ask);
	});
	void generation.exited.then(() => settle(keeper, generation));
	return generation;
};

/**
 * SIGTERM and SIGINT stop the Keeper, keeping the children. The terminal sends
 * SIGINT to the whole group, so a daemon ignores its own copy. A second SIGINT
 * kills every generation and exits at once. Returns the handlers' removal.
 */
const hearSignals = (
	keeper: Keeper,
	signals: NonNullable<KeeperOptions["signals"]>,
) => {
	const terminate = () => decide(keeper, true);
	const interrupt = () => {
		if (!keeper.stepDown) return terminate();
		keeper.serving?.child.kill("SIGKILL");
		keeper.candidate?.child.kill("SIGKILL");
		keeper.finish(exitCode(keeper));
	};
	signals.on("SIGTERM", terminate);
	signals.on("SIGINT", interrupt);
	return () => {
		signals.off("SIGTERM", terminate);
		signals.off("SIGINT", interrupt);
	};
};

/** The Keeper's deadlines, each from its `CONDUIT_*_MS` variable when set. */
const deadlinesFrom = (env: NodeJS.ProcessEnv): Keeper["deadlines"] => ({
	warmUp: Number(env["CONDUIT_WARM_UP_MS"]) || 30_000,
	stepDown: Number(env["CONDUIT_STEP_DOWN_MS"]) || 15_000,
	backoff: Number(env["CONDUIT_BACKOFF_MS"]) || 1_000,
	hold: Number(env["CONDUIT_HOLD_MS"]) || 30_000,
});

/** Closing removes the CLI socket file; the callback would wait on connections. */
const release = (keeper: Keeper) => {
	keeper.cli?.close();
	for (const { server } of keeper.ports.values()) server.close();
	for (const { socket } of keeper.held.splice(0)) socket.destroy();
	rmSync(daemonBuildPath(keeper.socketPath), { force: true });
};

/**
 * Serves Daemon Generations, one Replace at a time, and resolves the Keeper's
 * exit code: its stop decision's once the last generation exits (1 when the
 * first exits before the main port binds), or 1 when a server is already
 * running or the CLI socket can't be bound.
 */
export async function runKeeper({
	socketPath,
	buildId,
	stderr,
	daemon,
	relay = (message) => process.send?.(message),
	signals = process,
	ownFiles = [
		fileURLToPath(import.meta.url),
		fileURLToPath(new URL("./protocol.js", import.meta.url)),
	],
}: KeeperOptions): Promise<number> {
	if (!(await claimSocket(socketPath))) {
		stderr.write(`A Conduit server is already listening at ${socketPath}.\n`);
		return 1;
	}
	const read = () =>
		ownFiles.map((file) => {
			try {
				return readFileSync(file, "utf8");
			} catch {
				return "";
			}
		});
	const started = read();
	let finish: (code: number) => void = () => {};
	const finished = new Promise<number>((resolve) => {
		finish = resolve;
	});
	const keeper: Keeper = {
		socketPath,
		stderr,
		daemon,
		relay,
		deadlines: deadlinesFrom(daemon.env ?? process.env),
		updated: () => read().some((text, index) => text !== started[index]),
		ports: new Map(),
		held: [],
		finish,
		serving: undefined,
		candidate: undefined,
		replaceQueued: false,
		backoff: 0,
		started: false,
	};
	if (!(await bindCli(keeper))) return 1;
	// A CLI of another build is refused in the first Warm-up too. Not before the
	// bind: a start that loses the race would overwrite the winner's record.
	recordBuild(socketPath, buildId);
	const unhearSignals = hearSignals(keeper, signals);
	void replace(keeper);
	try {
		return await finished;
	} finally {
		unhearSignals();
		release(keeper);
	}
}
