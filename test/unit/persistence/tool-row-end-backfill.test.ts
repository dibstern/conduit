// conduit-test-819ve.2: rows that finished before migration 0092 get an end, so readers that ask
// "has this tool call ended?" read ended_at and give each row today's answer. Failure ways are
// numbered on the bead:
// 1. a finished row is left open, or an end other than its last update is written;
// 2/3. a background launch receipt still open is closed, or one whose outcome came on
//    tool.running stays open;
// 6. a resumed card that finished again is left open;
// 8/9. an import (no events) or an off-head row is missed, or an open off-head receipt closed;
// 5/10. a non-tool part is touched, or a rerun changes anything;
// 12. malformed metadata, which the projector keeps, makes the migration throw;
// 11. the foreground walk counts a backgrounded subagent's open launch receipt.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { keepOffHead } from "../../../src/lib/persistence/effect/history-graph.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { effectMigrationEntries } from "../../../src/lib/persistence/effect/migrations.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../src/lib/persistence/events.js";

const backfill = effectMigrationEntries["0102_tool_row_end_backfill"];

const withStore = <A, E>(
	effect: Effect.Effect<A, E, PersistenceEffectContext>,
) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "tool-row-end-"))),
		(dir) =>
			effect.pipe(
				Effect.provide(
					makePersistenceEffectLayer(join(dir, "events.db"), "test-project"),
				),
			),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

const at = (
	createdAt: number,
	metadata: Record<string, unknown> = {},
	provider = "claude",
) => ({ createdAt, metadata, provider });

const created = (sessionId: string, provider = "claude", parentId?: string) =>
	canonicalEvent(
		"session.created",
		sessionId,
		{ sessionId, title: sessionId, provider, ...(parentId && { parentId }) },
		at(1000, {}, provider),
	);

/** One tool call's events in session `s`; `provider` is the event's. */
const tool = (s: string, partId: string, provider = "claude") => {
	const messageId = `m-${s}`;
	return {
		started: (t: number) =>
			canonicalEvent(
				"tool.started",
				s,
				{
					messageId,
					partId,
					toolName: "Task",
					callId: partId,
					input: { tool: "Task", description: "d", prompt: "p" },
				},
				at(t, {}, provider),
			),
		running: (metadata: Record<string, unknown>, t: number) =>
			canonicalEvent(
				"tool.running",
				s,
				{ messageId, partId, metadata },
				at(t, {}, provider),
			),
		completed: (
			result: string | null,
			t: number,
			options: { providerAt?: number; failed?: boolean } = {},
		) =>
			canonicalEvent(
				"tool.completed",
				s,
				{
					messageId,
					partId,
					result,
					duration: 1,
					...(options.failed && { outcome: "failed" as const }),
				},
				at(
					t,
					options.providerAt === undefined
						? {}
						: { providerCreatedAt: options.providerAt },
					provider,
				),
			),
	};
};

const project = (events: readonly CanonicalEvent[]) =>
	Effect.gen(function* () {
		const store = yield* EventStoreEffectTag;
		const runner = yield* ProjectionRunnerEffectTag;
		yield* runner.recover();
		for (const event of events)
			yield* runner.projectEvent(yield* store.append(event));
	});

const parts = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return yield* sql<{
		id: string;
		type: string;
		status: string | null;
		ended_at: number | null;
	}>`SELECT id, type, status, ended_at FROM message_parts ORDER BY id`;
});

/** A store from before 0092: the projector never wrote an end. */
const forgetEnds = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	yield* sql`UPDATE message_parts SET ended_at = NULL`;
});

/** A store from before 0092 also predates conduit-test-819ve.3: it stored a launch receipt as
 *  completed and kept a background task's outcome in its metadata. */
const storeAsBefore = (
	receipts: readonly string[],
	outcomes: Readonly<Record<string, string>> = {},
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`UPDATE message_parts SET status = 'completed' WHERE id IN ${sql.in(receipts)}`;
		for (const [id, outcome] of Object.entries(outcomes))
			yield* sql`UPDATE message_parts SET metadata = json_set(metadata, '$.outcome', ${outcome})
				WHERE id = ${id}`;
	});

