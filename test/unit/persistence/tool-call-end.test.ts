// Tool Call End at its interface, on real SQLite with seeded tool rows (conduit-test-819ve.1).
// Failure ways (bead notes): an Outcome on an ended row moves its end or rewrites ended_by; a late
// Outcome does not fill status; an Outcome leaves a non-NULL ended_by on an open row; RunEnded
// closes a background row (the background column, a live task, a task-linked row under an Unknown
// list), or reads a stale `metadata.backgrounded` as background (ADR-0017 3), a
// pending-question row or a row under them, misses open children, touches another Run's rows or
// rewrites an ended row; reopen leaves ended_by or status behind; touched message ids are wrong;
// a non-tool part or an unknown part id is written or fails.
// conduit-test-819ve.3: RunEnded writes a status; a `stopped` Outcome is refused or ends nothing;
// a row has a status but no end, or a status no Outcome gave it.
// conduit-test-819ve.4: Delisted misses the task's row in a contained session, its open children
// or a row under an ended one; ends another session's row with the same task id (Codex ids are
// pids); rewrites an ended row's end or cause; writes a status; a later Outcome moves its end.
// conduit-test-819ve.6: Forked pairs a copy with the wrong source, changes an ended copy's end,
// leaves a copy of an open row (or its open child) open, writes the source, a non-tool part or
// another session's rows, or moves an end when redelivered or forked again.
// conduit-test-819ve.5: Lost skips a background or pending-question row, misses a child in another
// session or Run, rewrites an earlier end, writes a status, or touches another Run's rows.
// conduit-test-819ve.32: the failure modes in the bead's notes; a cause that arrives while the row
// is off head is dropped or lands differently, a tree walk stops at a store boundary, or an
// off-head message is stamped.
import { Effect, ManagedRuntime } from "effect";
import { SqlClient, Statement } from "effect/sql";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	keepOffHead,
	restoreToHead,
} from "../../../src/lib/persistence/effect/history-graph.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import {
	endToolCalls,
	readToolCallEnd,
	reopenToolCall,
	type ToolCallEnd,
} from "../../../src/lib/persistence/effect/tool-call-end.js";
import {
	ledgerTask,
	type TasksView,
} from "../../../src/lib/provider/run-ledger/run-ledger-model.js";

const makeRuntime = () =>
	ManagedRuntime.make(makePersistenceEffectLayer(":memory:", "test-project"));
let runtime: ReturnType<typeof makeRuntime>;
beforeEach(() => {
	runtime = makeRuntime();
});
afterEach(() => runtime.dispose());

const run = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
	runtime.runPromise(effect);

interface Seed {
	readonly id: string;
	readonly message?: string;
	readonly run?: string;
	readonly parent?: string;
	readonly metadata?: Record<string, unknown>;
	readonly background?: true;
	readonly status?: string | null;
	readonly endedAt?: number;
	readonly endedBy?: string;
	readonly type?: "tool" | "text";
}

