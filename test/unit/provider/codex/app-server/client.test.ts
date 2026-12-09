// Failure modes: the handshake sends the wrong frames or accepts an unsupported
// Codex; a server request goes unanswered, is answered twice, or crashes the
// client; a response settles the wrong request or none; a transport failure,
// end of stream, or closed scope leaves requests or notifications hanging.
import { describe, it } from "@effect/vitest";
import {
	type Cause,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Queue,
	Schema,
	Stream,
} from "effect";
import { expect } from "vitest";
import {
	type AppServerClientOptions,
	AppServerRpcError,
	CodexVersionUnsupported,
	connectAppServer,
	SERVER_REQUEST_RESOLVED,
} from "../../../../../src/lib/provider/codex/app-server/client.js";
import {
	type AppServerExit,
	AppServerExited,
	AppServerIoError,
	type AppServerTransport,
	type AppServerTransportError,
} from "../../../../../src/lib/provider/codex/app-server/transport.js";

const clientInfo = { name: "conduit", version: "1.2.3" };

const makeTransport = (userAgent = "codex_cli_rs/0.160.0 (Mac OS 15)") =>
	Effect.gen(function* () {
		const inbound = yield* Queue.unbounded<
			unknown,
			AppServerTransportError | Cause.Done
		>();
		const sent = yield* Queue.unbounded<Record<string, unknown>>();
		const exit = yield* Deferred.make<AppServerExit>();
		const closed = yield* Deferred.make<void>();
		const transport: AppServerTransport = {
			send: (message) =>
				Effect.gen(function* () {
					const frame = message as Record<string, unknown>;
					yield* Queue.offer(sent, frame);
					if (frame["method"] === "initialize")
						yield* Queue.offer(inbound, {
							jsonrpc: "2.0",
							id: frame["id"],
							result: { userAgent },
						});
				}),
			messages: Stream.fromQueue(inbound),
			exit: Deferred.await(exit),
			close: Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
		};
		return { transport, inbound, sent, exit, closed };
	});

const connect = (
	userAgent?: string,
	onServerRequest?: AppServerClientOptions["onServerRequest"],
) =>
	Effect.gen(function* () {
		const fake = yield* makeTransport(userAgent);
		const client = yield* connectAppServer(fake.transport, {
			clientInfo,
			...(onServerRequest ? { onServerRequest } : {}),
		});
		yield* Queue.take(fake.sent); // initialize
		yield* Queue.take(fake.sent); // initialized
		return { ...fake, client };
	});

const Ok = Schema.Struct({ ok: Schema.Boolean });

describe("connectAppServer handshake", () => {
	it.effect("sends initialize then initialized, and reports the version", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fake = yield* makeTransport("codex_cli_rs/0.161.2 (Mac OS 15)");
				const client = yield* connectAppServer(fake.transport, {
					clientInfo,
				});
				expect(client.serverVersion).toBe("0.161.2");
				expect(yield* Queue.take(fake.sent)).toEqual({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						clientInfo: { ...clientInfo, title: null },
						capabilities: { experimentalApi: true },
					},
				});
				expect(yield* Queue.take(fake.sent)).toEqual({
					jsonrpc: "2.0",
					method: "initialized",
				});
				expect(Deferred.isDoneUnsafe(fake.closed)).toBe(false);
			}),
		),
	);

	it.effect("passes a client title through", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fake = yield* makeTransport();
				yield* connectAppServer(fake.transport, {
					clientInfo: { ...clientInfo, title: "Conduit" },
				});
				const initialize = yield* Queue.take(fake.sent);
				expect(initialize["params"]).toMatchObject({
					clientInfo: { title: "Conduit" },
				});
			}),
		),
	);

	for (const [userAgent, version] of [
		["codex_cli_rs/0.160.0", "0.160.0"],
		["codex_cli_rs/0.160.1 (Linux)", "0.160.1"],
		["codex_cli_rs/0.161.0-alpha.1", "0.161.0-alpha.1"],
		["Codex/1.0.0", "1.0.0"],
	] as const)
		it.effect(`accepts ${userAgent}`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const { client } = yield* connect(userAgent);
					expect(client.serverVersion).toBe(version);
				}),
			),
		);

	for (const [userAgent, found] of [
		["codex_cli_rs/0.160.0-alpha.1", "0.160.0-alpha.1"],
		["codex_cli_rs/0.159.9", "0.159.9"],
		["codex_cli_rs/0.99.200", "0.99.200"],
		["codex_cli_rs/0.160.0x", "codex_cli_rs/0.160.0x"],
		["no version here", "no version here"],
	] as const)
		it.effect(`rejects ${userAgent} and closes the transport`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const fake = yield* makeTransport(userAgent);
					const error = yield* Effect.flip(
						connectAppServer(fake.transport, { clientInfo }),
					);
					expect(error).toEqual(
						new CodexVersionUnsupported({ found, minimum: "0.160.0" }),
					);
					expect(Deferred.isDoneUnsafe(fake.closed)).toBe(true);
				}),
			),
		);
});

