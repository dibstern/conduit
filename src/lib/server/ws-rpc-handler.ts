import type { IncomingMessage } from "node:http";
import { type EventLoopUtilization, performance } from "node:perf_hooks";
import type { Duplex } from "node:stream";
import { TLSSocket } from "node:tls";
import { Context, Effect, type Fiber, Layer, Option, Tracer } from "effect";
import { NetAddress } from "effect/net";
import {
	type Rpc,
	type RpcGroup,
	type RpcMessage,
	RpcSerialization,
	RpcServer,
} from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";
import { Statement } from "effect/sql";
import type { WebSocket } from "ws";
import { pairedProtocol } from "../contracts/environment.js";

import { withReadRequestContext } from "../domain/daemon/Services/read-request.js";
import { SessionActivityTag } from "../domain/daemon/Services/session-activity.js";
import { SessionDirectory } from "../domain/daemon/Services/session-directory.js";
import {
	observeTurnTimelineSocketWrite,
	turnTimelineAwaitsSocketWrite,
} from "../domain/daemon/Services/turn-timeline.js";
import {
	makeWsTransportLive,
	type WsTransport,
	WsTransportTag,
} from "../domain/project-services/Layers/ws-transport-layer.js";
import * as Failure from "../effect/failure-classification.js";
import { ENV } from "../env.js";
import { isRecord } from "../utils.js";
import type { PairedAccess } from "./environment-access.js";
import { EventDelivery } from "./event-audiences.js";
import { CurrentEventDelivery } from "./event-delivery.js";
import { getClientIp, isLoopbackAddress } from "./http-utils.js";
import {
	BrowserRpcConnectionsTag,
	type DaemonRpcHandlers,
	makeRoutedWsRpcServerLayer,
	type ResolveRpcContext,
	RpcCaller,
	RpcPinChangeResponse,
	WsRpcGroup,
	type WsRpcServerLayer,
} from "./ws-rpc.js";

const RPC_CONNECTION_CONCURRENCY = 32;
// Private WebSocket code: the PIN changed; reconnect and authenticate again.
const RPC_PIN_CHANGED_CLOSE_CODE = 4001;

interface SlowRpcRequest {
	readonly method: string;
	readonly requestId: RpcMessage.RequestEncoded["id"];
	readonly projectSlug?: string;
	readonly sessionId?: string;
	readonly receivedAt: number;
	readonly loopAtReceipt: EventLoopUtilization;
	readonly kind: "request" | "stream-startup";
	startedAt?: number;
	sqlCount: number;
	sqlMs: number;
	finished: boolean;
}

const requestSqlStats = Context.Reference<SlowRpcRequest | undefined>(
	"conduit/server/requestSqlStats",
	{ defaultValue: () => undefined },
);

