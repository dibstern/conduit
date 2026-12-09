import {
	type Cause,
	Data,
	Deferred,
	Effect,
	Queue,
	Schema,
	Stream,
} from "effect";
import { renderCause } from "../../../effect/failure-classification.js";
import { CODEX_MIN_VERSION, InitializeResponseSchema } from "./protocol.js";
import {
	AppServerExited,
	type AppServerTransport,
	type AppServerTransportError,
} from "./transport.js";

export { CODEX_MIN_VERSION } from "./protocol.js";

export class AppServerRpcError extends Data.TaggedError("AppServerRpcError")<{
	readonly code: number;
	readonly message: string;
	readonly data: unknown;
}> {}

export class CodexVersionUnsupported extends Data.TaggedError(
	"CodexVersionUnsupported",
)<{
	readonly found: string;
	readonly minimum: string;
}> {}

export interface AppServerNotification {
	readonly method: string;
	readonly params: unknown;
}

/** The server already settled this callback; do not send a second response. */
export const SERVER_REQUEST_RESOLVED = Symbol("serverRequest/resolved");

export interface AppServerClientOptions {
	readonly clientInfo: {
		readonly name: string;
		readonly title?: string | null;
		readonly version: string;
	};
	readonly onServerRequest?: (
		method: string,
		params: unknown,
		id: string | number,
	) => Effect.Effect<unknown, unknown> | undefined;
}

export interface AppServerClient {
	readonly serverVersion: string;
	readonly notifications: Stream.Stream<
		AppServerNotification,
		AppServerTransportError
	>;
	readonly request: <A, I, R, RE>(
		method: string,
		params: unknown,
		schema: Schema.Codec<A, I, R, RE>,
	) => Effect.Effect<
		A,
		AppServerTransportError | AppServerRpcError | Schema.SchemaError,
		R
	>;
}

interface ServerRequest extends AppServerNotification {
	readonly id: string | number;
}

