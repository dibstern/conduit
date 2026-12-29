// Tool rows carry the Run Ledger's run id, the folder, real start and end times and the parent tool
// (82tn.45), against real SQLite through the projection runner. This file covers the wiring from
// events to the row; the end rules themselves are Tool Call End's (tool-call-end.test.ts). Failure
// modes are numbered in the lane audit (lane-45/audit.md) and conduit-test-819ve.1's notes:
// 1. a row whose run is unknown at projection time gets a guessed run id, not null;
// 2. an old store's rows get invented values after the migration, or a replay stamps differently;
// 3. a background Bash outliving two runs is closed at run 1's or run 2's end;
// 4. a subagent tool nested two deep points at the root Task, or gets no run id;
// 5. a resultless completion (the turn-end settle) reaches a finished row;
// 6. run-end closing reads as failed rather than ended by the run;
// 8. a redelivered tool.started re-stamps a row with a later Run;
// 9. a wake Run's row gets no folder though the session's launch folder is known;
// 10. a subagent's terminal event ends the parent Run;
// 13. run-end closing does not advance the read model;
// 14. a background launch receipt ends its row, its outcome does not, or a resume leaves it ended.
// 15. (conduit-test-819ve.4) a snapshot that drops a task leaves its row open, ends it in a later
//     transaction, or replays to a different end.
// 16 (conduit-test-819ve.5). a runner's loss leaves a row of its label's Runs open on a provider
//    with no task list, closes it as ended by the run, or reaches a row that started after it.
// 17 (conduit-test-819ve.26). a thinking part opened after its Run ended stays running when its
//    runner is lost, or a subagent's does; the loss closes a part a later runner opened; the
//    backfill misses a stuck part, closes a later runner's, or is not idempotent.
// 18 (conduit-test-5dwwx.32.4). a subagent's step misses an open ancestor Task, or reaches an
//    ended one; a Task's own pings count as its family's progress; the ancestor's message keeps
//    its version, so its card never re-reads; the wire drops the step, or dates the card's quiet
//    from its pings.
// 19 (conduit-test-5dwwx.32.6). an OpenCode subagent's step finds no Task, since OpenCode's task
//    tool names its child under `sessionId`, not `childSessionId`.
// 20 (conduit-test-5dwwx.32.7). a subagent writing or thinking at length leaves its Task's
//    family progress stale, so the card reads quiet; or each delta rewrites the Task and
//    re-stamps its message; or the text is named as the family's step.
// 21 (conduit-test-819ve.32). a row a rewind took off the Head misses the loss of its runner or
//    its own outcome, so an undo brings it back open; a resultless settle reaches its lost copy;
//    a replay ends it differently; the backfill misses the copy or is not idempotent.
// 22 (conduit-test-5dwwx.32.10). a subagent's row stamped before its Task named the subagent keeps
//    no parent Task, so its progress misses the Tasks above; or its adoption names an older step
//    over an ancestor's newer one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { effectMigrationEntries } from "../../../src/lib/persistence/effect/migrations.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { loadLedgerView } from "../../../src/lib/persistence/effect/run-ledger-store.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../src/lib/persistence/events.js";
import { messageRowsToHistory } from "../../../src/lib/persistence/session-history-adapter.js";

const withStore = <A, E>(
	effect: Effect.Effect<A, E, PersistenceEffectContext>,
) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "tool-rows-ledger-"))),
		(dir) =>
			effect.pipe(
				Effect.provide(
					makePersistenceEffectLayer(join(dir, "events.db"), "test-project"),
				),
			),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

const at = (createdAt: number, metadata = {}) => ({
	createdAt,
	metadata,
	provider: "claude",
});

const created = (sessionId: string, parentId?: string) =>
	canonicalEvent(
		"session.created",
		sessionId,
		{
			sessionId,
			title: sessionId,
			provider: "claude",
			...(parentId ? { parentId } : {}),
		},
		at(1000),
	);

/** One input admitted, sent, requested (launched in `folder`) and started as `runId`. */
const start = (
	sessionId: string,
	runId: string,
	t: number,
	folder?: string,
) => [
	canonicalEvent(
		"input.admitted",
		sessionId,
		{
			sessionId,
			inputId: `u-${runId}`,
			delivery: "queue",
			request: { text: "hi", images: [] },
		},
		at(t),
	),
	canonicalEvent(
		"input.sent",
		sessionId,
		{ sessionId, inputId: `u-${runId}` },
		at(t + 1),
	),
	canonicalEvent(
		"run.requested",
		sessionId,
		{ runId, inputId: `u-${runId}`, ...(folder && { folder }) },
		at(t + 2, { runId }),
	),
	canonicalEvent(
		"run.started",
		sessionId,
		{ inputId: `u-${runId}`, requestedRunId: runId },
		at(t + 3, { runId }),
	),
];

const end = (sessionId: string, runId: string, t: number) =>
	canonicalEvent(
		"turn.completed",
		sessionId,
		{ messageId: `m-${runId}` },
		at(t, { runId }),
	);