const seed = (rows: readonly Seed[]) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT OR IGNORE INTO sessions (id, project_id, provider, title, created_at, updated_at)
			VALUES ('s1', 'test-project', 'claude', 's1', 1, 1)`;
		yield* sql`INSERT OR IGNORE INTO messages (id, session_id, role, text, created_at, updated_at)
			VALUES ('m1', 's1', 'assistant', '', 1, 1), ('m2', 's1', 'assistant', '', 1, 1)`;
		for (const [order, row] of rows.entries())
			yield* sql`INSERT INTO message_parts
				(id, message_id, type, tool_name, call_id, status, sort_order, created_at, updated_at,
					metadata, background, run_id, parent_tool_id, ended_at, ended_by)
				VALUES (${row.id}, ${row.message ?? "m1"}, ${row.type ?? "tool"}, 'Bash', ${row.id},
					${row.status ?? null}, ${order}, 1, 1,
					${row.metadata ? JSON.stringify(row.metadata) : null}, ${row.background ? 1 : 0},
					${row.run ?? "r1"},
					${row.parent ?? null}, ${row.endedAt ?? null}, ${row.endedBy ?? null})`;
	});

const rows = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const all = yield* sql<{
		id: string;
		status: string | null;
		ended_at: number | null;
		ended_by: string | null;
	}>`SELECT id, status, ended_at, ended_by FROM message_parts ORDER BY id`;
	return Object.fromEntries(all.map(({ id, ...rest }) => [id, rest]));
});

const ctx = { version: 7 };
const end = (cause: ToolCallEnd) => endToolCalls(cause, ctx);
const live = (...taskIds: string[]): TasksView => ({
	tag: "live",
	label: "rn:1",
	tasks: taskIds.map((taskId) =>
		ledgerTask({
			key: { taskId },
			taskType: "local_bash",
			description: taskId,
			ambient: false,
		}),
	),
});

describe("Outcome", () => {
	it("ends an open row at its time with no cause, and fills only the status of an ended one", async () => {
		await run(
			seed([
				{ id: "open" },
				{ id: "openStopped" },
				{ id: "byRun", endedAt: 1020, endedBy: "run" },
				{ id: "byOutcome", status: "completed", endedAt: 1015 },
				{ id: "text", type: "text" },
			]),
		);
		const touched = await run(
			Effect.all([
				end({ _tag: "Outcome", part: "open", status: "error", at: 1050 }),
				end({
					_tag: "Outcome",
					part: "openStopped",
					status: "stopped",
					at: 1060,
				}),
				end({ _tag: "Outcome", part: "byRun", status: "error", at: 1070 }),
				end({
					_tag: "Outcome",
					part: "byOutcome",
					status: "stopped",
					at: 1080,
				}),
				end({ _tag: "Outcome", part: "text", status: "completed", at: 1090 }),
				end({
					_tag: "Outcome",
					part: "missing",
					status: "completed",
					at: 1090,
				}),
			]),
		);
		expect(touched).toEqual([["m1"], ["m1"], ["m1"], ["m1"], [], []]);
		expect(await run(rows)).toEqual({
			open: { status: "error", ended_at: 1050, ended_by: null },
			openStopped: { status: "stopped", ended_at: 1060, ended_by: null },
			byRun: { status: "error", ended_at: 1020, ended_by: "run" },
			byOutcome: { status: "stopped", ended_at: 1015, ended_by: null },
			text: { status: null, ended_at: null, ended_by: null },
		});
	});
});

describe("RunEnded", () => {
	it("ends the Run's open foreground rows and their open children, and nothing else", async () => {
		await run(
			seed([
				{ id: "fg" },
				{ id: "fgChild", parent: "fg", message: "m2" },
				{ id: "fgChildDone", parent: "fg", status: "completed", endedAt: 900 },
				{ id: "bgFlag", background: true },
				{ id: "bgFlagChild", parent: "bgFlag", message: "m2" },
				{ id: "staleKey", metadata: { backgrounded: true } },
				{ id: "liveTask", metadata: { providerTaskId: "task-live" } },
				{ id: "goneTask", metadata: { providerTaskId: "task-gone" } },
				{ id: "asking" },
				{ id: "answered" },
				{ id: "done", status: "error", endedAt: 950 },
				{ id: "otherRun", run: "r2" },
			]),
		);
		await run(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO pending_approvals (id, session_id, type, status, created_at, details) VALUES
					('q1', 's1', 'question', 'pending', 1, '{"toolUseId":"asking"}'),
					('q2', 's1', 'question', 'resolved', 1, '{"toolUseId":"answered"}')`;
			}),
		);
		const touched = await run(
			end({
				_tag: "RunEnded",
				run: "r1",
				liveTasks: live("task-live"),
				at: 2000,
			}),
		);
		expect([...touched].sort()).toEqual(["m1", "m2"]);
		// The Run's end is not the tool's outcome, so it leaves the status NULL.
		const byRun = { status: null, ended_at: 2000, ended_by: "run" };
		const open = { status: null, ended_at: null, ended_by: null };
		expect(await run(rows)).toEqual({
			fg: byRun,
			fgChild: byRun,
			fgChildDone: { status: "completed", ended_at: 900, ended_by: null },
			bgFlag: open,
			bgFlagChild: open,
			staleKey: byRun,
			liveTask: open,
			goneTask: byRun,
			asking: open,
			answered: byRun,
			done: { status: "error", ended_at: 950, ended_by: null },
			otherRun: open,
		});
	});

	it("leaves every task-linked row open while the ledger cannot tell which tasks are live", async () => {
		await run(
			seed([
				{ id: "fg" },
				{ id: "linked", metadata: { providerTaskId: "task-1" } },
				{ id: "linkedChild", parent: "linked" },
			]),
		);
		await run(
			end({
				_tag: "RunEnded",
				run: "r1",
				liveTasks: { tag: "unknown", label: "rn:2" },
				at: 2000,
			}),
		);
		expect(await run(rows)).toMatchObject({
			fg: { ended_by: "run" },
			linked: { ended_at: null },
			linkedChild: { ended_at: null },
		});
	});
});

