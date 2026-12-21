// The daemon's side of the Keeper link (ADR-0020). Under a Keeper, fromKeeper
// serves the connections the Keeper accepts and hands over. selfListen binds
// the fixed endpoints itself, for an in-process daemon that has no Keeper.

import { lstatSync, rmSync, type Stats } from "node:fs";
import { chmod, lstat } from "node:fs/promises";
import type { AddressInfo, Socket as NetSocket, Server } from "node:net";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import {
	Context,
	Deferred,
	Effect,
	Exit,
	FiberSet,
	Layer,
	pipe,
	type Scope,
} from "effect";
import { NetAddress } from "effect/net";
import { Socket, SocketServer } from "effect/socket";
import { isDaemonRunning } from "../../../daemon/daemon-utils.js";
import {
	bindTarget,
	type DaemonMessage,
	describeBindError,
	isLinkMessage,
	type KeeperEndpoint,
	type KeeperMessage,
	type PortBinding,
	type PortEndpoint,
	type PortRequest,
} from "../../../keeper/protocol.js";
import { SERVER_BUILD_ID } from "../../../server/build-update.js";
import { isRecord } from "../../../utils.js";

/** A server that never listens itself, and the port it asks for. */
export type ServedEndpoint = PortRequest & { readonly server: Server };

export class KeeperLink extends Context.Service<
	KeeperLink,
	{
		/** Waits until this generation may take the store. */
		readonly takeOver: Effect.Effect<void>;
		/** The CLI socket's server, for the RPC loop to run. */
		readonly cliServer: Effect.Effect<
			SocketServer.SocketServer["Service"],
			unknown,
			Scope.Scope
		>;
		/** Puts each server on its endpoint and reports the port it got, or why it got none. */
		readonly serve: (
			endpoints: Partial<Record<PortEndpoint, ServedEndpoint>>,
		) => Effect.Effect<
			Partial<Record<PortEndpoint, PortBinding>>,
			never,
			Scope.Scope
		>;
	}
>()("KeeperLink") {}

const servedEntries = (
	endpoints: Partial<Record<PortEndpoint, ServedEndpoint>>,
) => Object.entries(endpoints) as Array<[PortEndpoint, ServedEndpoint]>;

/**
 * A SocketServer over sockets the Keeper hands in. Sockets that arrive before
 * the RPC loop runs wait for it, as NodeSocketServer's own pending ones do.
 */
const handedSocketServer = (socketPath: string) => {
	const pending = new Set<NetSocket>();
	const wait = (socket: NetSocket) => {
		pending.add(socket);
		socket.once("close", () => pending.delete(socket));
	};
	let onConnection = wait;
	const run = <R, E, _>(
		handler: (socket: Socket.Socket) => Effect.Effect<_, E, R>,
	): Effect.Effect<never, SocketServer.SocketServerError, R> =>
		Effect.scoped(
			Effect.gen(function* () {
				const runFork = yield* FiberSet.makeRuntime<R>();
				onConnection = (conn) => {
					pipe(
						NodeSocket.fromDuplex(
							Effect.acquireRelease(
								Effect.suspend(() =>
									conn.closed
										? Effect.fail(
												new Socket.SocketError({
													reason: new Socket.SocketCloseError({ code: 1000 }),
												}),
											)
										: Effect.succeed(conn),
								),
								(open) =>
									Effect.sync(() => {
										if (!open.closed) open.destroySoon();
									}),
							),
							{ tlsServer: true },
						),
						Effect.flatMap(handler),
						Effect.catchCause((cause) =>
							Effect.logDebug("CLI connection ended", cause),
						),
						Effect.provideService(NodeSocket.NetSocket, conn),
						runFork,
					);
				};
				yield* Effect.addFinalizer(() =>
					Effect.sync(() => {
						onConnection = wait;
					}),
				);
				for (const socket of pending) {
					pending.delete(socket);
					onConnection(socket);
				}
				return yield* Effect.never;
			}),
		);
	return {
		server: SocketServer.SocketServer.of({
			address: NetAddress.unixPathAddress(socketPath),
			run,
		}),
		accept: (socket: NetSocket) => {
			socket.pause();
			onConnection(socket);
		},
	};
};

/** The daemon's end of its Keeper's IPC channel. */
export type KeeperChannel = Pick<NodeJS.EventEmitter, "on" | "off" | "once"> & {
	readonly send?: (message: DaemonMessage) => unknown;
};

/** What the Keeper's messages settle, and where its connections go. */
interface LinkState {
	readonly takenOver: Deferred.Deferred<void>;
	readonly listening: Deferred.Deferred<
		Partial<Record<PortEndpoint, PortBinding>>
	>;
	readonly routes: Map<KeeperEndpoint, (socket: NetSocket) => void>;
}

/** Gives a handed connection to its endpoint's server; one nothing serves is dropped. */
const route = (
	routes: LinkState["routes"],
	endpoint: KeeperEndpoint,
	socket: NetSocket,
) => {
	socket.on("error", () => socket.destroy());
	const accept = routes.get(endpoint);
	if (accept) accept(socket);
	else socket.destroy();
};

/** Takes one message from the Keeper; a connection's socket comes with it. */
const receive = (link: LinkState) => (message: unknown, handle: unknown) => {
	if (!isLinkMessage<KeeperMessage>(message)) return;
	if (message.keeper === "takeOver")
		Deferred.doneUnsafe(link.takenOver, Exit.void);
	else if (message.keeper === "listening")
		Deferred.doneUnsafe(link.listening, Exit.succeed(message.endpoints));
	else if (message.keeper === "connection")
		route(link.routes, message.endpoint, handle as NetSocket);
	// stepDown is conduit-test-sxfe9.7.
};