const toolStarted = (
	sessionId: string,
	partId: string,
	t: number,
	messageId = `m-${sessionId}`,
) =>
	canonicalEvent(
		"tool.started",
		sessionId,
		{
			messageId,
			partId,
			toolName: "Bash",
			callId: partId,
			input: { tool: "Bash", command: "ls" },
		},
		at(t),
	);

const toolRunning = (
	sessionId: string,
	partId: string,
	metadata: Record<string, unknown>,
	t: number,
) =>
	canonicalEvent(
		"tool.running",
		sessionId,
		{ messageId: `m-${sessionId}`, partId, metadata },
		at(t),
	);

const toolCompleted = (
	sessionId: string,
	partId: string,
	result: string | null,
	t: number,
) =>
	canonicalEvent(
		"tool.completed",
		sessionId,
		{ messageId: `m-${sessionId}`, partId, result },
		at(t),
	);

const project = (events: readonly CanonicalEvent[]) =>
	Effect.gen(function* () {
		const store = yield* EventStoreEffectTag;
		const runner = yield* ProjectionRunnerEffectTag;
		yield* runner.recover();
		for (const event of events)
			yield* runner.projectEvent(yield* store.append(event));
	});

const rows = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return yield* sql<{
		id: string;
		status: string | null;
		run_id: string | null;
		folder: string | null;
		started_at: number | null;
		ended_at: number | null;
		ended_by: string | null;
		parent_tool_id: string | null;
		version: number;
	}>`SELECT id, status, run_id, folder, started_at, ended_at, ended_by, parent_tool_id, version
		FROM message_parts WHERE type = 'tool' ORDER BY id`;
});
const row = (id: string) =>
	rows.pipe(Effect.map((all) => all.find((r) => r.id === id)));

