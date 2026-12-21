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
} from "./protocol.js";

export interface KeeperOptions {
	/** The CLI socket, which the config directory names, so it binds at start. */
	readonly socketPath: string;
	/** The Daemon Generation's entry module and arguments, forked with an IPC channel. */
	readonly daemon: {
		readonly modulePath: string;
		readonly args: readonly string[];
	};
	readonly stderr: { write(text: string): void };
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

/**
 * Serves one Daemon Generation and resolves the Keeper's exit code: the
 * daemon's own (1 when a port can't be bound), or 1 when a server is already
 * running. Until Step-down, SIGTERM goes to the daemon and SIGINT is ignored,
 * as the terminal already delivers it to the whole process group.
 */
export async function runKeeper({
	socketPath,
	daemon: entry,
	stderr,
}: KeeperOptions): Promise<number> {
	const existing = lstatSync(socketPath, { throwIfNoEntry: false });
	if (existing && (await socketAnswers(socketPath))) {
		stderr.write(`A Conduit server is already listening at ${socketPath}.\n`);
		return 1;
	}
	try {
		// Only the stale file probed above: a start racing this one may have bound since.
		const current = lstatSync(socketPath, { throwIfNoEntry: false });
		if (existing && current?.ino === existing.ino) unlinkSync(socketPath);
	} catch {
		// Another start removed it first; binding decides.
	}

	const listeners: Server[] = [];
	const held: Array<{ endpoint: KeeperEndpoint; socket: Socket }> = [];
	let daemon: ChildProcess | undefined;
	let routing = false;

	const pass = (endpoint: KeeperEndpoint, socket: Socket) => {
		const message: KeeperMessage = { keeper: "connection", endpoint };
		// A daemon that is gone never took the socket.
		if (!daemon?.connected) socket.destroy();
		else daemon.send(message, socket, (error) => error && socket.destroy());
	};
	const accept = (endpoint: KeeperEndpoint) => (socket: Socket) => {
		socket.on("error", () => socket.destroy());
		if (routing) pass(endpoint, socket);
		else held.push({ endpoint, socket });
	};
	const bind = async (endpoint: KeeperEndpoint, target: ListenOptions) => {
		const server = await listen(target, accept(endpoint));
		server.on("error", (error) =>
			stderr.write(`Keeper ${endpoint} listener: ${error.message}\n`),
		);
		listeners.push(server);
		return server;
	};

	try {
		// A first start finds no config directory; the daemon would create it too late.
		mkdirSync(dirname(socketPath), { recursive: true });
		await bind("cli", { path: socketPath });
		chmodSync(socketPath, 0o600);
	} catch (error) {
		stderr.write(`Could not bind ${socketPath}: ${String(error)}\n`);
		for (const server of listeners) server.close();
		return 1;
	}

	const send = (message: KeeperMessage) => {
		if (daemon?.connected) daemon.send(message);
	};
	const serve = async (
		endpoints: Partial<Record<PortEndpoint, PortRequest>>,
	) => {
		const bindings: Partial<Record<PortEndpoint, PortBinding>> = {};
		for (const [endpoint, request] of Object.entries(endpoints) as Array<
			[PortEndpoint, PortRequest]
		>) {
			const target = bindTarget(endpoint, request, bindings);
			try {
				const server = await bind(endpoint, target);
				bindings[endpoint] = { port: (server.address() as AddressInfo).port };
			} catch (error) {
				bindings[endpoint] = { bindError: describeBindError(error, target) };
			}
		}
		// Always before the first connection, so the daemon knows its ports.
		send({ keeper: "listening", endpoints: bindings });
		// The daemon fails its start on a bind error and exits; until then nothing is routed.
		if (Object.values(bindings).some((binding) => "bindError" in binding))
			return;
		routing = true;
		for (const { endpoint, socket } of held.splice(0)) pass(endpoint, socket);
	};

	const forwardTerm = () => daemon?.kill("SIGTERM");
	const ignoreInterrupt = () => {};
	process.on("SIGTERM", forwardTerm);
	process.on("SIGINT", ignoreInterrupt);
	try {
		const child = fork(entry.modulePath, entry.args, {
			env: { ...process.env, [KEEPER_DAEMON_ENV]: "1" },
		});
		daemon = child;
		child.on("message", (message: unknown) => {
			// Anything not on the link is for whoever started the Keeper.
			if (!isLinkMessage<DaemonMessage>(message)) {
				process.send?.(message);
				return;
			}
			if (message.keeper === "warmed") {
				recordBuild(socketPath, message.buildId);
				send({ keeper: "takeOver" });
			} else if (message.keeper === "serving") void serve(message.endpoints);
		});
		return await new Promise<number>((resolve) => {
			child.once("exit", (code) => resolve(code ?? 1));
			child.once("error", (error) => {
				stderr.write(`Could not start the daemon: ${error.message}\n`);
				resolve(1);
			});
		});
	} finally {
		process.off("SIGTERM", forwardTerm);
		process.off("SIGINT", ignoreInterrupt);
		// Closing removes the CLI socket file; the callback would wait on connections.
		for (const server of listeners) server.close();
		for (const { socket } of held.splice(0)) socket.destroy();
		rmSync(daemonBuildPath(socketPath), { force: true });
	}
}