export const withSlowRpcLogging = (
	protocol: RpcServer.Protocol["Service"],
	thresholdMs = ENV.slowRpcMs,
): RpcServer.Protocol["Service"] => {
	if (thresholdMs === 0) return protocol;
	const pending = new Map<string, SlowRpcRequest>();
	const finish = (key: string, outcome: "success" | "failure" | "interrupt") =>
		Effect.suspend(() => {
			const request = pending.get(key);
			if (!request) return Effect.void;
			pending.delete(key);
			request.finished = true;
			const endedAt = performance.now();
			const totalMs = endedAt - request.receivedAt;
			if (totalMs < thresholdMs) return Effect.void;
			// Main-thread busy time over the request. Near totalMs means synchronous
			// work (this handler's or anyone's) filled it, not I/O waits.
			const loop = performance.eventLoopUtilization(request.loopAtReceipt);
			return Effect.logWarning("slow rpc").pipe(
				Effect.annotateLogs({
					method: request.method,
					requestId: request.requestId,
					...(request.projectSlug !== undefined && {
						projectSlug: request.projectSlug,
					}),
					...(request.sessionId !== undefined && {
						sessionId: request.sessionId,
					}),
					totalMs,
					queuedMs: (request.startedAt ?? endedAt) - request.receivedAt,
					sqlCount: request.sqlCount,
					sqlMs: request.sqlMs,
					outcome,
					kind: request.kind,
					loopActiveMs: loop.active,
					loopUtilization: loop.utilization,
				}),
			);
		});
	return {
		...protocol,
		run: (handle) =>
			protocol
				.run((clientId, message) => {
					if (
						message._tag !== "Request" ||
						typeof message.tag !== "string" ||
						(typeof message.id !== "string" &&
							typeof message.id !== "number") ||
						// Waits on the providers' quota endpoints by design, so its time
						// says nothing about the server.
						message.tag ===
							("QuotaForAccounts" satisfies Rpc.Tag<
								RpcGroup.Rpcs<typeof WsRpcGroup>
							>)
					)
						return handle(clientId, message);
					const payload = isRecord(message.payload) ? message.payload : {};
					const request: SlowRpcRequest = {
						method: message.tag,
						requestId: message.id,
						...(typeof payload["projectSlug"] === "string" && {
							projectSlug: payload["projectSlug"],
						}),
						...(typeof payload["sessionId"] === "string" && {
							sessionId: payload["sessionId"],
						}),
						receivedAt: performance.now(),
						loopAtReceipt: performance.eventLoopUtilization(),
						kind: message.tag.startsWith("Subscribe")
							? "stream-startup"
							: "request",
						sqlCount: 0,
						sqlMs: 0,
						finished: false,
					};
					pending.set(
						`${clientId}:${typeof message.id}:${message.id}`,
						request,
					);
					return Effect.gen(function* () {
						const previous = yield* Statement.CurrentTransformer;
						const upstream = yield* Effect.tracer;
						return yield* handle(clientId, message).pipe(
							Effect.withTracer(
								Tracer.make({
									span(...args) {
										// RpcServer creates this span after acquiring its concurrency permit.
										if (
											args[0].name === `RpcServer.${message.tag}` &&
											request.startedAt === undefined
										)
											request.startedAt = performance.now();
										return upstream.span(...args);
									},
									...(upstream.context && {
										context: upstream.context.bind(upstream),
									}),
								}),
							),
							// Request context references carry the same counters into child fibers and routed streams.
							Effect.provideService(requestSqlStats, request),
							Effect.provideService(
								Statement.CurrentTransformer,
								(statement, sql, fiber, span) =>
									Effect.gen(function* () {
										const stats = yield* requestSqlStats;
										if (stats && !stats.finished) {
											const end = span.end.bind(span);
											span.end = (endTime, exit) => {
												const status = span.status;
												if (!stats.finished && status._tag === "Started") {
													stats.sqlCount++;
													stats.sqlMs +=
														Number(endTime - status.startTime) / 1_000_000;
												}
												end(endTime, exit);
											};
										}
										return previous !== undefined
											? yield* previous(statement, sql, fiber, span)
											: statement;
									}),
							),
						);
					});
				})
				.pipe(
					Effect.ensuring(
						Effect.suspend(() =>
							Effect.forEach(
								pending.keys(),
								(key) => finish(key, "interrupt"),
								{ discard: true },
							),
						),
					),
				),
		send: (clientId, response, transferables) =>
			protocol.send(clientId, response, transferables).pipe(
				Effect.tap(() => {
					if (response._tag === "Defect") {
						return Effect.flatMap(requestSqlStats, (request) =>
							request
								? finish(
										`${clientId}:${typeof request.requestId}:${request.requestId}`,
										"failure",
									)
								: Effect.void,
						);
					}
					if (response._tag !== "Chunk" && response._tag !== "Exit")
						return Effect.void;
					return finish(
						`${clientId}:${typeof response.requestId}:${response.requestId}`,
						response._tag === "Chunk" || response.exit._tag === "Success"
							? "success"
							: Failure.isEncodedInterrupted(response.exit.cause)
								? "interrupt"
								: "failure",
					);
				}),
			),
	};
};

type RpcTransportRunFork = <A, E>(
	effect: Effect.Effect<A, E, WsTransportTag>,
) => Fiber.Fiber<A, E>;

interface RpcWebSocketHandlerRuntime {
	readonly verifyHost?: VerifyHost | undefined;
	readonly transport: WsTransport;
	readonly runTransportFork: RpcTransportRunFork;
	readonly runConnection: (
		ws: WebSocket,
		ip: string,
		secure?: boolean,
		paired?: PairedAccess,
		servedOrigin?: Effect.Effect<string | undefined>,
	) => void;
}

const registerPairedSocket = (ws: WebSocket, paired?: PairedAccess) =>
	Effect.gen(function* () {
		if (paired) {
			if (!paired.register(() => ws.terminate())) {
				ws.terminate();
				return yield* Effect.interrupt;
			}
			yield* Effect.addFinalizer(() => Effect.sync(paired.release));
		}
	});

