// The Keeper (ADR-0020): the only acceptor on the fixed endpoints. It binds the
// CLI socket at start, the main and onboarding ports on serving, and passes
// every connection unread to its Daemon Generation. It never reads a byte and
// never opens the store, so it stays free of Effect.

import { type ChildProcess, fork } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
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
	/** The Daemon Generation's entry module and arguments, forked with an IPC channel. */
	readonly daemon: {
		readonly modulePath: string;
		readonly args: readonly string[];
		/** The Keeper's own environment by default. */
		readonly env?: NodeJS.ProcessEnv;
	};
	readonly stderr: { write(text: string): void };
	/** Takes what the daemon sends off the link: the Keeper's own parent by default. */
	readonly relay?: (message: unknown) => void;
	/** Delivers SIGTERM and SIGINT: the Keeper's own process by default. */
	readonly signals?: Pick<NodeJS.EventEmitter, "on" | "off">;
}

/** What the Keeper holds: its listeners and the connections not yet passed on. */
interface Keeper {
	readonly socketPath: string;
	readonly stderr: KeeperOptions["stderr"];
	readonly listeners: Server[];
	readonly held: Array<{ endpoint: KeeperEndpoint; socket: Socket }>;
	/** Set once the daemon serves; connections then go straight to it. */
	routeTo?: ChildProcess;
	/** The one Step-down sent to the daemon; it decides the Keeper's exit code. */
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

/** Accepts on an endpoint, holding each connection until the daemon serves. */
const bind = async (
	keeper: Keeper,
	endpoint: KeeperEndpoint,
	target: ListenOptions,
) => {
	const server = await listen(target, (socket) => {
		socket.on("error", () => socket.destroy());
		if (keeper.routeTo) pass(keeper.routeTo, endpoint, socket);
		else keeper.held.push({ endpoint, socket });
	});
	server.on("error", (error) =>
		keeper.stderr.write(`Keeper ${endpoint} listener: ${error.message}\n`),
	);
	keeper.listeners.push(server);
	return server;
};

const bindCli = async (keeper: Keeper): Promise<boolean> => {
	try {
		// A first start finds no config directory; the daemon would create it too late.
		mkdirSync(dirname(keeper.socketPath), { recursive: true });
		await bind(keeper, "cli", { path: keeper.socketPath });
		chmodSync(keeper.socketPath, 0o600);
		return true;
	} catch (error) {
		keeper.stderr.write(
			`Could not bind ${keeper.socketPath}: ${String(error)}\n`,
		);
		for (const server of keeper.listeners) server.close();
		return false;
	}
};

const send = (daemon: ChildProcess, message: KeeperMessage) => {
	if (daemon.connected) daemon.send(message);
};

/** Binds the ports the daemon asks for, tells it which it got, then routes to it. */
const serve = async (
	keeper: Keeper,
	daemon: ChildProcess,
	endpoints: Partial<Record<PortEndpoint, PortRequest>>,
) => {
	const bindings: Partial<Record<PortEndpoint, PortBinding>> = {};
	for (const [endpoint, request] of Object.entries(endpoints) as Array<
		[PortEndpoint, PortRequest]
	>) {
		const target = bindTarget(endpoint, request, bindings);
		try {
			const server = await bind(keeper, endpoint, target);
			bindings[endpoint] = { port: (server.address() as AddressInfo).port };
		} catch (error) {
			bindings[endpoint] = { bindError: describeBindError(error, target) };
		}
	}
	// Always before the first connection, so the daemon knows its ports.
	send(daemon, { keeper: "listening", endpoints: bindings });
	// The daemon fails its start on a bind error and exits; until then nothing is routed.
	if (Object.values(bindings).some((binding) => "bindError" in binding)) return;
	keeper.routeTo = daemon;
	for (const { endpoint, socket } of keeper.held.splice(0))
		pass(daemon, endpoint, socket);
};

/** Asks the daemon to step down, once: the first request decides. */
const stepDown = (
	keeper: Keeper,
	daemon: ChildProcess,
	keepChildren: boolean,
) => {
	if (keeper.stepDown) return;
	keeper.stepDown = { keepChildren };
	send(daemon, { keeper: "stepDown", keepChildren });
};

/**
 * ADR-0012: 0 is a full stop and stays stopped, 75 a signal or restart and is
 * restarted, and 1 a daemon that exited unasked, as a failed start.
 */
const exitCode = ({ stepDown }: Keeper): number =>
	!stepDown ? 1 : stepDown.keepChildren ? SUPERVISED_RESTART_EXIT_CODE : 0;

/** Answers the daemon on the link; anything else is for whoever started the Keeper. */
const answer =
	(keeper: Keeper, daemon: ChildProcess, relay: (message: unknown) => void) =>
	(message: unknown) => {
		if (!isLinkMessage<DaemonMessage>(message)) return relay(message);
		if (message.keeper === "warmed") {
			recordBuild(keeper.socketPath, message.buildId);
			send(daemon, { keeper: "takeOver" });
		} else if (message.keeper === "serving")
			void serve(keeper, daemon, message.endpoints);
		// Until the Replace (conduit-test-sxfe9.8), a replace restarts as a signal does.
		else stepDown(keeper, daemon, message.ask === "replace");
	};

/**
 * Forks the Daemon Generation and serves it until it exits, with the Keeper's
 * exit code. SIGTERM and SIGINT step it down keeping its children; the terminal
 * sends SIGINT to the whole group, so the daemon ignores its own copy. A second
 * SIGINT kills the daemon and exits at once.
 */
const runGeneration = async (
	keeper: Keeper,
	{
		daemon: { modulePath, args, env = process.env },
		relay = (message) => process.send?.(message),
		signals = process,
	}: KeeperOptions,
): Promise<number> => {
	const daemon = fork(modulePath, args, {
		env: { ...env, [KEEPER_DAEMON_ENV]: "1" },
	});
	daemon.on("message", answer(keeper, daemon, relay));
	let exit: (code: number) => void = () => {};
	const exited = new Promise<number>((resolve) => {
		exit = resolve;
	});
	const terminate = () => stepDown(keeper, daemon, true);
	const interrupt = () => {
		if (!keeper.stepDown) return terminate();
		daemon.kill("SIGKILL");
		exit(exitCode(keeper));
	};
	signals.on("SIGTERM", terminate);
	signals.on("SIGINT", interrupt);
	daemon.once("exit", () => exit(exitCode(keeper)));
	daemon.once("error", (error) => {
		keeper.stderr.write(`Could not start the daemon: ${error.message}\n`);
		exit(1);
	});
	try {
		return await exited;
	} finally {
		signals.off("SIGTERM", terminate);
		signals.off("SIGINT", interrupt);
	}
};

/** Closing removes the CLI socket file; the callback would wait on connections. */
const release = (keeper: Keeper) => {
	for (const server of keeper.listeners) server.close();
	for (const { socket } of keeper.held.splice(0)) socket.destroy();
	rmSync(daemonBuildPath(keeper.socketPath), { force: true });
};

/**
 * Serves one Daemon Generation and resolves the Keeper's exit code: its
 * Step-down's (1 when the daemon exits unasked, as when a port can't be bound),
 * or 1 when a server is already running or the CLI socket can't be bound.
 */
export async function runKeeper(options: KeeperOptions): Promise<number> {
	const { socketPath, stderr } = options;
	if (!(await claimSocket(socketPath))) {
		stderr.write(`A Conduit server is already listening at ${socketPath}.\n`);
		return 1;
	}
	const keeper: Keeper = { socketPath, stderr, listeners: [], held: [] };
	if (!(await bindCli(keeper))) return 1;
	try {
		return await runGeneration(keeper, options);
	} finally {
		release(keeper);
	}
}