describe("Tool rows on the Run Ledger", () => {
	it.effect(
		"stamps the ledger's Run, its launch folder and the real start; unknown reads null (1, 8, 9)",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* project([
						created("s1"),
						...start("s1", "r1", 1001, "/work/a"),
					]);
					// 1: before any Run, and between Runs, the row's run is unknown.
					yield* project([created("s0"), toolStarted("s0", "orphan", 1009)]);
					yield* project([toolStarted("s1", "t1", 1010)]);
					expect(yield* row("t1")).toMatchObject({
						run_id: "r1",
						folder: "/work/a",
						started_at: 1010,
						ended_at: null,
						parent_tool_id: null,
					});
					expect(yield* row("orphan")).toMatchObject({
						run_id: null,
						folder: null,
					});
					yield* project([end("s1", "r1", 1020)]);
					// 9: a row while no Run is active has no run, but the session's launch folder.
					yield* project([toolStarted("s1", "between", 1021)]);
					expect(yield* row("between")).toMatchObject({
						run_id: null,
						folder: "/work/a",
					});
					// 8: a later Run never re-stamps a row a redelivered tool.started names again.
					yield* project([...start("s1", "r2", 1030, "/work/b")]);
					yield* project([toolStarted("s1", "t1", 1040)]);
					expect(yield* row("t1")).toMatchObject({
						run_id: "r1",
						folder: "/work/a",
						started_at: 1010,
					});
				}),
			),
	);

	it.effect(
		"ends a Run's open rows as ended by the run; a background Bash outlives two Runs (3, 5, 6, 13)",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* project([
						created("s1"),
						canonicalEvent(
							"evidence.process_started",
							"s1",
							{ runnerId: "rn", label: "rn:1", reattached: false },
							at(1000),
						),
						...start("s1", "r1", 1001, "/work/a"),
					]);
					yield* project([
						toolStarted("s1", "fg", 1010),
						toolStarted("s1", "bg", 1011),
						toolRunning("s1", "bg", { providerTaskId: "task-1" }, 1012),
						canonicalEvent(
							"evidence.tasks_snapshot",
							"s1",
							{
								label: "rn:1",
								tasks: [
									{
										key: { taskId: "task-1", runId: "r1" },
										taskType: "local_bash",
										description: "sleep 60",
										ambient: false,
									},
								],
							},
							at(1013),
						),
						toolStarted("s1", "done", 1014),
						toolCompleted("s1", "done", "ok", 1015),
					]);
					const before = (yield* row("fg"))?.version ?? 0;
					yield* project([end("s1", "r1", 1020)]);
					// 6, 13: ended by the run with no outcome of its own, not failed,
					// and the read model advanced.
					const fg = yield* row("fg");
					expect(fg).toMatchObject({
						status: null,
						ended_at: 1020,
						ended_by: "run",
					});
					expect(fg?.version).toBeGreaterThan(before);
					// 6: the browser reads it as ended by the run, on every transcript read.
					const read = yield* ReadQueryEffectTag;
					for (const messages of [
						(yield* read.readSessionTranscriptPage("s1", {
							limit: 50,
							previewTools: true,
						})).messages,
						(yield* read.readSessionTranscript("s1")).messages,
					]) {
						const parts = messageRowsToHistory(messages, {
							pageSize: 50,
						}).messages.flatMap((message) => message.parts ?? []);
						const end = (id: string) => {
							const state = parts.find((part) => part.id === id)?.state;
							return [state?.status, state?.endedBy];
						};
						expect([end("fg"), end("bg"), end("done")]).toEqual([
							[undefined, "run"],
							["running", undefined],
							["completed", undefined],
						]);
					}
					// 3: the background row stays open past its Run's end.
					expect(yield* row("bg")).toMatchObject({
						status: null,
						ended_at: null,
						ended_by: null,
					});
					// A row closed by its own completion keeps its real end.
					expect(yield* row("done")).toMatchObject({
						status: "completed",
						ended_at: 1015,
						ended_by: null,
					});
					// 3: a second Run starts and ends; the background row is still open.
					yield* project([...start("s1", "r2", 1030, "/work/a")]);
					yield* project([
						toolStarted("s1", "fg2", 1035),
						end("s1", "r2", 1040),
					]);
					expect(yield* row("fg2")).toMatchObject({
						run_id: "r2",
						ended_by: "run",
					});
					expect(yield* row("bg")).toMatchObject({
						run_id: "r1",
						status: null,
						ended_by: null,
					});
					// 5: its own completion closes it, after both Runs ended, at its real end.
					yield* project([toolCompleted("s1", "bg", "exit 0", 1050)]);
					expect(yield* row("bg")).toMatchObject({
						status: "completed",
						ended_at: 1050,
						ended_by: null,
					});
					// 5: a late resultless completion leaves an ended-by-the-run row as it was.
					yield* project([toolCompleted("s1", "fg2", null, 1060)]);
					expect(yield* row("fg2")).toMatchObject({
						ended_at: 1040,
						ended_by: "run",
					});
				}),
			),
	);

	it.effect(
		"a launch receipt leaves its row open, its outcome ends it, a resume reopens it (14)",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* project([
						created("s1"),
						toolStarted("s1", "bg", 1010),
						toolRunning("s1", "bg", { backgrounded: true }, 1011),
						toolCompleted("s1", "bg", "launched", 1012),
					]);
					expect(yield* row("bg")).toMatchObject({
						status: null,
						ended_at: null,
					});
					yield* project([
						toolRunning("s1", "bg", { outcome: "completed" }, 1020),
					]);
					expect(yield* row("bg")).toMatchObject({
						status: "completed",
						ended_at: 1020,
						ended_by: null,
					});
					// A provider that reuses subagent cards resumes the task on the same row.
					yield* project([
						canonicalEvent(
							"tool.running",
							"s1",
							{
								messageId: "m-s1",
								partId: "bg",
								metadata: { subagentResumed: true },
							},
							{ createdAt: 1030, metadata: {}, provider: "codex" },
						),
					]);
					expect(yield* row("bg")).toMatchObject({
						status: null,
						ended_at: null,
						ended_by: null,
					});
				}),
			),
	);

	// Stored below version 3, before every adapter closed its outcome (819ve.29).
	it.effect(
		"below version 3, isError fails a tool and a receipt that says succeeded stays open (14)",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* project([
						created("s1"),
						toolStarted("s1", "failed", 1010),
						canonicalEvent(
							"tool.completed",
							"s1",
							{
								messageId: "m-s1",
								partId: "failed",
								result: "boom",
								metadata: { isError: true },
							},
							at(1011),
						),
						toolStarted("s1", "receipt", 1012),
						toolRunning("s1", "receipt", { backgrounded: true }, 1013),
						canonicalEvent(
							"tool.completed",
							"s1",
							{
								messageId: "m-s1",
								partId: "receipt",
								result: "launched",
								outcome: "succeeded",
							},
							at(1014),
						),
					]);
					expect(yield* row("failed")).toMatchObject({
						status: "error",
						ended_at: 1011,
					});
					expect(yield* row("receipt")).toMatchObject({
						status: null,
						ended_at: null,
					});
				}),
			),
	);

	it.effect(
		"links a subagent tool nested two deep to its own parent Task, under the parent's Run (4, 10)",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* project([
						created("s1"),
						created("c1", "s1"),
						created("c2", "c1"),
						...start("s1", "r1", 1001, "/work/a"),
					]);
					yield* project([
						toolStarted("s1", "task1", 1010),
						toolRunning("s1", "task1", { childSessionId: "c1" }, 1011),
						toolStarted("c1", "task2", 1012),
						toolRunning("c1", "task2", { childSessionId: "c2" }, 1013),
						toolStarted("c2", "leaf", 1014),
					]);
					expect(yield* row("task2")).toMatchObject({
						parent_tool_id: "task1",
						run_id: "r1",
						folder: "/work/a",
					});
					expect(yield* row("leaf")).toMatchObject({
						parent_tool_id: "task2",
						run_id: "r1",
						folder: "/work/a",
					});
					// 10: the subagents' own terminal events leave the parent Run as it was.
					const parentRun = (yield* loadLedgerView("s1"))?.active;
					expect(parentRun?.runId).toBe("r1");
					yield* project([
						canonicalEvent(
							"turn.completed",
							"c2",
							{ messageId: "m-c2" },
							at(1015),
						),
						canonicalEvent(
							"turn.completed",
							"c1",
							{ messageId: "m-c1" },
							at(1016),
						),
					]);
					expect((yield* loadLedgerView("s1"))?.active).toEqual(parentRun);
					expect(yield* row("task1")).toMatchObject({ ended_by: null });
				}),
			),
	);

	it.effect(
		"credits a subagent's newest step and progress to every open ancestor Task, not its pings (18)",
		() =>
			withStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const family = (id: string) =>
						sql<{
							family_step_id: string | null;
							family_progress_at: number | null;
							version: number;
						}>`SELECT family_step_id, family_progress_at, version
							FROM message_parts WHERE id = ${id}`.pipe(
							Effect.map(([found]) => found),
						);
					const messageVersion = sql<{ version: number }>`
						SELECT version FROM messages WHERE id = 'm-s1'`.pipe(
						Effect.map(([found]) => found?.version),
					);
					// Claude parents a nested subagent to the root, not to c1 that launched it.
					yield* project([
						created("s1"),
						created("c1", "s1"),
						created("c2", "s1"),
						...start("s1", "r1", 1001, "/work/a"),
						toolStarted("s1", "task1", 1010),
						toolRunning("s1", "task1", { childSessionId: "c1" }, 1011),
						toolStarted("c1", "task2", 1012),
						toolRunning("c1", "task2", { childSessionId: "c2" }, 1013),
					]);
					// A step in c1 is task1's; task2's own ping is not progress.
					expect(yield* family("task1")).toMatchObject({
						family_step_id: "task2",
						family_progress_at: 1012,
					});
					const before = yield* messageVersion;
					yield* project([toolStarted("c2", "leaf", 1014)]);
					for (const task of ["task1", "task2"])
						expect(yield* family(task)).toMatchObject({
							family_step_id: "leaf",
							family_progress_at: 1014,
						});
					expect(yield* messageVersion).toBeGreaterThan(before ?? 0);
					yield* project([
						toolRunning("c1", "task2", { childSessionId: "c2" }, 1020),
						toolRunning("s1", "task1", { childSessionId: "c1" }, 1021),
					]);
					expect(yield* family("task1")).toMatchObject({
						family_step_id: "leaf",
						family_progress_at: 1014,
					});
					yield* project([toolRunning("c2", "leaf", {}, 1025)]);
					expect(yield* family("task1")).toMatchObject({
						family_step_id: "leaf",
						family_progress_at: 1025,
					});
					// An ended Task keeps what it had; the open one above it moves on.
					yield* project([
						toolCompleted("c1", "task2", "done", 1030),
						toolStarted("c2", "late", 1031),
					]);
					expect(yield* family("task2")).toMatchObject({
						family_step_id: "leaf",
						family_progress_at: 1025,
					});
					expect(yield* family("task1")).toMatchObject({
						family_step_id: "late",
						family_progress_at: 1031,
					});
					const read = yield* ReadQueryEffectTag;
					for (const messages of [
						(yield* read.readSessionTranscriptPage("s1", {
							limit: 50,
							previewTools: true,
						})).messages,
						(yield* read.readSessionTranscript("s1")).messages,
					]) {
						const task1 = messageRowsToHistory(messages, {
							pageSize: 50,
						})
							.messages.flatMap((message) => message.parts ?? [])
							.find((part) => part.id === "task1");
						expect(task1?.time).toEqual({ start: 1010, progress: 1031 });
						expect(task1?.latestStep).toEqual({
							tool: "Bash",
							input: { _tag: "whole", value: { tool: "Bash", command: "ls" } },
							start: 1031,
						});
					}
				}),
			),
	);

	it.effect(
		"credits a subagent's text and thinking to its open ancestor Tasks at most every 30s, not as a step (20)",
		() =>
			withStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const task1 = sql<{
						family_step_id: string | null;
						family_progress_at: number | null;
					}>`SELECT family_step_id, family_progress_at FROM message_parts WHERE id = 'task1'`.pipe(
						Effect.map(([found]) => found),
					);
					const messageVersion = sql<{ version: number }>`
						SELECT version FROM messages WHERE id = 'm-s1'`.pipe(
						Effect.map(([found]) => found?.version),
					);
					const output = (type: "text.delta" | "thinking.delta", t: number) =>
						canonicalEvent(
							type,
							"c1",
							{ messageId: "m-c1-out", partId: `${type}-c1`, text: "more " },
							at(t),
						);
					yield* project([
						created("s1"),
						created("c1", "s1"),
						...start("s1", "r1", 1001, "/work/a"),
						toolStarted("s1", "task1", 1010),
						toolRunning("s1", "task1", { childSessionId: "c1" }, 1011),
						toolStarted("c1", "grep", 1012),
						toolCompleted("c1", "grep", "found", 1013),
					]);
					const before = yield* messageVersion;
					// Within 30s of the family's last progress a delta writes nothing.
					yield* project([output("text.delta", 20_000)]);
					expect(yield* task1).toEqual({
						family_step_id: "grep",
						family_progress_at: 1013,
					});
					expect(yield* messageVersion).toBe(before);
					yield* project([
						output("text.delta", 40_000),
						output("text.delta", 50_000),
					]);
					expect(yield* task1).toEqual({
						family_step_id: "grep",
						family_progress_at: 40_000,
					});
					expect(yield* messageVersion).toBeGreaterThan(before ?? 0);
					yield* project([
						canonicalEvent(
							"thinking.start",
							"c1",
							{ messageId: "m-c1-think", partId: "think-c1" },
							at(70_000),
						),
						output("thinking.delta", 80_000),
						output("thinking.delta", 101_000),
					]);
					expect(yield* task1).toEqual({
						family_step_id: "grep",
						family_progress_at: 101_000,
					});
				}),
			),
	);

	it.effect(
		"adopts a subagent's rows stamped before its Task named it, keeping an ancestor's newer step (22)",
		() =>
			withStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const family = (id: string) =>
						sql<{
							family_step_id: string | null;
							family_progress_at: number | null;
						}>`SELECT family_step_id, family_progress_at
							FROM message_parts WHERE id = ${id}`.pipe(
							Effect.map(([found]) => found),
						);
					yield* project([
						created("s1"),
						created("c1", "s1"),
						created("c2", "s1"),
						...start("s1", "r1", 1001, "/work/a"),
						toolStarted("s1", "task1", 1010),
						toolRunning("s1", "task1", { childSessionId: "c1" }, 1011),
						// task2 names c2 only after c2's first step, and after c1's next one.
						toolStarted("c1", "task2", 1012),
						toolStarted("c2", "old", 1013),
						toolStarted("c1", "newer", 1014),
					]);
					expect(yield* row("old")).toMatchObject({ parent_tool_id: null });
					yield* project([
						toolRunning("c1", "task2", { childSessionId: "c2" }, 1015),
					]);
					expect(yield* row("old")).toMatchObject({ parent_tool_id: "task2" });
					expect(yield* family("task2")).toEqual({
						family_step_id: "old",
						family_progress_at: 1013,
					});
					expect(yield* family("task1")).toEqual({
						family_step_id: "newer",
						family_progress_at: 1014,
					});
					// The adopted row's progress now reaches every Task above it.
					yield* project([toolRunning("c2", "old", {}, 1020)]);
					for (const task of ["task1", "task2"])
						expect((yield* family(task))?.family_progress_at).toBe(1020);
				}),
			),
	);

	it.effect(
		"credits an OpenCode subagent's step to the Task naming it under sessionId (19)",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* project([
						created("s1"),
						created("c1", "s1"),
						...start("s1", "r1", 1001, "/work/a"),
						toolStarted("s1", "task1", 1010),
						toolRunning("s1", "task1", { sessionId: "c1" }, 1011),
						toolStarted("c1", "leaf", 1012),
					]);
					expect(yield* row("leaf")).toMatchObject({
						parent_tool_id: "task1",
						run_id: "r1",
					});
					const sql = yield* SqlClient.SqlClient;
					const [task1] = yield* sql<{
						family_step_id: string | null;
						family_progress_at: number | null;
					}>`SELECT family_step_id, family_progress_at FROM message_parts WHERE id = 'task1'`;
					expect(task1).toEqual({
						family_step_id: "leaf",
						family_progress_at: 1012,
					});
				}),
			),
	);

	it.effect(
		"a task off its list for a minute ends its row in the same transaction; a late outcome fills only the status; replay agrees (15)",
		() =>
			Effect.gen(function* () {
				const snapshot = (tasks: readonly string[], t: number) =>
					canonicalEvent(
						"evidence.tasks_snapshot",
						"s1",
						{
							label: "rn:1",
							tasks: tasks.map((taskId) => ({
								key: { taskId, runId: `${taskId}-run` },
								taskType: "local_bash",
								description: "sleep 60",
								ambient: false,
							})),
						},
						at(t),
					);
				const before = [
					created("s1"),
					canonicalEvent(
						"evidence.process_started",
						"s1",
						{ runnerId: "rn", label: "rn:1", reattached: false },
						at(1000),
					),
					...start("s1", "r1", 1001),
					toolStarted("s1", "bg", 1010),
					toolRunning("s1", "bg", { providerTaskId: "task-1" }, 1011),
					snapshot(["task-1"], 1012),
					end("s1", "r1", 1020),
					snapshot([], 1030),
				];
				const drop = canonicalEvent(
					"evidence.alarm_fired",
					"s1",
					{ alarmAt: 61_030 },
					at(61_030),
				);
				// A silent command's real outcome has no result, unlike the turn-end settle a run-ended row refuses.
				const late = toolCompleted("s1", "bg", "", 61_040);
				const live = yield* withStore(
					Effect.gen(function* () {
						yield* project(before);
						expect(yield* row("bg")).toMatchObject({ ended_at: null });
						const store = yield* EventStoreEffectTag;
						const { version } =
							yield* (yield* ProjectionRunnerEffectTag).projectEvent(
								yield* store.append(drop),
							);
						expect(yield* row("bg")).toMatchObject({
							status: null,
							ended_at: 61_030,
							ended_by: "delisted",
							version,
						});
						yield* project([late]);
						expect(yield* row("bg")).toMatchObject({
							status: "completed",
							ended_at: 61_030,
							ended_by: "delisted",
						});
						return yield* rows;
					}),
				);
				const replayed = yield* withStore(
					Effect.gen(function* () {
						const store = yield* EventStoreEffectTag;
						for (const event of [...before, drop, late])
							yield* store.append(event);
						yield* (yield* ProjectionRunnerEffectTag).recover();
						return yield* rows;
					}),
				);
				expect(replayed.map(({ version: _, ...rest }) => rest)).toEqual(
					live.map(({ version: _, ...rest }) => rest),
				);
			}),
	);

	it.effect(
		"keeps old rows unknown after the migration, reruns it safely and replays the same stamps (2)",
		() =>
			Effect.gen(function* () {
				const events = [
					created("s1"),
					...start("s1", "r1", 1001, "/work/a"),
					toolStarted("s1", "t1", 1010),
					toolStarted("s1", "t2", 1011),
					end("s1", "r1", 1020),
				];
				const live = yield* withStore(
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						yield* project(events.slice(0, 4));
						yield* project(events.slice(4));
						// An old store: its rows predate the columns.
						yield* sql`UPDATE message_parts SET run_id = NULL, folder = NULL,
							started_at = NULL, ended_at = NULL, ended_by = NULL WHERE id = 't1'`;
						yield* effectMigrationEntries["0092_tool_row_run"];
						yield* (yield* ProjectionRunnerEffectTag).recover();
						expect(yield* row("t1")).toMatchObject({
							run_id: null,
							folder: null,
						});
						return (yield* rows).filter((r) => r.id !== "t1");
					}),
				);
				const replayed = yield* withStore(
					Effect.gen(function* () {
						const store = yield* EventStoreEffectTag;
						for (const event of events) yield* store.append(event);
						yield* (yield* ProjectionRunnerEffectTag).recover();
						return (yield* rows).filter((r) => r.id !== "t1");
					}),
				);
				expect(replayed.map(({ version: _, ...rest }) => rest)).toEqual(
					live.map(({ version: _, ...rest }) => rest),
				);
				expect(live[0]).toMatchObject({
					id: "t2",
					run_id: "r1",
					folder: "/work/a",
					ended_by: "run",
				});
			}),
	);

	for (const provider of ["claude", "codex", "cursor", "opencode"])
		it.effect(
			`a lost runner ends every open row of its label's Runs as lost, on ${provider} (16)`,
			() =>
				withStore(
					Effect.gen(function* () {
						const evidence = (
							type: "evidence.process_started" | "evidence.process_lost",
							data: Record<string, unknown>,
							t: number,
						) =>
							canonicalEvent(type, "s1", data as never, {
								...at(t),
								provider,
							});
						// A held start is transmitted at main's run.dispatched; OpenCode's start is its own.
						const run = (runId: string, t: number) => [
							...start("s1", runId, t),
							...(provider === "opencode"
								? []
								: [
										canonicalEvent(
											"run.dispatched",
											"s1",
											{
												runId,
												runnerId: "rn",
												commandId: `u-${runId}`,
												transmission: 1,
											},
											{ ...at(t + 4, { runId }), provider },
										),
									]),
						];
						yield* project([
							canonicalEvent(
								"session.created",
								"s1",
								{ sessionId: "s1", title: "s1", provider },
								{ ...at(1000), provider },
							),
							evidence(
								"evidence.process_started",
								{ runnerId: "rn", label: "rn:1", reattached: false },
								1000,
							),
							...run("r1", 1001),
							toolStarted("s1", "bg", 1010),
							toolRunning("s1", "bg", { backgrounded: true }, 1011),
							toolStarted("s1", "fg", 1012),
							toolStarted("s1", "done", 1013),
							toolCompleted("s1", "done", "ok", 1014),
							end("s1", "r1", 1020),
							...run("r2", 1030),
							toolStarted("s1", "fg2", 1035),
							// A subagent's rows take their Task row's Run.
							canonicalEvent(
								"session.created",
								"c1",
								{ sessionId: "c1", title: "c1", provider, parentId: "s1" },
								{ ...at(1036), provider },
							),
							toolStarted("s1", "task", 1036),
							toolRunning("s1", "task", { childSessionId: "c1" }, 1037),
							toolStarted("c1", "sub", 1038),
						]);
						// The first Run ended its foreground row; its background row outlived it.
						expect(yield* row("fg")).toMatchObject({ ended_by: "run" });
						expect(yield* row("bg")).toMatchObject({ ended_at: null });
						yield* project([
							evidence(
								"evidence.process_lost",
								{ runnerId: "rn", retiredAt: 1040 },
								1040,
							),
							toolStarted("c1", "late", 1045),
						]);
						const lost = { status: null, ended_at: 1040, ended_by: "lost" };
						expect(yield* row("bg")).toMatchObject({ run_id: "r1", ...lost });
						// Lost comes before the Run's own end, so the open Run's row reads lost too.
						expect(yield* row("fg2")).toMatchObject({ run_id: "r2", ...lost });
						expect(yield* row("fg")).toMatchObject({
							ended_at: 1020,
							ended_by: "run",
						});
						expect(yield* row("done")).toMatchObject({
							status: "completed",
							ended_at: 1014,
							ended_by: null,
						});
						expect(yield* row("task")).toMatchObject({ run_id: "r2", ...lost });
						expect(yield* row("sub")).toMatchObject({
							parent_tool_id: "task",
							...lost,
						});
						// A row that started after the loss is not the lost scope's.
						expect(yield* row("late")).toMatchObject({
							run_id: "r2",
							ended_at: null,
						});
						// The backfill reads the same ends from the stored log, idempotently.
						const sql = yield* SqlClient.SqlClient;
						const live = yield* rows;
						yield* sql`UPDATE message_parts SET ended_at = NULL, ended_by = NULL WHERE ended_by = 'lost'`;
						yield* effectMigrationEntries["0107_tool_row_lost_backfill"];
						yield* effectMigrationEntries["0107_tool_row_lost_backfill"];
						const strip = (all: typeof live) =>
							all.map(({ version: _, ...rest }) => rest);
						expect(strip(yield* rows)).toEqual(strip(live));
					}),
				),
		);

	it.effect(
		"thinking ends with its Run or its runner scope, a wake reply's after its Run ended included (17)",
		() =>
			withStore(
				Effect.gen(function* () {
					const thinking = (sessionId: string, partId: string, t: number) =>
						canonicalEvent(
							"thinking.start",
							sessionId,
							{ messageId: `m-${partId}`, partId },
							at(t),
						);
					const process = (
						type: "evidence.process_started" | "evidence.process_lost",
						runnerId: string,
						t: number,
					) =>
						canonicalEvent(
							type,
							"s1",
							type === "evidence.process_started"
								? { runnerId, label: `${runnerId}:1`, reattached: false }
								: { runnerId, retiredAt: t },
							at(t),
						);
					const sql = yield* SqlClient.SqlClient;
					const parts = sql<{
						id: string;
						status: string;
						run_id: string | null;
						updated_at: number;
						version: number;
					}>`SELECT id, status, run_id, updated_at, version FROM message_parts
						WHERE type = 'thinking' ORDER BY id`;
					const status = Effect.map(parts, (all) =>
						Object.fromEntries(all.map((part) => [part.id, part.status])),
					);
					yield* project([
						created("s1"),
						process("evidence.process_started", "rn", 1000),
						...start("s1", "r1", 1001),
						// The Run's end closes thinking its turn projector cannot reach.
						thinking("s1", "fg", 1005),
						toolStarted("s1", "fg-tool", 1006, "m-fg"),
						end("s1", "r1", 1020),
					]);
					expect(yield* status).toEqual({ fg: "completed" });
					expect(yield* row("fg-tool")).toMatchObject({ ended_by: "run" });
					yield* project([
						// A wake reply streams after its provider Run ended, and never ends its thinking.
						canonicalEvent(
							"evidence.turn_started",
							"s1",
							{ label: "rn:1", wakeTask: { taskId: "w1" } },
							at(1024),
						),
						thinking("s1", "wake", 1025),
						toolStarted("s1", "wake-tool", 1026, "m-wake"),
						thinking("s1", "ended", 1027),
						canonicalEvent(
							"thinking.end",
							"s1",
							{ messageId: "m-ended", partId: "ended" },
							at(1028),
						),
						// A subagent's thinking takes its Task row's Run.
						created("c1", "s1"),
						toolStarted("s1", "task", 1029),
						toolRunning("s1", "task", { childSessionId: "c1" }, 1030),
						thinking("c1", "sub", 1031),
						// An input queued behind the wake reply ends neither its Run nor its runner.
						...start("s1", "r2", 1032).slice(0, 3),
					]);
					const wakeRun = (yield* row("wake-tool"))?.run_id;
					expect(wakeRun).toBeTruthy();
					expect(
						Object.fromEntries(
							(yield* parts).map((part) => [part.id, part.run_id]),
						),
					).toEqual({ ended: wakeRun, fg: "r1", sub: wakeRun, wake: wakeRun });
					expect(yield* status).toEqual({
						ended: "completed",
						fg: "completed",
						sub: "running",
						wake: "running",
					});
					const before = yield* parts;
					yield* project([
						process("evidence.process_lost", "rn", 1040),
						process("evidence.process_started", "rn2", 1050),
						thinking("s1", "late", 1055),
					]);
					const closed = {
						ended: "completed",
						fg: "completed",
						late: "running",
						sub: "completed",
						wake: "completed",
					};
					expect(yield* status).toEqual(closed);
					// The read model advances; the part's span still ends at its last activity.
					const after = yield* parts;
					for (const id of ["sub", "wake"]) {
						const was = before.find((part) => part.id === id);
						const now = after.find((part) => part.id === id);
						expect(now?.version).toBeGreaterThan(was?.version ?? 0);
						expect(now?.updated_at).toBe(was?.updated_at);
					}
					// A store from before the stamp: the backfill reads each end from the part's message
					// or its subagent's Task row, idempotently, and leaves a later runner's open.
					yield* sql`UPDATE message_parts SET status = 'running', run_id = NULL
						WHERE id IN ('fg', 'sub', 'wake', 'late')`;
					yield* effectMigrationEntries["0111_thinking_end_backfill"];
					yield* effectMigrationEntries["0111_thinking_end_backfill"];
					expect(yield* status).toEqual(closed);
				}),
			),
	);
	it.effect(
		"a row kept off the Head takes its loss and its outcome there, and an undo brings them back (21)",
		() =>
			Effect.gen(function* () {
				const process = (
					type: "evidence.process_started" | "evidence.process_lost",
					t: number,
				) =>
					canonicalEvent(
						type,
						"s1",
						type === "evidence.process_started"
							? { runnerId: "rn", label: "rn:1", reattached: false }
							: { runnerId: "rn", retiredAt: t },
						at(t),
					);
				const moved = (moveId: string, to: string | null, t: number) =>
					canonicalEvent("head.moved", "s1", { moveId, to }, at(t));
				const events = [
					created("s1"),
					process("evidence.process_started", 1000),
					...start("s1", "r1", 1001),
					canonicalEvent(
						"run.dispatched",
						"s1",
						{ runId: "r1", runnerId: "rn", commandId: "u-r1", transmission: 1 },
						at(1005, { runId: "r1" }),
					),
					toolStarted("s1", "bg", 1010),
					toolRunning("s1", "bg", { backgrounded: true }, 1011),
					toolStarted("s1", "done", 1012),
					toolRunning("s1", "done", { backgrounded: true }, 1013),
					toolStarted("s1", "fg", 1014),
					end("s1", "r1", 1020),
					// Rewind past the Run: its rows leave the Head while their tasks still run.
					moved("rewind", null, 1025),
					toolCompleted("s1", "done", "ok", 1030),
					process("evidence.process_lost", 1040),
					// The turn-end settle reaches a lost copy and leaves it alone.
					toolCompleted("s1", "bg", null, 1045),
					moved("undo", "r1", 1050),
				];
				const copies = Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					return yield* sql<{ row_key: string; row_json: string }>`
						SELECT row_key, row_json FROM history_off_head
						WHERE source_table = 'message_parts' ORDER BY row_key`;
				});
				const strip = <T extends { version: number }>(all: readonly T[]) =>
					all.map(({ version: _, ...rest }) => rest);
				const live = yield* withStore(
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						yield* project(events.slice(0, -1));
						expect(yield* rows).toEqual([]);
						// A store from before the fix: the copy stayed open. The backfill reads its loss
						// from the stored log, idempotently.
						const kept = yield* copies;
						yield* sql`UPDATE history_off_head SET row_json = json_set(row_json,
							'$.ended_at', NULL, '$.ended_by', NULL, '$.updated_at', 1011)
							WHERE row_key = 'bg'`;
						const backfill =
							effectMigrationEntries["0123_tool_row_lost_backfill_off_head"];
						yield* backfill;
						yield* backfill;
						expect(yield* copies).toEqual(kept);
						yield* project(events.slice(-1));
						return yield* rows;
					}),
				);
				expect(
					Object.fromEntries(
						live.map(({ id, status, ended_at, ended_by }) => [
							id,
							{ status, ended_at, ended_by },
						]),
					),
				).toEqual({
					bg: { status: null, ended_at: 1040, ended_by: "lost" },
					done: { status: "completed", ended_at: 1030, ended_by: null },
					fg: { status: null, ended_at: 1020, ended_by: "run" },
				});
				const replayed = yield* withStore(
					Effect.gen(function* () {
						const store = yield* EventStoreEffectTag;
						for (const event of events) yield* store.append(event);
						yield* (yield* ProjectionRunnerEffectTag).recover();
						return yield* rows;
					}),
				);
				expect(strip(replayed)).toEqual(strip(live));
			}),
	);
});