describe("Delisted", () => {
	it("ends each task's open row and the open rows under it across the session's family, and nothing else", async () => {
		await run(seed([]));
		await run(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO sessions (id, project_id, provider, title, created_at, updated_at, parent_id)
					VALUES ('child', 'test-project', 'claude', 'child', 1, 1, 's1'),
						('other', 'test-project', 'codex', 'other', 1, 1, NULL)`;
				yield* sql`INSERT INTO messages (id, session_id, role, text, created_at, updated_at)
					VALUES ('mChild', 'child', 'assistant', '', 1, 1), ('mOther', 'other', 'assistant', '', 1, 1)`;
			}),
		);
		await run(
			seed([
				{ id: "task", metadata: { providerTaskId: "t1" } },
				{ id: "taskChild", parent: "task", message: "m2" },
				{ id: "taskChildDone", parent: "task", status: "error", endedAt: 900 },
				{ id: "grandchild", parent: "taskChildDone" },
				{ id: "nested", message: "mChild", metadata: { providerTaskId: "t2" } },
				{
					id: "endedTask",
					metadata: { providerTaskId: "t1" },
					endedAt: 950,
					endedBy: "run",
				},
				{ id: "stillListed", metadata: { providerTaskId: "t3" } },
				{
					id: "otherSession",
					message: "mOther",
					metadata: { providerTaskId: "t1" },
				},
				{ id: "fg" },
			]),
		);
		const touched = await run(
			end({ _tag: "Delisted", session: "s1", tasks: ["t1", "t2"], at: 2000 }),
		);
		expect([...touched].sort()).toEqual(["m1", "m2", "mChild"]);
		const delisted = { status: null, ended_at: 2000, ended_by: "delisted" };
		const open = { status: null, ended_at: null, ended_by: null };
		expect(await run(rows)).toEqual({
			task: delisted,
			taskChild: delisted,
			taskChildDone: { status: "error", ended_at: 900, ended_by: null },
			grandchild: delisted,
			nested: delisted,
			endedTask: { status: null, ended_at: 950, ended_by: "run" },
			stillListed: open,
			otherSession: open,
			fg: open,
		});
		expect(
			await run(end({ _tag: "Delisted", session: "s1", tasks: [], at: 3000 })),
		).toEqual([]);
	});

	it("loses to an earlier Outcome and wins against a later one, which fills only the status", async () => {
		await run(
			seed([
				{ id: "outcomeFirst", metadata: { providerTaskId: "t1" } },
				{ id: "delistedFirst", metadata: { providerTaskId: "t2" } },
			]),
		);
		await run(
			end({
				_tag: "Outcome",
				part: "outcomeFirst",
				status: "completed",
				at: 1000,
			}),
		);
		await run(
			end({ _tag: "Delisted", session: "s1", tasks: ["t1", "t2"], at: 1100 }),
		);
		await run(
			end({
				_tag: "Outcome",
				part: "delistedFirst",
				status: "error",
				at: 1200,
			}),
		);
		expect(await run(rows)).toEqual({
			outcomeFirst: { status: "completed", ended_at: 1000, ended_by: null },
			delistedFirst: { status: "error", ended_at: 1100, ended_by: "delisted" },
		});
	});
});

describe("Lost", () => {
	it("ends every open row of the Runs and under them, background and asking alike; a late Outcome fills only the status", async () => {
		await run(
			seed([
				{ id: "fg" },
				{ id: "bgFlag", background: true },
				{ id: "bgChild", parent: "bgFlag", message: "m2", run: "r9" },
				{ id: "liveTask", metadata: { providerTaskId: "task-live" } },
				{ id: "asking" },
				{ id: "done", status: "error", endedAt: 950 },
				{ id: "byRun", endedAt: 1020, endedBy: "run" },
				{ id: "secondRun", run: "r3" },
				{ id: "otherRun", run: "r2" },
			]),
		);
		await run(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO pending_approvals (id, session_id, type, status, created_at, details) VALUES
					('q1', 's1', 'question', 'pending', 1, '{"toolUseId":"asking"}')`;
			}),
		);
		const touched = await run(
			end({ _tag: "Lost", runs: ["r1", "r3"], at: 3000 }),
		);
		expect([...touched].sort()).toEqual(["m1", "m2"]);
		const lost = { status: null, ended_at: 3000, ended_by: "lost" };
		expect(await run(rows)).toEqual({
			fg: lost,
			bgFlag: lost,
			bgChild: lost,
			liveTask: lost,
			asking: lost,
			done: { status: "error", ended_at: 950, ended_by: null },
			byRun: { status: null, ended_at: 1020, ended_by: "run" },
			secondRun: lost,
			otherRun: { status: null, ended_at: null, ended_by: null },
		});
		await run(
			end({ _tag: "Outcome", part: "bgFlag", status: "completed", at: 3500 }),
		);
		expect((await run(rows))["bgFlag"]).toEqual({
			...lost,
			status: "completed",
		});
		expect(await run(end({ _tag: "Lost", runs: [], at: 4000 }))).toEqual([]);
	});
});