const plain = tool("s1", "plain");
const settled = tool("s1", "settled");
const repeated = tool("s1", "repeated");
const failed = tool("s1", "failed");
const bgOpen = tool("s1", "bg-open");
const bgDone = tool("s1", "bg-done");
const resumed = tool("s2", "resumed", "codex");
const open = tool("s1", "open");

const history = [
	created("s1"),
	created("s2", "codex"),
	plain.started(1010),
	plain.completed("ok", 1011, { providerAt: 905 }),
	settled.started(1020),
	settled.completed("out", 1021),
	settled.completed(null, 1029),
	repeated.started(1030),
	repeated.completed("first", 1031),
	repeated.completed("second", 1032),
	failed.started(1040),
	failed.completed("boom", 1041, { failed: true }),
	bgOpen.started(1050),
	bgOpen.running({ backgrounded: true }, 1051),
	bgOpen.completed("launched", 1052),
	bgDone.started(1060),
	bgDone.running({ backgrounded: true }, 1061),
	bgDone.completed("launched", 1062),
	bgDone.running({ outcome: "completed" }, 1068),
	resumed.started(1070),
	resumed.completed("first pass", 1071),
	resumed.running({ subagentResumed: true }, 1075),
	resumed.completed("second pass", 1079),
	open.started(1090),
];