const runRpcWebSocketConnection = <R>(
	ws: WebSocket,
	ip: string,
	serverLayer: Layer.Layer<Layer.Success<typeof WsRpcServerLayer>, never, R>,
	browserConnections?: Set<() => void>,
	secure = false,
	paired?: PairedAccess,
	servedOrigin?: Effect.Effect<string | undefined>,
) =>
	Effect.scoped(
		Effect.gen(function* () {
			yield* registerPairedSocket(ws, paired);
			const delivery = new EventDelivery();
			yield* Effect.addFinalizer(() => Effect.sync(() => delivery.close()));
			const activity = yield* Effect.serviceOption(SessionActivityTag);
			if (Option.isSome(activity))
				yield* Effect.acquireRelease(
					Effect.sync(() => activity.value.watchInterests(delivery)),
					(release) => Effect.sync(release),
				);
			const pendingPinChanges = new Map<
				RpcMessage.RequestEncoded["id"],
				() => void
			>();
			const invalidate = () =>
				ws.close(RPC_PIN_CHANGED_CLOSE_CODE, "PIN changed");
			browserConnections?.add(invalidate);
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					browserConnections?.delete(invalidate);
					// A committed change must revoke other sockets even if its caller left.
					for (const revoke of pendingPinChanges.values()) revoke();
					pendingPinChanges.clear();
				}),
			);
			// Protocol sends can be no-ops after disconnect, so measure native writes.
			const originalSend = ws.send;
			const send = originalSend.bind(ws);
			ws.send = (
				data: Parameters<WebSocket["send"]>[0],
				options?: Parameters<WebSocket["send"]>[1] | ((error?: Error) => void),
				callback?: (error?: Error) => void,
			) => {
				// Idle tracing keeps the native send path: no callback per frame.
				if (!turnTimelineAwaitsSocketWrite()) {
					Reflect.apply(originalSend, ws, [data, options, callback]);
					return;
				}
				const complete = (error?: Error) => {
					if (
						!error &&
						(typeof data === "string" || data instanceof Uint8Array)
					)
						observeTurnTimelineSocketWrite(data);
					(typeof options === "function" ? options : callback)?.(error);
				};
				if (typeof options === "object") send(data, options, complete);
				else send(data, complete);
			};
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					ws.send = originalSend;
				}),
			);
			const socket = yield* Socket.fromWebSocket(Effect.succeed(ws));
			const socketServer = SocketServer.SocketServer.of({
				address: NetAddress.inetAddressUnsafe(NetAddress.ipv4Unspecified, 0),
				run: (handler) =>
					handler(socket).pipe(Effect.orDie, Effect.andThen(Effect.never)),
			});
			const protocol = yield* RpcServer.makeProtocolSocketServer.pipe(
				Effect.provideService(SocketServer.SocketServer, socketServer),
				Effect.provide(RpcSerialization.layerJson),
			);
			const pinChangeProtocol: RpcServer.Protocol["Service"] = {
				...protocol,
				run: (handle) =>
					protocol.run((clientId, message) => {
						if (message._tag === "Request" && message.tag === "SetPin") {
							return handle(clientId, message).pipe(
								Effect.provideService(RpcPinChangeResponse, (revoke) => {
									pendingPinChanges.set(message.id, revoke);
								}),
							);
						}
						return handle(clientId, message);
					}),
				send: (clientId, response, transferables) =>
					protocol.send(clientId, response, transferables).pipe(
						Effect.ensuring(
							Effect.sync(() => {
								if (response._tag !== "Exit") return;
								const revoke = pendingPinChanges.get(response.requestId);
								pendingPinChanges.delete(response.requestId);
								revoke?.();
							}),
						),
					),
			};
			const requestProtocol = withReadRequestContext(
				withSlowRpcLogging(pinChangeProtocol),
			);

			// RpcServer.make runs the protocol loop until interrupted, so it has
			// to be forked. The scope then stays open only while the client is
			// connected; closing it tears the RPC server down. Before this the
			// fiber lived forever and every reconnect leaked one.
			yield* RpcServer.make(WsRpcGroup, {
				concurrency: RPC_CONNECTION_CONCURRENCY,
				spanPrefix: "RpcServer",
			}).pipe(
				Effect.provideService(CurrentEventDelivery, delivery),
				Effect.provideService(RpcServer.Protocol, requestProtocol),
				Effect.provide(serverLayer),
				Effect.interruptible,
				Effect.forkScoped,
			);
			yield* Effect.callback<void>((resume) => {
				if (ws.readyState === ws.CLOSED) {
					resume(Effect.void);
					return;
				}
				ws.once("close", () => resume(Effect.void));
			});
		}),
	).pipe(
		Effect.provideService(RpcCaller, {
			kind: "browser",
			ip,
			secure,
			paired: !!paired,
			servedOrigin,
		}),
	);