describe("reopenToolCall", () => {
	it("clears the end and its cause and runs the row again, so the next cause ends it", async () => {
		await run(
			seed([
				{ id: "resumed", status: "completed", endedAt: 1020, endedBy: "run" },
			]),
		);
		expect(await run(reopenToolCall("resumed", ctx))).toEqual(["m1"]);
		expect((await run(rows))["resumed"]).toEqual({
			status: null,
			ended_at: null,
			ended_by: null,
		});
		await run(
			end({ _tag: "Outcome", part: "resumed", status: "completed", at: 3000 }),
		);
		expect((await run(rows))["resumed"]).toEqual({
			status: "completed",
			ended_at: 3000,
			ended_by: null,
		});
		expect(await run(reopenToolCall("missing", ctx))).toEqual([]);
	});
});

describe("Forked", () => {
	// Session `f` forked from s1; inheritance copied each row into m1_f with no end of its own.
	const fork = Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT INTO sessions (id, project_id, provider, title, created_at, updated_at)
			VALUES ('f', 'test-project', 'claude', 'f', 1, 1)`;
		yield* sql`INSERT INTO messages (id, session_id, role, text, created_at, updated_at)
			VALUES ('m1_f', 'f', 'assistant', '', 1, 1)`;
	});
	const forked = { _tag: "Forked", from: "s1", into: "f", at: 1030 } as const;

	it("gives each copy its source's end, and a copy of an open row is lost at the fork", async () => {
		await run(
			Effect.gen(function* () {
				yield* seed([
					{ id: "done", status: "completed", endedAt: 1013 },
					{ id: "err", status: "error", endedAt: 1014 },
					{ id: "byRun", endedAt: 1020, endedBy: "run" },
					{ id: "open" },
					{ id: "child", parent: "open" },
					{ id: "text", type: "text" },
					// Another session's row that happens to carry the suffix.
					{ id: "x_f" },
				]);
				yield* fork;
				yield* seed(
					["done", "err", "byRun", "open", "child", "text", "stray"].map(
						(id) => ({
							id: `${id}_f`,
							message: "m1_f",
							type: id === "text" ? ("text" as const) : ("tool" as const),
							...(id === "child" ? { parent: "open" } : {}),
						}),
					),
				);
			}),
		);
		const sources = Object.fromEntries(
			Object.entries(await run(rows)).filter(([id]) => !id.endsWith("_f")),
		);
		expect(await run(end(forked))).toEqual(["m1_f"]);
		const after = await run(rows);
		expect(after).toMatchObject(sources);
		const lost = { status: null, ended_at: 1030, ended_by: "lost" };
		const open = { status: null, ended_at: null, ended_by: null };
		expect(after).toMatchObject({
			done_f: { status: "completed", ended_at: 1013, ended_by: null },
			err_f: { status: "error", ended_at: 1014, ended_by: null },
			byRun_f: { status: null, ended_at: 1020, ended_by: "run" },
			open_f: lost,
			child_f: lost,
			text_f: open,
			stray_f: open,
			x_f: open,
		});
		// A redelivered fork moves nothing.
		expect(await run(end({ ...forked, at: 1090 }))).toEqual([]);
		expect(await run(rows)).toEqual(after);
	});

	it("a fork of a fork keeps the end its source copied, lost included", async () => {
		await run(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seed([{ id: "open" }]);
				yield* fork;
				yield* seed([{ id: "open_f", message: "m1_f" }]);
				yield* end(forked);
				yield* sql`INSERT INTO sessions (id, project_id, provider, title, created_at, updated_at)
					VALUES ('g', 'test-project', 'claude', 'g', 1, 1)`;
				yield* sql`INSERT INTO messages (id, session_id, role, text, created_at, updated_at)
					VALUES ('m1_f_g', 'g', 'assistant', '', 1, 1)`;
				yield* seed([{ id: "open_f_g", message: "m1_f_g" }]);
			}),
		);
		expect(
			await run(end({ _tag: "Forked", from: "f", into: "g", at: 1040 })),
		).toEqual(["m1_f_g"]);
		expect((await run(rows))["open_f_g"]).toEqual({
			status: null,
			ended_at: 1030,
			ended_by: "lost",
		});
	});
});

describe("off head", () => {
	it("ends a row kept off head as it would on the head, walks trees across both, and stamps only head messages", async () => {
		await run(
			seed(
				(
					[
						{ id: "outcome" },
						{ id: "outcomeAfterRun", endedAt: 1020, endedBy: "run" },
						{ id: "task", metadata: { providerTaskId: "t1" } },
						{ id: "taskChild", parent: "task" },
						{ id: "underOffTask", parent: "task", message: "m1", run: "r9" },
						{ id: "lostHead", message: "m1", run: "r3" },
						{ id: "offUnderHead", parent: "lostHead", run: "r9" },
						{ id: "fg" },
						{ id: "bg", background: true },
						{
							id: "resumed",
							status: "completed",
							endedAt: 1020,
							endedBy: "run",
						},
						{ id: "text", type: "text", run: "r3" },
					] satisfies Seed[]
				).map((row) => ({ message: "m2", run: "r1", ...row })),
			),
		);
		const touched = await run(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE messages SET history_node_id = 'n2' WHERE id = 'm2'`;
				yield* keepOffHead("s1", ["m2"]);
				yield* sql`DELETE FROM messages WHERE id = 'm2'`;
				return yield* Effect.all([
					end({ _tag: "Outcome", part: "outcome", status: "error", at: 1050 }),
					end({
						_tag: "Outcome",
						part: "outcomeAfterRun",
						status: "completed",
						at: 1060,
					}),
					end({ _tag: "Delisted", session: "s1", tasks: ["t1"], at: 2000 }),
					end({ _tag: "Lost", runs: ["r3"], at: 3000 }),
					end({ _tag: "RunEnded", run: "r1", liveTasks: live(), at: 4000 }),
					reopenToolCall("resumed", ctx),
				]);
			}),
		);
		expect(touched).toEqual([[], [], ["m1"], ["m1"], [], []]);
		expect(await run(rows)).toEqual({
			underOffTask: { status: null, ended_at: 2000, ended_by: "delisted" },
			lostHead: { status: null, ended_at: 3000, ended_by: "lost" },
		});
		const restored = await run(
			Effect.gen(function* () {
				yield* restoreToHead("s1", ["n2"], 9);
				const sql = yield* SqlClient.SqlClient;
				return yield* sql<{
					metadata: string | null;
					updated_at: number;
				}>`SELECT metadata, updated_at FROM message_parts WHERE id = 'task'`;
			}),
		);
		// Only the end, its cause, its status and its time land; the row keeps its metadata text.
		expect(restored).toEqual([
			{ metadata: '{"providerTaskId":"t1"}', updated_at: 2000 },
		]);
		const delisted = { status: null, ended_at: 2000, ended_by: "delisted" };
		const lost = { status: null, ended_at: 3000, ended_by: "lost" };
		const open = { status: null, ended_at: null, ended_by: null };
		expect(await run(rows)).toEqual({
			outcome: { status: "error", ended_at: 1050, ended_by: null },
			outcomeAfterRun: { status: "completed", ended_at: 1020, ended_by: "run" },
			task: delisted,
			taskChild: delisted,
			underOffTask: delisted,
			lostHead: lost,
			offUnderHead: lost,
			fg: { status: null, ended_at: 4000, ended_by: "run" },
			bg: open,
			resumed: open,
			text: open,
		});
	});

	it("reads a call's end wherever its row lives", async () => {
		await run(
			seed([
				{ id: "head", endedAt: 1020, endedBy: "run" },
				{ id: "copy", message: "m2", endedAt: 1030, endedBy: "lost" },
			]),
		);
		const ends = await run(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE messages SET history_node_id = 'n2' WHERE id = 'm2'`;
				yield* keepOffHead("s1", ["m2"]);
				yield* sql`DELETE FROM messages WHERE id = 'm2'`;
				return yield* Effect.all(
					["head", "copy", "missing"].map(readToolCallEnd),
				);
			}),
		);
		expect(ends).toEqual([
			{ type: "tool", ended_at: 1020, ended_by: "run" },
			{ type: "tool", ended_at: 1030, ended_by: "lost" },
			undefined,
		]);
	});
});

type Step =
	| {
			readonly kind: "outcome";
			readonly part: number;
			readonly status: "completed" | "error" | "stopped";
	  }
	| { readonly kind: "runEnded" }
	| { readonly kind: "delisted"; readonly part: number }
	| { readonly kind: "reopen"; readonly part: number };

const PARTS = ["a", "b", "c"] as const;
const part = fc.integer({ min: 0, max: PARTS.length - 1 });
const step: fc.Arbitrary<Step> = fc.oneof(
	fc.record({
		kind: fc.constant("outcome" as const),
		part,
		status: fc.constantFrom(
			"completed" as const,
			"error" as const,
			"stopped" as const,
		),
	}),
	fc.record({ kind: fc.constant("runEnded" as const) }),
	fc.record({ kind: fc.constant("delisted" as const), part }),
	fc.record({ kind: fc.constant("reopen" as const), part }),
);

describe("property", () => {
	it("an end never moves except by reopen, ended_by is NULL exactly when the Outcome came first, and the status is the last Outcome", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(step, { maxLength: 25 }), async (steps) => {
				await run(
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						yield* sql`DELETE FROM message_parts`;
					}),
				);
				// "c" sits under "a", so a Run's end or a's task leaving the list reaches it through
				// the tree. Task "tc" has no row.
				await run(
					seed([
						{ id: "a", metadata: { providerTaskId: "ta" } },
						{ id: "b", metadata: { providerTaskId: "tb" } },
						{ id: "c", parent: "a" },
					]),
				);
				const family: Record<string, readonly string[]> = {
					a: ["a", "c"],
					b: ["b"],
					c: [],
				};
				// The first cause since the row last opened.
				const first = new Map<string, { at: number; by: string | null }>();
				// The last Outcome since the row last opened.
				const outcome = new Map<string, string>();
				for (const [index, s] of steps.entries()) {
					const at = 1000 + index;
					if (s.kind === "outcome") {
						const id = PARTS[s.part] ?? "a";
						await run(end({ _tag: "Outcome", part: id, status: s.status, at }));
						if (!first.has(id)) first.set(id, { at, by: null });
						outcome.set(id, s.status);
					} else if (s.kind === "runEnded") {
						await run(
							end({
								_tag: "RunEnded",
								run: "r1",
								liveTasks: { tag: "none" },
								at,
							}),
						);
						for (const id of PARTS)
							if (!first.has(id)) first.set(id, { at, by: "run" });
					} else if (s.kind === "delisted") {
						const task = PARTS[s.part] ?? "a";
						await run(
							end({ _tag: "Delisted", session: "s1", tasks: [`t${task}`], at }),
						);
						for (const id of family[task] ?? [])
							if (!first.has(id)) first.set(id, { at, by: "delisted" });
					} else {
						const id = PARTS[s.part] ?? "a";
						await run(reopenToolCall(id, ctx));
						first.delete(id);
						outcome.delete(id);
					}
					const stored = await run(rows);
					for (const id of PARTS)
						expect([
							id,
							stored[id]?.ended_at,
							stored[id]?.ended_by,
							stored[id]?.status,
						]).toEqual([
							id,
							first.get(id)?.at ?? null,
							first.get(id)?.by ?? null,
							outcome.get(id) ?? null,
						]);
				}
			}),
			{ numRuns: 100 },
		);
	});
});

interface LostRow {
	readonly run: "r1" | "r2";
	readonly parent: number | null;
	readonly metadata: Record<string, unknown> | null;
	readonly background: boolean;
	readonly asking: boolean;
	readonly ended: null | { readonly at: number; readonly by: "run" | null };
}
const lostRow: fc.Arbitrary<LostRow> = fc.record({
	run: fc.constantFrom("r1" as const, "r2" as const),
	parent: fc.option(fc.nat(), { nil: null }),
	metadata: fc.constantFrom(null, { providerTaskId: "task-1" }),
	background: fc.boolean(),
	asking: fc.boolean(),
	ended: fc.option(
		fc.record({
			at: fc.integer({ min: 100, max: 900 }),
			by: fc.constantFrom("run" as const, null),
		}),
		{ nil: null },
	),
});

describe("Lost property", () => {
	it("nothing stays open under an ended scope, and nothing else moves", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(lostRow, { minLength: 1, maxLength: 8 }),
				async (drawn) => {
					await run(
						Effect.gen(function* () {
							const sql = yield* SqlClient.SqlClient;
							yield* sql`DELETE FROM message_parts`;
							yield* sql`DELETE FROM pending_approvals`;
						}),
					);
					// A parent is always an earlier row, so the rows form a forest.
					const parents = drawn.map(({ parent }, index) =>
						parent === null || index === 0 ? null : parent % index,
					);
					await run(
						seed(
							drawn.map((row, index) => ({
								id: `p${index}`,
								run: row.run,
								...(parents[index] === null
									? {}
									: { parent: `p${parents[index]}` }),
								...(row.metadata === null ? {} : { metadata: row.metadata }),
								...(row.background && { background: true as const }),
								...(row.ended === null
									? {}
									: {
											endedAt: row.ended.at,
											...(row.ended.by === null
												? { status: "completed" }
												: { endedBy: row.ended.by }),
										}),
							})),
						),
					);
					await run(
						Effect.gen(function* () {
							const sql = yield* SqlClient.SqlClient;
							for (const [index, row] of drawn.entries())
								if (row.asking)
									yield* sql`INSERT INTO pending_approvals (id, session_id, type, status, created_at, details)
										VALUES (${`q${index}`}, 's1', 'question', 'pending', 1, ${JSON.stringify({ toolUseId: `p${index}` })})`;
						}),
					);
					const before = await run(rows);
					await run(end({ _tag: "Lost", runs: ["r1"], at: 5000 }));
					const after = await run(rows);
					const underLost = (index: number): boolean =>
						drawn[index]?.run === "r1" ||
						(parents[index] !== null && underLost(parents[index] ?? 0));
					for (const index of drawn.keys()) {
						const id = `p${index}`;
						const was = before[id];
						expect(after[id]).toEqual(
							underLost(index) && was?.ended_at === null
								? { status: null, ended_at: 5000, ended_by: "lost" }
								: was,
						);
					}
				},
			),
			{ numRuns: 100 },
		);
	});
});

// The planner's statistics from a store of 980,000 parts, where it read the whole table into a
// temporary index on every snapshot that dropped a task and every Run's end: up to 5 s, with the
// event loop blocked.
it("finds child rows by index on a large store", async () => {
	const details = await run(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* seed([{ id: "task", metadata: { providerTaskId: "t1" } }]);
			yield* sql`ANALYZE`;
			yield* sql`DELETE FROM sqlite_stat1`;
			for (const [table, index, stat] of [
				["message_parts", "idx_message_parts_parent_tool", "9311 134"],
				["message_parts", "idx_message_parts_run", "17619 37"],
				["message_parts", "idx_message_parts_message", "55696 1 1"],
				["message_parts", "sqlite_autoindex_message_parts_1", "55696 1"],
				["messages", "idx_messages_session_order", "60229 134 1 1 1"],
				["messages", "sqlite_autoindex_messages_1", "60229 1"],
			] as const)
				yield* sql`INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (${table}, ${index}, ${stat})`;
			yield* sql`ANALYZE sqlite_schema`;
			const walks: (readonly [string, readonly unknown[]])[] = [];
			const capture = Effect.provideService(
				Statement.CurrentTransformer,
				(statement) =>
					Effect.sync(() => {
						const compiled = statement.compile();
						if (compiled[0].includes("tree(")) walks.push(compiled);
						return statement;
					}),
			);
			for (const cause of [
				{ _tag: "Delisted", session: "s1", tasks: ["t1"], at: 2 },
				{ _tag: "Lost", runs: ["r1"], at: 3 },
				{ _tag: "RunEnded", run: "r1", liveTasks: live(), at: 4 },
			] satisfies ToolCallEnd[])
				yield* end(cause).pipe(capture);
			expect(walks).toHaveLength(3);
			const plans = yield* Effect.forEach(walks, ([text, params]) =>
				sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params),
			);
			return plans.flat().map(({ detail }) => detail);
		}),
	);
	expect(details.filter((detail) => detail.includes("AUTOMATIC"))).toEqual([]);
});