interface ClientState {
	readonly notifications: Queue.Queue<
		AppServerNotification,
		AppServerTransportError
	>;
	readonly requests: Queue.Queue<ServerRequest, Cause.Done>;
	readonly pending: Map<
		number,
		Deferred.Deferred<unknown, AppServerTransportError | AppServerRpcError>
	>;
	nextId: number;
	terminal: AppServerTransportError | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function supportedVersion(version: string): boolean {
	const found = version.replace(/-.*/, "").split(".").map(Number);
	const minimum = CODEX_MIN_VERSION.split(".").map(Number);
	const order =
		found.map((part, i) => part - Number(minimum[i])).find((d) => d !== 0) ?? 0;
	return order > 0 || (order === 0 && !version.includes("-"));
}

const checkServerVersion = (userAgent: string) => {
	const serverVersion = /^[^/\s]+\/(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?=\s|$)/i.exec(
		userAgent,
	)?.[1];
	return serverVersion && supportedVersion(serverVersion)
		? Effect.succeed(serverVersion)
		: Effect.fail(
				new CodexVersionUnsupported({
					found: serverVersion ?? userAgent,
					minimum: CODEX_MIN_VERSION,
				}),
			);
};

const stopClient = (state: ClientState, failure: AppServerTransportError) =>
	Effect.gen(function* () {
		if (state.terminal) return;
		state.terminal = failure;
		for (const deferred of state.pending.values())
			yield* Deferred.fail(deferred, failure);
		state.pending.clear();
		yield* Queue.fail(state.notifications, failure);
		yield* Queue.end(state.requests);
	});

const handlerFailed = (
	transport: AppServerTransport,
	id: string | number,
	cause: Cause.Cause<unknown>,
) =>
	transport.send({
		jsonrpc: "2.0",
		id,
		error: {
			code: -32603,
			message: "Server request handler failed",
			data: renderCause(cause),
		},
	});

const answerServerRequest = (
	transport: AppServerTransport,
	options: AppServerClientOptions,
	request: ServerRequest,
) =>
	Effect.suspend(() => {
		const handler = options.onServerRequest?.(
			request.method,
			request.params,
			request.id,
		);
		if (handler === undefined)
			return transport.send({
				jsonrpc: "2.0",
				id: request.id,
				error: { code: -32601, message: `Method not found: ${request.method}` },
			});
		return handler.pipe(
			Effect.matchCauseEffect({
				onFailure: (cause) => handlerFailed(transport, request.id, cause),
				onSuccess: (result) =>
					result === SERVER_REQUEST_RESOLVED
						? Effect.void
						: transport.send({
								jsonrpc: "2.0",
								id: request.id,
								result: result ?? null,
							}),
			}),
		);
	}).pipe(
		// Also contain exceptions thrown while selecting or constructing the handler.
		Effect.catchCause((cause) => handlerFailed(transport, request.id, cause)),
		Effect.ignore,
	);

const queueServerCall = (
	state: ClientState,
	message: Record<string, unknown>,
	method: string,
) =>
	Effect.gen(function* () {
		const id = message["id"];
		if (
			typeof id === "string" ||
			(typeof id === "number" && Number.isInteger(id))
		) {
			yield* Queue.offer(state.requests, {
				id,
				method,
				params: message["params"],
			});
		} else if (!("id" in message)) {
			yield* Queue.offer(state.notifications, {
				method,
				params: message["params"],
			});
		}
	});

const settleResponse = (
	state: ClientState,
	message: Record<string, unknown>,
	id: number,
) =>
	Effect.gen(function* () {
		const deferred = state.pending.get(id);
		if (!deferred) return;
		const error = message["error"];
		if (
			isRecord(error) &&
			typeof error["code"] === "number" &&
			typeof error["message"] === "string"
		) {
			yield* Deferred.fail(
				deferred,
				new AppServerRpcError({
					code: error["code"],
					message: error["message"],
					data: error["data"],
				}),
			);
		} else if ("result" in message) {
			yield* Deferred.succeed(deferred, message["result"]);
		} else {
			yield* Effect.logWarning("codex.decode_failed", {
				method: "response",
				id,
			});
		}
	});

const receive = (state: ClientState, message: unknown) =>
	Effect.gen(function* () {
		if (!isRecord(message)) return;
		const id = message["id"];
		const method = message["method"];
		if (typeof method === "string")
			yield* queueServerCall(state, message, method);
		else if (typeof id === "number") yield* settleResponse(state, message, id);
	});

const sendRequest =
	(
		transport: AppServerTransport,
		state: ClientState,
	): AppServerClient["request"] =>
	(method, params, schema) =>
		Effect.gen(function* () {
			if (state.terminal) return yield* Effect.fail(state.terminal);
			const id = state.nextId++;
			const response = yield* Deferred.make<
				unknown,
				AppServerTransportError | AppServerRpcError
			>();
			state.pending.set(id, response);
			return yield* transport
				.send({ jsonrpc: "2.0", id, method, params })
				.pipe(
					Effect.andThen(Deferred.await(response)),
					Effect.flatMap(Schema.decodeUnknownEffect(schema)),
					Effect.ensuring(Effect.sync(() => state.pending.delete(id))),
				);
		});

export const connectAppServer = (
	transport: AppServerTransport,
	options: AppServerClientOptions,
) =>
	Effect.gen(function* () {
		const scope = yield* Effect.scope;
		const state: ClientState = {
			notifications: yield* Queue.unbounded<
				AppServerNotification,
				AppServerTransportError
			>(),
			requests: yield* Queue.unbounded<ServerRequest, Cause.Done>(),
			pending: new Map(),
			nextId: 1,
			terminal: undefined,
		};
		yield* Stream.fromQueue(state.requests).pipe(
			Stream.mapEffect(
				(request) => answerServerRequest(transport, options, request),
				{ concurrency: 32, unordered: true },
			),
			Stream.runDrain,
			Effect.forkIn(scope),
		);
		yield* Stream.runForEach(transport.messages, (message) =>
			receive(state, message),
		).pipe(
			Effect.matchEffect({
				onFailure: (failure) => stopClient(state, failure),
				onSuccess: () =>
					transport.exit.pipe(
						Effect.flatMap((exit) =>
							stopClient(state, new AppServerExited(exit)),
						),
					),
			}),
			Effect.forkIn(scope),
		);
		yield* Effect.addFinalizer(() =>
			stopClient(
				state,
				new AppServerExited({
					code: null,
					signal: null,
					stderrTail: "Client scope closed",
				}),
			),
		);
		const request = sendRequest(transport, state);
		const initialized = yield* request(
			"initialize",
			{
				clientInfo: {
					...options.clientInfo,
					title: options.clientInfo.title ?? null,
				},
				capabilities: { experimentalApi: true },
			},
			InitializeResponseSchema,
		);
		const serverVersion = yield* checkServerVersion(initialized.userAgent);
		yield* transport.send({ jsonrpc: "2.0", method: "initialized" });
		return {
			request,
			notifications: Stream.fromQueue(state.notifications),
			serverVersion,
		} satisfies AppServerClient;
	}).pipe(Effect.onError(() => transport.close));
