// Failure modes: a malformed trace replays instead of failing; a frame leaks
// out before the client sends what precedes it; recorded IDs reach the client
// instead of live ones; a mismatch advances the trace or goes unreported; a
// background-terminal list blocks the trace or answers with the wrong page; the
// gate lets frames or the exit through early; close loses or duplicates the
// report.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Deferred, Effect, type Exit, Fiber, Queue, Stream } from "effect";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { createTraceAppServerTransport } from "../../../../../src/lib/provider/codex/app-server/trace-player.js";
import {
	AppServerExited,
	type AppServerTransportError,
} from "../../../../../src/lib/provider/codex/app-server/transport.js";
import { header, readJsonLines, tempDir, writeTrace } from "./trace-files.js";

const LIST = "thread/backgroundTerminals/list";

beforeEach(() => {
	vi.stubEnv("CONDUIT_CODEX_APP_SERVER_TRACE_GATE", "");
	vi.stubEnv("CONDUIT_CODEX_APP_SERVER_TRACE_REPORT", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

const inbound = (message: unknown, at = 0) => ({ dir: "in", at, message });
const outbound = (message: unknown, at = 0) => ({ dir: "out", at, message });

const play = (
	rows: readonly unknown[],
	options: { readonly reportPath?: string } = {},
) =>
	Effect.gen(function* () {
		const transport = yield* createTraceAppServerTransport(
			writeTrace(tempDir(), rows),
			options,
		);
		const received = yield* Queue.unbounded<unknown>();
		const ended =
			yield* Deferred.make<Exit.Exit<void, AppServerTransportError>>();
		yield* Stream.runForEach(transport.messages, (message) =>
			Queue.offer(received, message),
		).pipe(
			Effect.exit,
			Effect.flatMap((exit) => Deferred.succeed(ended, exit)),
			Effect.forkScoped,
		);
		return { transport, received, ended };
	});

const readError = (path: string) =>
	Effect.scoped(createTraceAppServerTransport(path)).pipe(Effect.flip);

describe("createTraceAppServerTransport trace validation", () => {
	it.effect("fails to read a missing or malformed file", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			expect(yield* readError(join(dir, "missing.jsonl"))).toMatchObject({
				_tag: "AppServerIoError",
				operation: "trace.read",
			});
			const bad = join(dir, "bad.jsonl");
			writeFileSync(bad, `${JSON.stringify(header)}\n{not json`);
			expect(yield* readError(bad)).toMatchObject({
				operation: "trace.read",
			});
		}),
	);

	it.effect("skips blank lines", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const path = join(tempDir(), "blank.jsonl");
				writeFileSync(
					path,
					`\n${JSON.stringify(header)}\n   \n${JSON.stringify(inbound({ method: "a" }))}\n\n`,
				);
				const transport = yield* createTraceAppServerTransport(path);
				expect(
					yield* Stream.runHead(transport.messages).pipe(
						Effect.map((head) => head._tag === "Some" && head.value),
					),
				).toEqual({ method: "a" });
			}),
		),
	);

	for (const bad of [
		[],
		"header",
		{ ...header, scenario: 1 },
		{ scenario: "s", recordedAt: "r" },
		{ scenario: "s", codexVersion: "v" },
	])
		it.effect(`rejects the header ${JSON.stringify(bad)}`, () =>
			Effect.gen(function* () {
				expect(yield* readError(writeTrace(tempDir(), [], bad))).toMatchObject({
					cause: "Invalid app-server trace header",
				});
			}),
		);

	for (const bad of [
		"row",
		null,
		[1],
		{ dir: "in", at: "1", message: {} },
		{ dir: "in", at: -1, message: {} },
		{ dir: "in", at: 1 },
		{ dir: "out", at: 1 },
		{ dir: "exit", at: 1, code: 1.5, signal: null },
		{ dir: "exit", at: 1, code: "1", signal: null },
		{ dir: "exit", at: 1, code: 0, signal: "SIGNOPE" },
		{ dir: "exit", at: 1, code: 0, signal: 9 },
		{ dir: "exit", at: 1, code: 0 },
		{ dir: "sideways", at: 1, message: {} },
	])
		it.effect(`rejects the row ${JSON.stringify(bad)}`, () =>
			Effect.gen(function* () {
				expect(
					yield* readError(
						writeTrace(tempDir(), [inbound({ method: "ok" }), bad]),
					),
				).toMatchObject({ cause: "Invalid app-server trace row 3" });
			}),
		);

	it.effect("rejects a non-finite timestamp", () =>
		Effect.gen(function* () {
			const path = join(tempDir(), "infinite.jsonl");
			writeFileSync(
				path,
				`${JSON.stringify(header)}\n{"dir":"in","at":1e400,"message":{}}`,
			);
			expect(yield* readError(path)).toMatchObject({
				cause: "Invalid app-server trace row 2",
			});
		}),
	);

	it.effect("rejects a row after the exit", () =>
		Effect.gen(function* () {
			expect(
				yield* readError(
					writeTrace(tempDir(), [
						{ dir: "exit", at: 1, code: null, signal: "SIGTERM" },
						inbound({ method: "late" }),
					]),
				),
			).toMatchObject({
				cause: "App-server trace exit must be the final row",
			});
		}),
	);
});