type VerifyHost = (req: IncomingMessage) => Effect.Effect<string | undefined>;
export const makeRoutedWsRpcWebSocketHandler = (
	resolveContext: ResolveRpcContext,
	daemonHandlers?: DaemonRpcHandlers,
	verifyHost?: VerifyHost,
) =>
	Effect.gen(function* () {
		const browserConnections = yield* Effect.serviceOption(
			BrowserRpcConnectionsTag,
		);
		const transportContext = yield* Layer.build(
			makeWsTransportLive({ noServer: true }),
		);
		const context = yield* Effect.context<WsTransportTag>().pipe(
			Effect.provide(transportContext),
		);
		const scope = yield* Effect.scope;
		const directory = yield* SessionDirectory;
		const serverLayer = (paired?: PairedAccess) =>
			makeRoutedWsRpcServerLayer(
				resolveContext,
				daemonHandlers,
				paired?.allows,
			).pipe(Layer.provide(Layer.succeed(SessionDirectory, directory)));
		const handler = new WsRpcWebSocketHandler({
			verifyHost,
			transport: Context.get(transportContext, WsTransportTag),
			runTransportFork: Effect.runForkWith(context),
			runConnection: (ws, ip, secure, paired, servedOrigin) =>
				Effect.runForkWith(context)(
					Effect.forkIn(
						runRpcWebSocketConnection(
							ws,
							ip,
							serverLayer(paired),
							Option.getOrUndefined(browserConnections),
							secure,
							paired,
							servedOrigin,
						),
						scope,
					),
				),
		});
		yield* Effect.addFinalizer(() =>
			Effect.tryPromise({
				try: () => handler.drain(),
				catch: (cause) => cause,
			}).pipe(Effect.orDie),
		);
		return handler;
	});

export class WsRpcWebSocketHandler {
	private readonly runConnection: RpcWebSocketHandlerRuntime["runConnection"];
	private readonly grants = new WeakMap<IncomingMessage, PairedAccess>();
	private readonly transport: WsTransport;
	private readonly runTransportFork: RpcTransportRunFork;
	private readonly clients = new Set<WebSocket>();
	private closed = false;

	private readonly verifyHost: VerifyHost | undefined;
	constructor(runtime: RpcWebSocketHandlerRuntime) {
		this.verifyHost = runtime.verifyHost;
		this.runConnection = runtime.runConnection;
		this.transport = runtime.transport;
		this.runTransportFork = runtime.runTransportFork;
		this.transport.wss.on("connection", (ws, req) =>
			this.onConnection(ws, req),
		);
	}

	handleUpgrade(
		req: IncomingMessage,
		socket: Duplex,
		head: Buffer,
		paired?: PairedAccess,
	): void {
		if (paired) this.grants.set(req, paired);
		this.forkTransport(
			"handleUpgrade",
			this.transport.handleUpgrade(req, socket, head).pipe(
				Effect.catch((err) =>
					Effect.sync(() => {
						socket.destroy(err instanceof Error ? err : undefined);
					}),
				),
			),
		);
	}

	async drain(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		for (const ws of this.clients) {
			ws.close();
		}
		this.clients.clear();
	}

	private onConnection(ws: WebSocket, req: IncomingMessage): void {
		// Effect resumes paused sockets after attaching its message reader.
		ws.pause();
		this.clients.add(ws);
		ws.on("close", () => this.clients.delete(ws));
		if (
			process.env["NODE_ENV"] === "test" &&
			process.send &&
			process.env["CONDUIT_TEST_CLAUDE_QUERY_MODULE"]
		) {
			ws.on("message", (data) => {
				const at = process.hrtime.bigint().toString();
				let frames: unknown;
				try {
					frames = JSON.parse(data.toString());
				} catch {
					return;
				}
				const values: unknown[] = Array.isArray(frames) ? frames : [frames];
				for (const frame of values) {
					if (
						isRecord(frame) &&
						frame["_tag"] === "Request" &&
						frame["tag"] === "input.submit" &&
						isRecord(frame["payload"]) &&
						typeof frame["payload"]["text"] === "string"
					) {
						process.send?.({
							channel: "conduit-process-test",
							kind: "receipt",
							prompt: frame["payload"]["text"],
							at,
						});
					}
				}
			});
		}
		this.startRpc(ws, req);
	}
	private startRpc(ws: WebSocket, req: IncomingMessage) {
		const paired = this.grants.get(req);
		this.grants.delete(req);
		if ((ws.protocol === pairedProtocol) !== !!paired) {
			ws.terminate();
			return;
		}

		this.runConnection(
			ws,
			getClientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"]),
			(req.socket instanceof TLSSocket && req.socket.encrypted) ||
				(isLoopbackAddress(req.socket.remoteAddress) &&
					req.headers["x-forwarded-proto"] === "https"),
			paired,
			paired ? undefined : this.verifyHost?.(req),
		);
	}

	private forkTransport<A, E>(
		op: string,
		effect: Effect.Effect<A, E, WsTransportTag>,
	): Fiber.Fiber<unknown, never> {
		return this.runTransportFork(
			effect.pipe(
				Effect.catchCause((cause) =>
					Effect.sync(() =>
						console.error(
							`[ws-rpc-bridge] ${op} failed:`,
							Failure.renderCause(cause),
						),
					),
				),
			),
		);
	}
}