/** Listens to the Keeper for the layer's life. */
const listenTo = (
	channel: KeeperChannel,
	onMessage: (message: unknown, handle: unknown) => void,
) => {
	// Without its Keeper nothing reaches this daemon, so it shuts down as on SIGTERM.
	const orphaned = () => process.kill(process.pid, "SIGTERM");
	return Effect.acquireRelease(
		Effect.sync(() => {
			channel.on("message", onMessage);
			channel.once("disconnect", orphaned);
		}),
		() =>
			Effect.sync(() => {
				channel.off("message", onMessage);
				channel.off("disconnect", orphaned);
			}),
	);
};

/**
 * Routes the Keeper's connections on each endpoint to its server until the
 * scope closes. A closed server takes no more, so the Keeper's are dropped.
 */
const routeServers = (
	routes: LinkState["routes"],
	endpoints: Partial<Record<PortEndpoint, ServedEndpoint>>,
) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			for (const [endpoint, { server }] of servedEntries(endpoints)) {
				// An HTTP server tracks connections, so close() can end them,
				// only once it has emitted listening.
				server.emit("listening");
				routes.set(endpoint, (socket) => server.emit("connection", socket));
			}
		}),
		() =>
			Effect.sync(() => {
				for (const [endpoint] of servedEntries(endpoints))
					routes.delete(endpoint);
			}),
	);

/** Serves through the Keeper that forked this daemon, over its IPC channel. */
export const fromKeeper = (
	socketPath: string,
	channel: KeeperChannel = process,
) =>
	Layer.effect(
		KeeperLink,
		Effect.gen(function* () {
			const cli = handedSocketServer(socketPath);
			const link: LinkState = {
				takenOver: yield* Deferred.make<void>(),
				listening:
					yield* Deferred.make<Partial<Record<PortEndpoint, PortBinding>>>(),
				routes: new Map([["cli", cli.accept]]),
			};
			yield* listenTo(channel, receive(link));
			const send = (message: DaemonMessage) =>
				Effect.sync(() => channel.send?.(message));
			return KeeperLink.of({
				takeOver: send({ keeper: "warmed", buildId: SERVER_BUILD_ID }).pipe(
					Effect.andThen(Deferred.await(link.takenOver)),
				),
				cliServer: Effect.succeed(cli.server),
				serve: (endpoints) =>
					routeServers(link.routes, endpoints).pipe(
						Effect.andThen(
							send({
								keeper: "serving",
								endpoints: Object.fromEntries(
									servedEntries(endpoints).map(([endpoint, { port, host }]) => [
										endpoint,
										{ port, host },
									]),
								),
							}),
						),
						Effect.andThen(Deferred.await(link.listening)),
					),
			});
		}),
	);

/** The CLI socket file left at this path, if any. */
const socketFile = (socketPath: string) =>
	Effect.tryPromise({
		try: () => lstat(socketPath),
		catch: (cause) => cause,
	}).pipe(
		Effect.catch((cause) =>
			isRecord(cause) && cause["code"] === "ENOENT"
				? Effect.succeed(null)
				: Effect.fail(cause),
		),
	);

/** Removes the file probed as stale, unless a start racing this one has bound since. */
const removeIfUnchanged = (socketPath: string, probed: Stats) =>
	Effect.try({
		try: () => {
			const current = lstatSync(socketPath, { throwIfNoEntry: false });
			if (
				current?.dev === probed.dev &&
				current.ino === probed.ino &&
				current.ctimeMs === probed.ctimeMs
			)
				rmSync(socketPath, { force: true });
		},
		catch: (cause) => cause,
	});

/** Clears a stale CLI socket file, or fails when a server still answers on it. */
const claimSocket = (socketPath: string) =>
	Effect.gen(function* () {
		const existing = yield* socketFile(socketPath);
		if (existing === null) return;
		if (yield* Effect.promise(() => isDaemonRunning(socketPath)))
			return yield* Effect.fail(
				new Error(`A Conduit server is already listening at ${socketPath}.`),
			);
		yield* removeIfUnchanged(socketPath, existing);
	});

/** Binds a server in this process: the port it got, or why it got none. */
const listenOn = (server: Server, target: PortRequest) =>
	Effect.callback<PortBinding>((resume) => {
		// Stays attached: a server error after binding must not go unhandled.
		server.on("error", (error) =>
			resume(Effect.succeed({ bindError: describeBindError(error, target) })),
		);
		server.listen(target.port, target.host, () =>
			resume(Effect.succeed({ port: (server.address() as AddressInfo).port })),
		);
	});

/** Binds the fixed endpoints in this process, for a daemon with no Keeper. */
export const selfListen = (socketPath: string) =>
	Layer.succeed(KeeperLink)({
		takeOver: Effect.void,
		cliServer: claimSocket(socketPath).pipe(
			// Closing the acquired net.Server removes its own Unix socket.
			Effect.andThen(NodeSocketServer.make({ path: socketPath })),
			Effect.tap(() =>
				Effect.tryPromise({
					try: () => chmod(socketPath, 0o600),
					catch: (cause) => cause,
				}),
			),
		),
		serve: (endpoints) =>
			Effect.reduce(
				servedEntries(endpoints),
				(): Partial<Record<PortEndpoint, PortBinding>> => ({}),
				(bound, [endpoint, { server, ...request }]) =>
					listenOn(server, bindTarget(endpoint, request, bound)).pipe(
						Effect.map((binding) => ({ ...bound, [endpoint]: binding })),
					),
			),
	});
