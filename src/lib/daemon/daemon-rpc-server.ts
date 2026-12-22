import type { Socket as NetSocket } from "node:net";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { Context, Effect, Layer, Option } from "effect";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";
import { WsRpcGroup } from "../contracts/ws-rpc.js";
import { KeeperLink } from "../domain/daemon/Services/keeper-link.js";
import { withReadRequestContext } from "../domain/daemon/Services/read-request.js";
import type { WsRpcServerLayer } from "../server/ws-rpc.js";
import { RpcCaller } from "../server/ws-rpc.js";

/**
 * A write to a destroyed net.Socket returns false and never emits 'drain',
 * 'error' or 'close' again, so NodeSocket's writer waits on it for good.
 * RpcServer writes replies uninterruptibly, so one reply to a client that had
 * already gone hung daemon shutdown.
 */
export const failWritesAfterClose = (
	socket: Socket.Socket,
	conn: NetSocket,
): Socket.Socket => {
	const open = Effect.suspend(() =>
		conn.destroyed
			? Effect.fail(
					new Socket.SocketError({
						reason: new Socket.SocketWriteError({
							cause: new Error("socket closed"),
						}),
					}),
				)
			: Effect.void,
	);
	return Socket.make({
		reader: socket.reader,
		writer: Effect.map(socket.writer, (writer) => ({
			write: (chunk) => Effect.andThen(open, writer.write(chunk)),
			writeAll: (chunks) => Effect.andThen(open, writer.writeAll(chunks)),
		})),
	});
};

export interface DaemonRpcSocket {
	readonly socketPath: string;
	readonly drain: Effect.Effect<void>;
}

export class DaemonRpcSocketTag extends Context.Service<
	DaemonRpcSocketTag,
	DaemonRpcSocket
>()("DaemonRpcSocket") {}

/** Runs the RPC loop on the Keeper link's CLI socket, in the parent scope. */
export const makeDaemonRpcSocketLayer = <R>(
	socketPath: string,
	handlerLayer: Layer.Layer<Layer.Success<typeof WsRpcServerLayer>, never, R>,
	options: {
		readonly onClientCountChange?: (count: number) => void;
	} = {},
): Layer.Layer<
	DaemonRpcSocketTag,
	unknown,
	Exclude<R, RpcCaller> | KeeperLink
> =>
	Layer.effect(
		DaemonRpcSocketTag,
		Effect.gen(function* () {
			const server = yield* (yield* KeeperLink).cliServer;
			const clients = new Set<NetSocket>();
			const drain = Effect.sync(() => {
				for (const client of clients) client.destroy();
			});
			yield* Effect.addFinalizer(() => drain);
			const trackedServer = SocketServer.SocketServer.of({
				address: server.address,
				run: (handle) =>
					server.run((socket) =>
						Effect.scoped(
							Effect.gen(function* () {
								const client = yield* Effect.serviceOption(
									NodeSocket.NetSocket,
								);
								if (Option.isSome(client)) {
									clients.add(client.value);
									options.onClientCountChange?.(clients.size);
									yield* Effect.addFinalizer(() =>
										Effect.sync(() => {
											clients.delete(client.value);
											options.onClientCountChange?.(clients.size);
										}),
									);
								}
								return yield* handle(
									Option.isSome(client)
										? failWritesAfterClose(socket, client.value)
										: socket,
								).pipe(
									// The client hung up; RpcServer turns the socket error into a defect.
									Effect.catchDefect((defect) =>
										Socket.isSocketError(defect)
											? Effect.void
											: Effect.die(defect),
									),
								);
							}),
						),
					),
			});
			const protocol = yield* RpcServer.makeProtocolSocketServer.pipe(
				Effect.provideService(SocketServer.SocketServer, trackedServer),
				Effect.provide(RpcSerialization.layerNdjson),
			);
			yield* RpcServer.make(WsRpcGroup, {
				concurrency: 32,
				spanPrefix: "RpcServer",
			}).pipe(
				Effect.provideService(
					RpcServer.Protocol,
					withReadRequestContext(protocol),
				),
				Effect.provide(handlerLayer),
				Effect.provideService(RpcCaller, { kind: "cli" }),
				Effect.interruptible,
				Effect.forkScoped,
			);
			return { socketPath, drain };
		}),
	);