describe("connectAppServer server requests", () => {
	const answer = (
		onServerRequest: AppServerClientOptions["onServerRequest"],
		request: Record<string, unknown> = { id: 7, method: "item/approve" },
	) =>
		Effect.gen(function* () {
			const { inbound, sent } = yield* connect(undefined, onServerRequest);
			yield* Queue.offer(inbound, {
				jsonrpc: "2.0",
				params: { a: 1 },
				...request,
			});
			return yield* Queue.take(sent);
		});

	it.effect("answers an unhandled method with method-not-found", () =>
		Effect.scoped(
			Effect.gen(function* () {
				expect(yield* answer(undefined)).toEqual({
					jsonrpc: "2.0",
					id: 7,
					error: { code: -32601, message: "Method not found: item/approve" },
				});
				expect(yield* answer(() => undefined)).toEqual({
					jsonrpc: "2.0",
					id: 7,
					error: { code: -32601, message: "Method not found: item/approve" },
				});
			}),
		),
	);

	it.effect("sends the handler's result, or null for none", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const calls: unknown[] = [];
				expect(
					yield* answer(
						(method, params, id) => {
							calls.push([method, params, id]);
							return Effect.succeed({ decision: "accept" });
						},
						{ id: "req-1", method: "item/approve" },
					),
				).toEqual({
					jsonrpc: "2.0",
					id: "req-1",
					result: { decision: "accept" },
				});
				expect(calls).toEqual([["item/approve", { a: 1 }, "req-1"]]);
				expect(yield* answer(() => Effect.succeed(undefined))).toEqual({
					jsonrpc: "2.0",
					id: 7,
					result: null,
				});
			}),
		),
	);

	it.effect("answers a failed or throwing handler with an internal error", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const failed = yield* answer(() => Effect.fail("boom"));
				expect(failed).toMatchObject({
					jsonrpc: "2.0",
					id: 7,
					error: { code: -32603, message: "Server request handler failed" },
				});
				expect((failed["error"] as { data: string }).data).toContain("boom");
				const thrown = yield* answer(() => {
					throw new Error("kaput");
				});
				expect(thrown).toMatchObject({
					id: 7,
					error: { code: -32603, message: "Server request handler failed" },
				});
				expect((thrown["error"] as { data: string }).data).toContain("kaput");
			}),
		),
	);

	it.effect("sends nothing when the handler already resolved the request", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { inbound, sent } = yield* connect(undefined, (method) =>
					method === "done"
						? Effect.succeed(SERVER_REQUEST_RESOLVED)
						: Effect.succeed("ok"),
				);
				yield* Queue.offer(inbound, { id: 1, method: "done" });
				yield* Queue.offer(inbound, { id: 2, method: "next" });
				expect(yield* Queue.take(sent)).toEqual({
					jsonrpc: "2.0",
					id: 2,
					result: "ok",
				});
			}),
		),
	);
});