describe("createTraceAppServerTransport replay", () => {
	it.effect("waits for each recorded send and answers with live IDs", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { transport, received } = yield* play([
					inbound({ method: "hello" }),
					outbound({ id: 1, method: "initialize" }),
					inbound({ id: 1, result: { ok: 1 } }),
					outbound({ method: "initialized" }),
					outbound({ id: 2, method: "thread/start" }),
					inbound({ id: 2, result: "unmapped" }),
					inbound({ id: 77, result: "unknown id" }),
				]);
				expect(yield* Queue.take(received)).toEqual({ method: "hello" });
				expect(yield* Queue.size(received)).toBe(0);
				yield* transport.send({ id: 7, method: "initialize" });
				expect(yield* Queue.take(received)).toEqual({
					id: 7,
					result: { ok: 1 },
				});
				yield* transport.send({ method: "initialized" });
				yield* transport.send({ method: "thread/start" });
				expect(yield* Queue.take(received)).toEqual({
					id: 2,
					result: "unmapped",
				});
				expect(yield* Queue.take(received)).toEqual({
					id: 77,
					result: "unknown id",
				});
			}),
		),
	);

	it.effect("matches the client's reply to a server request", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { transport, received } = yield* play([
					inbound({ id: 50, method: "item/approve" }),
					outbound({ id: 50, result: { decision: "accept" } }),
					inbound({ method: "after" }),
				]);
				expect(yield* Queue.take(received)).toEqual({
					id: 50,
					method: "item/approve",
				});
				yield* transport.send({ id: 51, result: {} });
				expect(yield* Queue.take(received)).toEqual({
					jsonrpc: "2.0",
					id: 51,
					error: {
						code: -32099,
						message: "Trace expected response id=50; received response id=51",
					},
				});
				yield* transport.send({ id: 50, method: "item/approve" });
				expect(yield* Queue.take(received)).toMatchObject({
					error: {
						message: "Trace expected response id=50; received item/approve",
					},
				});
				yield* transport.send({ id: 50, result: {} });
				expect(yield* Queue.take(received)).toEqual({ method: "after" });
			}),
		),
	);

	it.effect("answers a mismatch with an error and keeps its place", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const reportPath = join(tempDir(), "nested", "report.jsonl");
				const { transport, received } = yield* play(
					[
						outbound({ id: 1, method: "initialize" }),
						inbound({ id: 1, result: {} }),
						outbound({ odd: true }),
					],
					{ reportPath },
				);
				const errorFor = (message: unknown) =>
					Effect.gen(function* () {
						yield* transport.send(message);
						const reply = (yield* Queue.take(received)) as {
							id: unknown;
							error: { message: string };
						};
						return [reply.id, reply.error.message];
					});
				expect(yield* errorFor({ id: 9, method: "wrong" })).toEqual([
					9,
					"Trace expected initialize; received wrong",
				]);
				expect(yield* errorFor({ method: "wrong" })).toEqual([
					null,
					"Trace expected initialize; received wrong",
				]);
				expect(yield* errorFor("text")).toEqual([
					null,
					'Trace expected initialize; received "text"',
				]);
				expect(yield* errorFor(undefined)).toEqual([
					null,
					"Trace expected initialize; received undefined",
				]);
				expect(yield* errorFor({ id: true })).toEqual([
					null,
					'Trace expected initialize; received {"id":true}',
				]);
				yield* transport.send({ id: 3, method: "initialize" });
				yield* Queue.take(received);
				expect(yield* errorFor({ odd: true })).toEqual([
					null,
					'Trace expected {"odd":true}; received {"odd":true}',
				]);
				yield* transport.close;
				const [report] = readJsonLines(reportPath) as {
					mismatches: unknown[];
				}[];
				expect(report?.mismatches).toEqual([
					{ expected: "initialize", actual: "wrong", at: 0 },
					{ expected: "initialize", actual: "wrong", at: 0 },
					{ expected: "initialize", actual: '"text"', at: 0 },
					{ expected: "initialize", actual: "undefined", at: 0 },
					{ expected: "initialize", actual: '{"id":true}', at: 0 },
					{ expected: '{"odd":true}', actual: '{"odd":true}', at: 2 },
				]);
			}),
		),
	);

	it.effect("reports a send past the end of the trace", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { transport, received } = yield* play([
					outbound({ method: "only" }),
				]);
				yield* transport.send({ method: "only" });
				yield* transport.send({ method: "extra" });
				expect(yield* Queue.take(received)).toMatchObject({
					error: { message: "Trace expected end of trace; received extra" },
				});
			}),
		),
	);

	for (const [method, keys] of [
		["thread/fork", ["threadId", "lastTurnId"]],
		["thread/revert", ["threadId", "beforeTurnId"]],
		["thread/backgroundTerminals/terminate", ["threadId", "processId"]],
	] as const)
		it.effect(`matches ${method} on ${keys.join(" and ")}`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const params = { [keys[0]]: "a", [keys[1]]: "b", other: 1 };
					const { transport, received } = yield* play([
						outbound({ id: 1, method, params }),
						inbound({ method: "matched" }),
					]);
					for (const sent of [
						{ ...params, [keys[1]]: "c" },
						{ ...params, [keys[0]]: "c" },
						"not params",
					]) {
						yield* transport.send({ id: 2, method, params: sent });
						expect(yield* Queue.take(received)).toMatchObject({
							error: { code: -32099 },
						});
					}
					yield* transport.send({
						id: 2,
						method,
						params: { ...params, other: 2 },
					});
					expect(yield* Queue.take(received)).toEqual({ method: "matched" });
				}),
			),
		);

	it.effect("rewrites recorded user-message client IDs to live ones", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const item = (type: string, clientId: unknown) => ({
					params: { turnId: "t", item: { type, clientId } },
				});
				const { transport, received } = yield* play([
					outbound({
						id: 1,
						method: "turn/start",
						params: { clientUserMessageId: "rec-1" },
					}),
					inbound({ method: "item/started", ...item("userMessage", "rec-1") }),
					inbound({
						method: "item/completed",
						...item("userMessage", "rec-1"),
					}),
					inbound({
						method: "item/completed",
						...item("agentMessage", "rec-1"),
					}),
					inbound({ method: "item/started", ...item("userMessage", "rec-2") }),
					inbound({ method: "item/started", ...item("userMessage", 5) }),
					inbound({ method: "item/started", params: { item: "none" } }),
					inbound({ method: "item/started", params: "none" }),
					inbound({ method: "turn/other", ...item("userMessage", "rec-1") }),
					outbound({
						id: 2,
						method: "turn/steer",
						params: { clientUserMessageId: "rec-2" },
					}),
					inbound({ method: "item/started", ...item("userMessage", "rec-2") }),
					outbound({ id: 3, method: "turn/steer", params: "none" }),
					outbound({
						id: 4,
						method: "turn/start",
						params: { clientUserMessageId: "rec-3" },
					}),
					inbound({ method: "item/started", ...item("userMessage", "rec-3") }),
				]);
				yield* transport.send({
					id: 11,
					method: "turn/start",
					params: { clientUserMessageId: "live-1" },
				});
				const frames = [];
				for (let i = 0; i < 8; i++) frames.push(yield* Queue.take(received));
				expect(frames).toEqual([
					{ method: "item/started", ...item("userMessage", "live-1") },
					{ method: "item/completed", ...item("userMessage", "live-1") },
					{ method: "item/completed", ...item("agentMessage", "rec-1") },
					{ method: "item/started", ...item("userMessage", "rec-2") },
					{ method: "item/started", ...item("userMessage", 5) },
					{ method: "item/started", params: { item: "none" } },
					{ method: "item/started", params: "none" },
					{ method: "turn/other", ...item("userMessage", "rec-1") },
				]);
				yield* transport.send({
					id: 12,
					method: "turn/steer",
					params: { clientUserMessageId: "live-2" },
				});
				expect(yield* Queue.take(received)).toEqual({
					method: "item/started",
					...item("userMessage", "live-2"),
				});
				yield* transport.send({ id: 13, method: "turn/steer", params: "none" });
				yield* transport.send({ id: 14, method: "turn/start", params: {} });
				expect(yield* Queue.take(received)).toEqual({
					method: "item/started",
					...item("userMessage", "rec-3"),
				});
			}),
		),
	);
});