describe("Tool row end backfill", () => {
	it.effect(
		"ends each finished row at its last update, leaves open rows open, and reruns as a no-op (1, 2, 3, 6, 10)",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* project(history);
					const sql = yield* SqlClient.SqlClient;
					const before = yield* sql<{ id: string; updated_at: number }>`
						SELECT id, updated_at FROM message_parts ORDER BY id`;
					yield* storeAsBefore(["bg-open", "bg-done"], {
						"bg-done": "completed",
					});
					yield* forgetEnds;
					yield* backfill;
					const once = yield* parts;
					yield* backfill;
					expect(yield* parts).toEqual(once);
					const lastUpdate = Object.fromEntries(
						before.map((p) => [p.id, p.updated_at]),
					);
					expect(
						Object.fromEntries(once.map((p) => [p.id, p.ended_at])),
					).toEqual({
						plain: lastUpdate["plain"],
						settled: lastUpdate["settled"],
						repeated: lastUpdate["repeated"],
						failed: lastUpdate["failed"],
						"bg-open": null,
						"bg-done": lastUpdate["bg-done"],
						resumed: lastUpdate["resumed"],
						open: null,
					});
				}),
			),
	);

	it.effect(
		"ends rows with no events and off-head rows the same way, malformed metadata included, and leaves other parts (5, 8, 9, 12)",
		() =>
			withStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const imported = tool("s1", "imported");
					const importedBg = tool("s1", "imported-bg");
					const offHead = tool("s3", "off-head");
					const offHeadBg = tool("s3", "off-head-bg");
					yield* project([
						created("s1"),
						created("s3"),
						imported.started(1010),
						imported.completed("ok", 1011),
						importedBg.started(1020),
						importedBg.running({ backgrounded: true }, 1021),
						importedBg.completed("launched", 1022),
						offHead.started(1030),
						offHead.completed("ok", 1031, { providerAt: 990 }),
						offHeadBg.started(1040),
						offHeadBg.running({ backgrounded: true }, 1041),
						offHeadBg.completed("launched", 1042),
					]);
					yield* sql`INSERT INTO message_parts
						(id, message_id, type, text, status, sort_order, created_at, updated_at, version)
						VALUES ('thinking', 'm-s1', 'thinking', '', 'completed', 9, 1000, 1001, 1)`;
					yield* sql`UPDATE message_parts SET updated_at = 1500 WHERE id = 'imported'`;
					// The projector keeps malformed metadata; the backfill must not throw on it.
					yield* sql`UPDATE message_parts SET metadata = '{oops'
						WHERE id IN ('imported', 'off-head')`;
					yield* sql`DELETE FROM events
						WHERE json_extract(data, '$.partId') IN ('imported', 'imported-bg')`;
					yield* storeAsBefore(["imported-bg", "off-head-bg"]);
					yield* forgetEnds;
					yield* keepOffHead("s3", ["m-s3"]);
					yield* sql`DELETE FROM message_parts WHERE message_id = 'm-s3'`;
					// Its outcome lands after the move, so the projector never applied it.
					yield* (yield* EventStoreEffectTag).append(
						offHeadBg.running({ outcome: "completed" }, 1050),
					);
					yield* backfill;
					expect(yield* parts).toEqual([
						{
							id: "imported",
							type: "tool",
							status: "completed",
							ended_at: 1500,
						},
						{
							id: "imported-bg",
							type: "tool",
							status: "completed",
							ended_at: null,
						},
						{
							id: "thinking",
							type: "thinking",
							status: "completed",
							ended_at: null,
						},
					]);
					const kept = yield* sql<{ row_key: string; ended_at: number | null }>`
						SELECT row_key, json_extract(row_json, '$.ended_at') AS ended_at
						FROM history_off_head
						WHERE source_table = 'message_parts' ORDER BY row_key`;
					expect(kept).toEqual([
						{ row_key: "off-head", ended_at: 1031 },
						{ row_key: "off-head-bg", ended_at: null },
					]);
				}),
			),
	);

	it.effect(
		"an interrupted parent idles its foreground subagent, not a backgrounded one whose receipt is open (11)",
		() =>
			withStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const foreground = tool("p", "fg-task");
					const background = tool("p", "bg-task");
					const late = tool("p", "late-task");
					const busy = (sessionId: string) =>
						canonicalEvent(
							"session.status",
							sessionId,
							{ sessionId, status: "busy" },
							at(1001),
						);
					yield* project([
						created("p"),
						created("fg-child", "claude", "p"),
						created("bg-child", "claude", "p"),
						created("late-child", "claude", "p"),
						canonicalEvent(
							"input.admitted",
							"p",
							{
								sessionId: "p",
								inputId: "u-r1",
								delivery: "queue",
								request: { text: "hi", images: [] },
							},
							at(1002),
						),
						canonicalEvent(
							"input.sent",
							"p",
							{ sessionId: "p", inputId: "u-r1" },
							at(1003),
						),
						canonicalEvent(
							"message.created",
							"p",
							{ messageId: "u-r1", role: "user", sessionId: "p" },
							at(1003, { runId: "r1" }),
						),
						canonicalEvent(
							"run.requested",
							"p",
							{ runId: "r1", inputId: "u-r1" },
							at(1004, { runId: "r1" }),
						),
						canonicalEvent(
							"run.started",
							"p",
							{ inputId: "u-r1", requestedRunId: "r1" },
							at(1005, { runId: "r1" }),
						),
						canonicalEvent(
							"message.created",
							"p",
							{
								messageId: "m-p",
								role: "assistant",
								sessionId: "p",
								parentID: "u-r1",
							},
							at(1006, { runId: "r1" }),
						),
						foreground.started(1010),
						foreground.running({ childSessionId: "fg-child" }, 1011),
						busy("fg-child"),
						background.started(1020),
						background.running(
							{ childSessionId: "bg-child", backgrounded: true },
							1021,
						),
						background.completed("launched", 1022),
						// A link that lands after its tool ended starts nothing.
						late.started(1030),
						late.completed("done", 1031),
						late.running({ childSessionId: "late-child" }, 1032),
					]);
					const statuses = sql<{ id: string; status: string }>`
						SELECT id, status FROM sessions WHERE id <> 'p' ORDER BY id`;
					expect(yield* statuses).toEqual([
						{ id: "bg-child", status: "busy" },
						{ id: "fg-child", status: "busy" },
						{ id: "late-child", status: "idle" },
					]);
					expect((yield* parts).find((p) => p.id === "bg-task")).toMatchObject({
						status: null,
						ended_at: null,
					});
					yield* project([
						canonicalEvent(
							"turn.interrupted",
							"p",
							{ messageId: "m-p" },
							at(1040, { runId: "r1" }),
						),
					]);
					expect(yield* statuses).toEqual([
						{ id: "bg-child", status: "busy" },
						{ id: "fg-child", status: "idle" },
						{ id: "late-child", status: "idle" },
					]);
				}),
			),
	);
});
