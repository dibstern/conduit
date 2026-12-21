// The daemon's side of the Keeper link (ADR-0020). Under a Keeper, fromKeeper
// serves the connections the Keeper accepts and hands over. selfListen binds
// the fixed endpoints itself, for an in-process daemon that has no Keeper.

import { lstatSync, rmSync } from "node:fs";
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
	Scope,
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

/** Serves through the Keeper that forked this daemon, over its IPC channel. */
export const fromKeeper = (socketPath: string) =>
	Layer.effect(
		KeeperLink,
		Effect.gen(function* () {
			const takenOver = yield* Deferred.make<void>();
			const listening =
				yield* Deferred.make<Partial<Record<PortEndpoint, PortBinding>>>();
			const cli = handedSocketServer(socketPath);
			const routes = new Map<KeeperEndpoint, (socket: NetSocket) => void>([
				["cli", cli.accept],
			]);
			const onMessage = (message: unknown, handle: unknown) => {
				if (!isLinkMessage<KeeperMessage>(message)) return;
				if (message.keeper === "takeOver")
					Deferred.doneUnsafe(takenOver, Exit.void);
				else if (message.keeper === "listening")
					Deferred.doneUnsafe(listening, Exit.succeed(message.endpoints));
				else if (message.keeper === "connection") {
					const socket = handle as NetSocket;
					socket.on("error", () => socket.destroy());
					const route = routes.get(message.endpoint);
					if (route) route(socket);
					else socket.destroy();
				}
				// stepDown is conduit-test-sxfe9.7.
			};
			// Without its Keeper nothing reaches this daemon, so it shuts down as on SIGTERM.
			const orphaned = () => process.kill(process.pid, "SIGTERM");
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					process.on("message", onMessage);
					process.once("disconnect", orphaned);
				}),
				() =>
					Effect.sync(() => {
						process.off("message", onMessage);
						process.off("disconnect", orphaned);
					}),
			);
			const send = (message: DaemonMessage) =>
				Effect.sync(() => process.send?.(message));
			return KeeperLink.of({
				takeOver: send({ keeper: "warmed", buildId: SERVER_BUILD_ID }).pipe(
					Effect.andThen(Deferred.await(takenOver)),
				),
				cliServer: Effect.succeed(cli.server),
				serve: (endpoints) =>
					Effect.gen(function* () {
						const requests: Partial<Record<PortEndpoint, PortRequest>> = {};
						for (const [endpoint, { server, port, host }] of servedEntries(
							endpoints,
						)) {
							// An HTTP server tracks connections, so close() can end them,
							// only once it has emitted listening.
							server.emit("listening");
							routes.set(endpoint, (socket) =>
								server.emit("connection", socket),
							);
							requests[endpoint] = { port, host };
						}
						// A closed server takes no more connections; the Keeper's are dropped.
						yield* Effect.addFinalizer(() =>
							Effect.sync(() => {
								for (const [endpoint] of servedEntries(endpoints))
									routes.delete(endpoint);
							}),
						);
						yield* send({ keeper: "serving", endpoints: requests });
						return yield* Deferred.await(listening);
					}),
			});
		}),
	);

/** Binds the fixed endpoints in this process, for a daemon with no Keeper. */
export const selfListen = (socketPath: string) =>
	Layer.succeed(KeeperLink)({
		takeOver: Effect.void,
		cliServer: Effect.gen(function* () {
			const existing = yield* Effect.tryPromise({
				try: () => lstat(socketPath),
				catch: (cause) => cause,
			}).pipe(
				Effect.catch((cause) =>
					isRecord(cause) && cause["code"] === "ENOENT"
						? Effect.succeed(null)
						: Effect.fail(cause),
				),
			);
			if (existing !== null) {
				if (yield* Effect.promise(() => isDaemonRunning(socketPath))) {
					return yield* Effect.fail(
						new Error(
							`A Conduit server is already listening at ${socketPath}.`,
						),
					);
				}
				yield* Effect.try({
					try: () => {
						// Only the stale file probed above: a start racing this one may have bound since.
						const current = lstatSync(socketPath, { throwIfNoEntry: false });
						if (
							current?.dev === existing.dev &&
							current.ino === existing.ino &&
							current.ctimeMs === existing.ctimeMs
						)
							rmSync(socketPath, { force: true });
					},
					catch: (cause) => cause,
				});
			}
			// Closing the acquired net.Server removes its own Unix socket.
			const server = yield* NodeSocketServer.make({ path: socketPath });
			yield* Effect.tryPromise({
				try: () => chmod(socketPath, 0o600),
				catch: (cause) => cause,
			});
			return server;
		}),
		serve: (endpoints) =>
			Effect.reduce(
				servedEntries(endpoints),
				(): Partial<Record<PortEndpoint, PortBinding>> => ({}),
				(bound, [endpoint, { server, ...request }]) =>
					Effect.callback<PortBinding>((resume) => {
						const target = bindTarget(endpoint, request, bound);
						// Stays attached: a server error after binding must not go unhandled.
						server.on("error", (error) =>
							resume(
								Effect.succeed({ bindError: describeBindError(error, target) }),
							),
						);
						server.listen(target.port, target.host, () =>
							resume(
								Effect.succeed({
									port: (server.address() as AddressInfo).port,
								}),
							),
						);
					}).pipe(Effect.map((binding) => ({ ...bound, [endpoint]: binding }))),
			),
	});