describe("createTraceAppServerTransport exit and close", () => {
	it.effect("ends with the recorded exit", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { transport, received, ended } = yield* play([
					inbound({ method: "last" }),
					{ dir: "exit", at: 3, code: 1, signal: "SIGTERM" },
				]);
				const details = { code: 1, signal: "SIGTERM" as const, stderrTail: "" };
				expect(yield* transport.exit).toEqual(details);
				expect(yield* Queue.take(received)).toEqual({ method: "last" });
				const exit = yield* Deferred.await(ended);
				expect(exit._tag === "Failure" && exit.cause).toBeTruthy();
				expect(yield* Effect.flip(transport.send({ method: "x" }))).toEqual(
					new AppServerExited(details),
				);
			}),
		),
	);

	it.effect("closes once, exits 0, and reports what was left", () =>
		Effect.gen(function* () {
			const reportPath = join(tempDir(), "report.jsonl");
			const rows = [
				outbound({ id: 1, method: "a" }),
				outbound({ id: 2, method: "b" }),
				outbound({ id: 3, method: "c" }),
				outbound({ id: 4, method: "d" }),
				outbound({ id: 5, method: "e" }),
				outbound({ id: 6, method: "f" }),
				outbound({ id: 7, method: "g" }),
			];
			const exit = yield* Effect.scoped(
				Effect.gen(function* () {
					const { transport } = yield* play(rows, { reportPath });
					yield* transport.send({ id: 1, method: "a" });
					yield* transport.close;
					yield* transport.close;
					return yield* transport.exit;
				}),
			);
			expect(exit).toEqual({ code: 0, signal: null, stderrTail: "" });
			expect(readJsonLines(reportPath)).toEqual([
				{
					scenario: header.scenario,
					consumed: 1,
					total: 7,
					mismatches: [],
					unconsumed: rows.slice(1, 6),
				},
			]);
		}),
	);

	it.effect("reports to the env path and survives an unwritable one", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			const reportPath = join(dir, "env-report.jsonl");
			vi.stubEnv("CONDUIT_CODEX_APP_SERVER_TRACE_REPORT", reportPath);
			yield* Effect.scoped(play([]));
			expect(readJsonLines(reportPath)).toHaveLength(1);
			writeFileSync(join(dir, "file"), "");
			yield* Effect.scoped(
				play([], { reportPath: join(dir, "file", "report.jsonl") }),
			);
			yield* Effect.scoped(play([], {}));
			expect(readJsonLines(reportPath)).toHaveLength(2);
		}),
	);

	it.effect("writes no report without a path", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { transport } = yield* play([]);
				yield* transport.close;
				expect(yield* transport.exit).toMatchObject({ code: 0 });
			}),
		),
	);
});