describe("connectAppServer inbound routing", () => {
	it.effect("streams notifications and drops malformed frames", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { inbound, sent, client } = yield* connect(undefined, () =>
					Effect.succeed("handled"),
				);
				for (const frame of [
					"text",
					[1, 2],
					null,
					{ id: 1.5, method: "fractional/id" },
					{ id: null, method: "null/id" },
					{ method: "turn/started", params: { turn: 1 } },
					{ id: 99, result: "nobody asked" },
					{ id: "x", result: "string response id" },
					{ method: "turn/completed" },
				])
					yield* Queue.offer(inbound, frame);
				const notifications = yield* Stream.runCollect(
					Stream.take(client.notifications, 2),
				);
				expect(notifications).toEqual([
					{ method: "turn/started", params: { turn: 1 } },
					{ method: "turn/completed", params: undefined },
				]);
				expect(yield* Queue.size(sent)).toBe(0);
			}),
		),
	);

	it.effect("decodes a result and fails on an RPC error", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { inbound, sent, client } = yield* connect();
				const first = yield* Effect.forkChild(
					client.request("thread/start", { cwd: "/w" }, Ok),
				);
				expect(yield* Queue.take(sent)).toEqual({
					jsonrpc: "2.0",
					id: 2,
					method: "thread/start",
					params: { cwd: "/w" },
				});
				yield* Queue.offer(inbound, { id: 2, result: { ok: true } });
				expect(yield* Fiber.join(first)).toEqual({ ok: true });

				const second = yield* Effect.forkChild(
					client.request("thread/start", {}, Ok),
				);
				yield* Queue.take(sent);
				yield* Queue.offer(inbound, {
					id: 3,
					error: { code: -32000, message: "nope", data: { why: 1 } },
				});
				expect(yield* Effect.flip(Fiber.join(second))).toEqual(
					new AppServerRpcError({
						code: -32000,
						message: "nope",
						data: { why: 1 },
					}),
				);
			}),
		),
	);

	it.effect("falls back to the result when the error is malformed", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { inbound, sent, client } = yield* connect();
				const fiber = yield* Effect.forkChild(client.request("m", {}, Ok));
				yield* Queue.take(sent);
				yield* Queue.offer(inbound, { id: 2, ok: "neither" });
				yield* Queue.offer(inbound, {
					id: 2,
					error: { code: "bad" },
					result: { ok: false },
				});
				expect(yield* Fiber.join(fiber)).toEqual({ ok: false });
			}),
		),
	);

	it.effect("fails a result that does not decode", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { inbound, sent, client } = yield* connect();
				const fiber = yield* Effect.forkChild(client.request("m", {}, Ok));
				yield* Queue.take(sent);
				yield* Queue.offer(inbound, { id: 2, result: { ok: "yes" } });
				const error = yield* Effect.flip(Fiber.join(fiber));
				expect(Schema.isSchemaError(error)).toBe(true);
			}),
		),
	);
});

describe("connectAppServer termination", () => {
	it.effect("fails pending and later requests with the transport error", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { inbound, sent, client } = yield* connect();
				const pending = yield* Effect.forkChild(client.request("m", {}, Ok));
				yield* Queue.take(sent);
				const failure = new AppServerIoError({
					operation: "read stdout",
					cause: "EIO",
				});
				yield* Queue.fail(inbound, failure);
				expect(yield* Effect.flip(Fiber.join(pending))).toBe(failure);
				expect(yield* Effect.flip(Stream.runDrain(client.notifications))).toBe(
					failure,
				);
				expect(yield* Effect.flip(client.request("m", {}, Ok))).toBe(failure);
				expect(yield* Queue.size(sent)).toBe(0);
			}),
		),
	);

	it.effect("fails with the process exit when the stream ends", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { inbound, sent, exit, client } = yield* connect();
				const pending = yield* Effect.forkChild(client.request("m", {}, Ok));
				yield* Queue.take(sent);
				yield* Queue.end(inbound);
				const details = { code: 3, signal: null, stderrTail: "bye" };
				yield* Deferred.succeed(exit, details);
				expect(yield* Effect.flip(Fiber.join(pending))).toEqual(
					new AppServerExited(details),
				);
			}),
		),
	);

	it.effect("fails notifications once the client scope closes", () =>
		Effect.gen(function* () {
			const { client } = yield* Effect.scoped(connect());
			const exit = yield* Effect.exit(Stream.runDrain(client.notifications));
			expect(exit).toEqual(
				Exit.fail(
					new AppServerExited({
						code: null,
						signal: null,
						stderrTail: "Client scope closed",
					}),
				),
			);
		}),
	);
});