describe("createTraceAppServerTransport background terminal lists", () => {
	it.effect("answers each list from the latest recorded page", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { transport, received } = yield* play([
					outbound({ id: 1, method: LIST, params: { threadId: "t" } }),
					inbound({ id: 1, result: { data: ["a"], nextCursor: "c2" } }),
					outbound({ id: 2, method: LIST, params: { cursor: "c2" } }),
					inbound({ id: 2, error: { code: 1, message: "bad" } }),
					outbound({ id: 3, method: LIST, params: { cursor: "c3" } }),
					inbound("not an object"),
					outbound({ id: 4, method: LIST, params: { cursor: "c4" } }),
					outbound({ id: 5, method: "next" }),
					inbound({ method: "after" }),
					outbound({ id: 6, method: LIST, params: { threadId: "t" } }),
					inbound({ id: 6, result: { data: ["b"], nextCursor: null } }),
					outbound({ id: 7, method: LIST, params: { cursor: "c5" } }),
				]);
				expect(yield* Queue.take(received)).toEqual({ method: "after" });
				const listReply = (params: unknown) =>
					Effect.gen(function* () {
						yield* transport.send({ id: 10, method: LIST, params });
						return yield* Queue.take(received);
					});
				expect(yield* listReply({ threadId: "t" })).toEqual({
					id: 10,
					result: { data: ["b"], nextCursor: null },
				});
				expect(yield* listReply("not params")).toEqual({
					id: 10,
					result: { data: ["b"], nextCursor: null },
				});
				expect(yield* listReply({ cursor: "c2" })).toEqual({
					id: 10,
					error: { code: 1, message: "bad" },
				});
				expect(yield* listReply({ cursor: "c3" })).toEqual({
					id: 10,
					result: undefined,
				});
				expect(yield* listReply({ cursor: "c4" })).toEqual({
					id: 10,
					result: undefined,
				});
				expect(yield* listReply({ cursor: "c5" })).toEqual({
					id: 10,
					result: undefined,
				});
				expect(yield* listReply({ cursor: "none" })).toEqual({
					id: 10,
					result: { data: [], nextCursor: null },
				});
			}),
		),
	);
});

describe("createTraceAppServerTransport gate", () => {
	it.live("holds frames, lists and the exit until the gate reaches them", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const dir = tempDir();
				mkdirSync(dir, { recursive: true });
				const gate = join(dir, "gate");
				writeFileSync(gate, "5");
				vi.stubEnv("CONDUIT_CODEX_APP_SERVER_TRACE_GATE", gate);
				const { transport, received } = yield* play([
					inbound({ method: "early" }, 1),
					outbound({ id: 1, method: LIST, params: {} }, 10),
					inbound({ id: 1, result: { data: ["late"] } }, 10),
					inbound({ method: "late" }, 10),
					{ dir: "exit", at: 20, code: 0, signal: null },
				]);
				expect(yield* Queue.take(received)).toEqual({ method: "early" });
				yield* transport.send({ id: 2, method: LIST, params: {} });
				expect(yield* Queue.take(received)).toEqual({
					id: 2,
					result: { data: [], nextCursor: null },
				});
				const late = yield* Effect.forkChild(Queue.take(received));
				const exit = yield* Effect.forkChild(transport.exit);
				yield* Effect.sleep("60 millis");
				expect(late.pollUnsafe()).toBeUndefined();
				writeFileSync(gate, "15");
				expect(yield* Fiber.join(late)).toEqual({ method: "late" });
				yield* transport.send({ id: 3, method: LIST, params: {} });
				expect(yield* Queue.take(received)).toEqual({
					id: 3,
					result: { data: ["late"] },
				});
				yield* Effect.sleep("60 millis");
				expect(exit.pollUnsafe()).toBeUndefined();
				writeFileSync(gate, "25");
				expect(yield* Fiber.join(exit)).toMatchObject({ code: 0 });
			}),
		),
	);
});
