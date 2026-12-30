// A subagent's child session Run settles from its Task Run (conduit-test-hyx7k.15), on real SQLite:
// the root session's ledger holds the Task Runs, the child's Run records the key of the one that
// launched it, and the write that ends the Task Run ends the child's Run. How it could fail:
// 1. a Task Run ends (completed, failed, stopped, or lost: off its list, process ended, Run ended)
//    and the child's Run stays open, or settles as another outcome;
// 2. a crash between the two leaves one ended and the other open;
// 3. the child's Run starts after its Task Run ended, and nothing ends it;
// 4. a late real outcome, replacing lost, reopens or rewrites the child's Run;
// 5. a resumed subagent's new Run joins the earlier one, or the earlier one's end ends it;
// 6. a grandchild's Run stays open when what launched its task ends;
// 7. a child Run whose Task Run the ledger has yet to hear of, or that names no Task Run, is ended;
// 8. a deleted child, or a redelivered event, fails the write or ends a Run twice;
// 9. the runner-loss settlement ends a Run that names a Task Run;
// 10. a message the child's feed delivers after the end is lost, or makes the child busy again;
// 11. the child's row and Why busy still read busy.
// 12. a resumed subagent's prompt, read before the start that names it, stays on the earlier Run.
// CI runs one fixed seed; CHILD_RUNS_SEED and CHILD_RUNS_RUNS widen it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Arbitrary, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import type { EventPayloadMap } from "../../../src/lib/contracts/stored-event.js";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import {
	makeSessionActivity,
	openRuns,
	SessionActivityTag,
} from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { makeSessionRows } from "../../../src/lib/domain/daemon/Services/session-rows.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { loadRoots } from "../../../src/lib/persistence/effect/root-tasks-store.js";
import { loadLedgerView } from "../../../src/lib/persistence/effect/run-ledger-store.js";
import {
	type CanonicalEvent,
	canonicalEvent,
	createEventId,
} from "../../../src/lib/persistence/events.js";
import { settleToolChildRuns } from "../../../src/lib/provider/session-run-settlement.js";
import { applyRootMessage } from "../../../src/lib/root-tasks.js";
import { deriveRootMessage } from "../../../src/lib/session/session-activity-view.js";
import { whyBusy } from "../../../src/lib/session/why-busy.js";
import { makeMockAccountDirectory } from "../../helpers/mock-factories.js";

const ROOT = "root";
const LABEL = "rn:1";
type TaskEvent = EventPayloadMap["evidence.task_event"]["event"];
type Key = { readonly taskId: string; readonly runId: string };

const at = (createdAt: number, metadata = {}) => ({
	createdAt,
	metadata,
	provider: "claude",
});
const child = (id: string): CanonicalEvent =>
	canonicalEvent(
		"session.created",
		id,
		{ sessionId: id, title: id, provider: "claude", parentId: ROOT },
		at(1000),
	);
/** The root with a Run handed to its runner, and its children, idle. */
const prefix = (children: readonly string[]): CanonicalEvent[] => [
	canonicalEvent(
		"session.created",
		ROOT,
		{ sessionId: ROOT, title: "Root", provider: "claude" },
		at(1000),
	),
	...children.map(child),
	canonicalEvent(
		"evidence.process_started",
		ROOT,
		{ runnerId: "rn", label: LABEL, reattached: false },
		at(1001),
	),
	canonicalEvent(
		"input.admitted",
		ROOT,
		{
			sessionId: ROOT,
			inputId: "u1",
			delivery: "queue",
			request: { text: "a", images: [] },
		},
		at(1002),
	),
	canonicalEvent(
		"input.sent",
		ROOT,
		{ sessionId: ROOT, inputId: "u1" },
		at(1003),
	),
	canonicalEvent(
		"run.requested",
		ROOT,
		{ runId: "main", inputId: "u1" },
		at(1004, { runId: "main" }),
	),
	canonicalEvent(
		"run.dispatched",
		ROOT,
		{ runId: "main", runnerId: "rn", commandId: "c1", transmission: 1 },
		at(1005),
	),
	canonicalEvent(
		"run.started",
		ROOT,
		{ inputId: "u1", requestedRunId: "main" },
		at(1006, { runId: "main" }),
	),
];
const task = (now: number, key: Key, event: TaskEvent) =>
	canonicalEvent(
		"evidence.task_event",
		ROOT,
		{ label: LABEL, key, event },
		at(now),
	);
const started = (options: Partial<Extract<TaskEvent, { tag: "started" }>>) => ({
	tag: "started" as const,
	taskType: "local_agent",
	description: "Review",
	backgrounded: true,
	ambient: false,
	...options,
});
/** What the runner sends when a child's prompt opens a Run: the prompt, then its start. */
const childStart = (
	now: number,
	sessionId: string,
	runId: string,
	taskRun?: Key,
): CanonicalEvent[] => [
	canonicalEvent(
		"message.created",
		sessionId,
		{ messageId: `prompt-${runId}`, role: "user", sessionId },
		at(now, { runId }),
	),
	canonicalEvent(
		"run.started",
		sessionId,
		{
			inputId: `prompt-${runId}`,
			requestedRunId: runId,
			...(taskRun ? { taskRun } : {}),
		},
		at(now, { runId }),
	),
];
const mainIdle = (now: number, interrupted: boolean) =>
	canonicalEvent(
		"evidence.main_thread_idle",
		ROOT,
		{ label: LABEL, interrupted },
		at(now),
	);
const processLost = (now: number) =>
	canonicalEvent(
		"evidence.process_lost",
		ROOT,
		{ runnerId: "rn", retiredAt: now },
		at(now),
	);

/** Every child Run's status and its turn's, by run id. */
const childRuns = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{ id: string; status: string; turn: string | null }>`
		SELECT run.id, run.status, turn.state AS turn FROM provider_runs run
		LEFT JOIN turns turn ON turn.run_id = run.id AND turn.session_id = run.session_id
		WHERE run.session_id != ${ROOT} ORDER BY run.requested_at, run.id`;
	return Object.fromEntries(
		rows.map(({ id, status, turn }) => [id, [status, turn]]),
	);
});
const terminals = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return yield* sql<{ type: string; run: string; error: string | null }>`
		SELECT type, json_extract(metadata, '$.runId') AS run,
			json_extract(data, '$.error') AS error
		FROM events WHERE session_id != ${ROOT}
			AND type IN ('turn.completed', 'turn.error', 'turn.interrupted')
		ORDER BY sequence`;
});
const taskRunsOf = Effect.map(
	loadLedgerView(ROOT),
	(view) => view?.taskRuns ?? [],
);
const inStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	effect.pipe(
		Effect.provide(
			Layer.mergeAll(
				makePersistenceEffectLayer(":memory:", "project"),
				Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
				Layer.effect(SessionActivityTag, makeSessionActivity),
			),
		),
	);

const t1 = { taskId: "t1", runId: "a" };
const t2 = { taskId: "t2", runId: "b" };

describe("a subagent's child Run settles from its Task Run (hyx7k.15)", () => {
	for (const [label, end, status, error] of [
		[
			"completed",
			() => [task(2002, t1, { tag: "ended", outcome: "completed" })],
			"completed",
		],
		[
			"failed, with the provider's error",
			() => [
				task(2002, t1, { tag: "ended", outcome: "failed", error: "it broke" }),
			],
			"error",
			"it broke",
		],
		[
			"failed, with no error given",
			() => [task(2002, t1, { tag: "ended", outcome: "failed" })],
			"error",
			"Claude subagent failed",
		],
		[
			"stopped",
			() => [task(2002, t1, { tag: "ended", outcome: "stopped" })],
			"interrupted",
		],
		["lost: process ended", () => [processLost(2002)], "interrupted"],
		[
			"lost: off its runner's list",
			() => [
				...[2002, 2003].map((now) =>
					canonicalEvent(
						"evidence.tasks_snapshot",
						ROOT,
						{ label: LABEL, receivedAt: now, tasks: [] },
						at(now),
					),
				),
				canonicalEvent(
					"evidence.alarm_fired",
					ROOT,
					{ alarmAt: 90_000 },
					at(90_000),
				),
			],
			"interrupted",
		],
	] as const)
		it.effect(`a Task Run ends ${label}`, () =>
			inStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					yield* commit([
						...prefix(["c1"]),
						task(2000, t1, started({})),
						...childStart(2001, "c1", "r1", t1),
					]);
					expect(yield* childRuns).toEqual({ r1: ["running", "running"] });
					for (const event of end()) yield* commit([event]);
					expect((yield* taskRunsOf)[0]?.state).toBe("ended");
					expect(yield* childRuns).toEqual({ r1: [status, status] });
					expect(yield* terminals).toEqual([
						{ type: `turn.${status}`, run: "r1", error: error ?? null },
					]);
				}),
			),
		);

	for (const interrupted of [false, true])
		it.effect(
			`foreground agents and what they launched end once the main thread is idle (interrupted: ${interrupted}), not with its Run; a background one runs on`,
			() =>
				inStore(
					Effect.gen(function* () {
						const commit = yield* makeCommitAndSignal;
						const nested = { taskId: "t3", runId: "c" };
						const under = { taskId: "t4", runId: "d" };
						yield* commit([
							...prefix(["c1", "c2", "c3", "c4"]),
							task(
								2000,
								t1,
								started({ backgrounded: false, awaitedBy: "main" }),
							),
							task(2001, t2, started({})),
							task(
								2002,
								nested,
								started({
									backgrounded: false,
									awaitedBy: "parent",
									parentTaskId: "t1",
								}),
							),
							task(
								2003,
								under,
								started({
									backgrounded: false,
									awaitedBy: "parent",
									parentTaskId: "t2",
								}),
							),
							...childStart(2004, "c1", "r1", t1),
							...childStart(2005, "c2", "r2", t2),
							...childStart(2006, "c3", "r3", nested),
							...childStart(2007, "c4", "r4", under),
						]);
						yield* commit([
							canonicalEvent(
								"turn.completed",
								ROOT,
								{ messageId: "m1" },
								at(2009, { runId: "main" }),
							),
						]);
						expect((yield* taskRunsOf).map(({ state }) => state)).toEqual(
							Array(4).fill("open"),
						);
						yield* commit([mainIdle(2010, interrupted)]);
						const outcome = interrupted ? "stopped" : "lost";
						expect(
							(yield* taskRunsOf).map(({ state, outcome, reason }) => ({
								state,
								outcome,
								reason,
							})),
						).toEqual([
							{ state: "ended", outcome, reason: "Run ended" },
							{ state: "open" },
							{ state: "ended", outcome, reason: "Run ended" },
							{ state: "open" },
						]);
						expect(yield* childRuns).toEqual({
							r1: ["interrupted", "interrupted"],
							r2: ["running", "running"],
							r3: ["interrupted", "interrupted"],
							r4: ["running", "running"],
						});
						// The background run's end takes the foreground one under it along.
						yield* commit([
							task(2011, t2, { tag: "ended", outcome: "completed" }),
						]);
						expect(yield* childRuns).toMatchObject({
							r2: ["completed", "completed"],
							r4: ["interrupted", "interrupted"],
						});
					}),
				),
		);

	it.effect(
		"a child Run that starts after its Task Run ended ends in the same write",
		() =>
			inStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					yield* commit([
						...prefix(["c1"]),
						task(2000, t1, started({})),
						task(2001, t1, {
							tag: "ended",
							outcome: "failed",
							error: "it broke",
						}),
					]);
					yield* commit(childStart(2002, "c1", "r1", t1));
					expect(yield* childRuns).toEqual({ r1: ["error", "error"] });
					expect([...(yield* openRuns)]).toEqual(["root"]);
				}),
			),
	);

	it.effect("a late real outcome corrects the Task Run alone", () =>
		inStore(
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				yield* commit([
					...prefix(["c1"]),
					task(2000, t1, started({})),
					...childStart(2001, "c1", "r1", t1),
				]);
				yield* commit([processLost(2002)]);
				yield* commit([task(2003, t1, { tag: "ended", outcome: "completed" })]);
				expect((yield* taskRunsOf)[0]?.outcome).toBe("completed");
				expect(yield* childRuns).toEqual({
					r1: ["interrupted", "interrupted"],
				});
				expect(yield* terminals).toHaveLength(1);
			}),
		),
	);

	it.effect(
		"a resumed subagent's next Run is its own, and the only one open",
		() =>
			inStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					const resumed = { taskId: "t1", runId: "a2" };
					yield* commit([
						...prefix(["c1"]),
						task(2000, t1, started({})),
						...childStart(2001, "c1", "r1", t1),
					]);
					// No end was heard for the first run: the second's start is what ends it.
					yield* commit([
						task(2002, resumed, started({})),
						...childStart(2003, "c1", "r2", resumed),
					]);
					expect(yield* childRuns).toEqual({
						r1: ["interrupted", "interrupted"],
						r2: ["running", "running"],
					});
					// The first run's late report ends nothing more.
					yield* commit([
						task(2004, t1, { tag: "ended", outcome: "completed" }),
					]);
					expect((yield* childRuns)["r2"]).toEqual(["running", "running"]);
					yield* commit([
						task(2005, resumed, { tag: "ended", outcome: "completed" }),
					]);
					expect(yield* childRuns).toEqual({
						r1: ["interrupted", "interrupted"],
						r2: ["completed", "completed"],
					});
				}),
			),
	);

	it.effect(
		"ends no child Run whose Task Run is unheard of, or that names none",
		() =>
			inStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					yield* commit([
						...prefix(["c1", "c2"]),
						...childStart(2000, "c1", "r1", t1),
						...childStart(2001, "c2", "r2"),
					]);
					yield* commit([task(2002, t2, started({}))]);
					yield* commit([task(2003, t2, { tag: "ended", outcome: "stopped" })]);
					expect(yield* childRuns).toEqual({
						r1: ["running", "running"],
						r2: ["running", "running"],
					});
				}),
			),
	);

	it.effect(
		"a prompt read before its start arrived moves to the Run that start opens",
		() =>
			inStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					const again = { ...t1, runId: "again" };
					const [prompt, start] = childStart(2003, "c1", "r2", again);
					yield* commit([
						...prefix(["c1"]),
						task(2000, t1, started({})),
						...childStart(2001, "c1", "r1", t1),
					]);
					yield* commit([
						task(2002, t1, { tag: "ended", outcome: "completed" }),
					]);
					if (!prompt || !start) return;
					yield* commit([{ ...prompt, metadata: { runId: "r1" } }]);
					yield* commit([task(2004, again, started({})), start]);
					expect(yield* childRuns).toEqual({
						r1: ["completed", "completed"],
						r2: ["running", "running"],
					});
					yield* commit([
						task(2005, again, { tag: "ended", outcome: "stopped" }),
					]);
					expect(yield* childRuns).toEqual({
						r1: ["completed", "completed"],
						r2: ["interrupted", "interrupted"],
					});
				}),
			),
	);

	it.effect("a deleted child and a redelivered event change nothing", () =>
		inStore(
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				const end = task(2004, t2, { tag: "ended", outcome: "completed" });
				yield* commit([
					...prefix(["c1", "c2"]),
					task(2000, t1, started({})),
					task(2001, t2, started({})),
					...childStart(2002, "c1", "r1", t1),
					...childStart(2003, "c2", "r2", t2),
				]);
				yield* commit([
					canonicalEvent(
						"session.deleted",
						"c1",
						{ sessionId: "c1" },
						at(2004),
					),
				]);
				yield* commit([task(2005, t1, { tag: "ended", outcome: "completed" })]);
				yield* commit([end]);
				const before = [yield* childRuns, yield* terminals];
				yield* commit([{ ...end, eventId: createEventId() }]);
				expect([yield* childRuns, yield* terminals]).toEqual(before);
				expect(yield* childRuns).toEqual({ r2: ["completed", "completed"] });
				expect(yield* terminals).toHaveLength(1);
			}),
		),
	);

	it.effect(
		"the runner-loss settlement leaves a Run that names a Task Run",
		() =>
			inStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const commit = yield* makeCommitAndSignal;
					yield* commit([
						...prefix(["c1", "c2"]),
						task(2000, t1, started({})),
						...childStart(2001, "c1", "r1", t1),
						...childStart(2002, "c2", "r2"),
					]);
					yield* sql`INSERT INTO messages (id, session_id, role, created_at, updated_at)
					VALUES ('launcher', ${ROOT}, 'assistant', 1, 1)`;
					for (const [index, id] of ["c1", "c2"].entries())
						yield* sql`INSERT INTO message_parts
						(id, message_id, type, metadata, sort_order, created_at, updated_at)
						VALUES (${`link-${id}`}, 'launcher', 'tool',
							${JSON.stringify({ childSessionId: id })}, ${index}, 1, 1)`;
					const settled: (string | undefined)[] = [];
					yield* settleToolChildRuns(sql, ROOT, "gone", (events) =>
						Effect.sync(() => {
							settled.push(...events.map(({ runId }) => runId));
						}),
					);
					expect(settled).toEqual(["r2"]);
				}),
			),
	);

	it.effect(
		"the child's row and Why busy go idle, and its late messages keep them so",
		() =>
			inStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const commit = yield* makeCommitAndSignal;
					const rows = yield* makeSessionRows({
						slug: "project",
						folders: ["/tmp"],
					});
					const shown = Effect.gen(function* () {
						const row = (yield* rows.list()).find(({ id }) => id === "c1");
						const [root] = (yield* loadRoots([ROOT])).roots;
						if (!row || !root) throw new Error("Expected the child's row");
						const held = applyRootMessage(undefined, deriveRootMessage(root));
						return {
							status: row.status,
							busy:
								whyBusy(row, held, { pending: [], messages: [] }) !== undefined,
						};
					});
					yield* commit([
						...prefix(["c1"]),
						task(2000, t1, started({})),
						...childStart(2001, "c1", "r1", t1),
					]);
					expect(yield* shown).toEqual({ status: "busy", busy: true });
					yield* commit([
						task(2002, t1, { tag: "ended", outcome: "completed" }),
					]);
					expect(yield* shown).toEqual({ status: "idle", busy: false });
					// The feed's final read arrives after the task's end.
					yield* commit([
						canonicalEvent(
							"message.created",
							"c1",
							{ messageId: "late", role: "assistant", sessionId: "c1" },
							at(2003, { runId: "r1" }),
						),
						canonicalEvent(
							"text.delta",
							"c1",
							{ messageId: "late", partId: "p", text: "Done." },
							at(2004, { runId: "r1" }),
						),
					]);
					expect(yield* shown).toEqual({ status: "idle", busy: false });
					expect(
						yield* sql`SELECT text FROM message_parts WHERE message_id = 'late'`,
					).toEqual([{ text: "Done." }]);
				}),
			),
	);
});

// ── Generated: after every write no child Run is open whose Task Run has ended ──────────

/** Two agents and one launched by the first; each keeps its child session across resumes. */
const AGENTS = ["t1", "t2", "t3"] as const;
const launchedBy = (agent: string, backgrounded: boolean) => {
	const nested = agent === "t3";
	return {
		...(nested ? { parentTaskId: "t1" } : {}),
		...(backgrounded
			? {}
			: { awaitedBy: nested ? ("parent" as const) : ("main" as const) }),
	};
};
const Step = Schema.Struct({
	do: Schema.Literals([
		"start",
		"childStart",
		"childStart",
		"end",
		"end",
		"background",
		"mainIdle",
		"processLost",
		"restart",
	]),
	agent: Schema.Literals(AGENTS),
	backgrounded: Schema.Boolean,
	outcome: Schema.Literals(["completed", "failed", "stopped"]),
	/** Whether the event names the agent's run before its latest, a late report. */
	earlier: Schema.Boolean,
	/** Abort the write at the child's settlement, or at the batch's last write. */
	crash: Schema.Literals(["none", "none", "child", "batch"]),
});
const Trace = Schema.Array(Step).check(
	Schema.isMinLength(6),
	Schema.isMaxLength(18),
);
const hits = new Map<string, number>();
const hit = (key: string) => hits.set(key, (hits.get(key) ?? 0) + 1);

const evaluate = (steps: typeof Trace.Type) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-children-"))),
		(dir) =>
			Effect.gen(function* () {
				const layer = makePersistenceEffectLayer(
					join(dir, "events.db"),
					"project",
				);
				// t1 and t3, foreground, are under way with their children; t2 is not heard of yet.
				const runs: Record<string, number> = { t1: 1, t2: 0, t3: 1 };
				/** Each child Run's Task Run, and the status its first end settled it to. */
				const linked = new Map<string, Key>([
					["first-t1", { taskId: "t1", runId: "t1-1" }],
					["first-t3", { taskId: "t3", runId: "t3-1" }],
				]);
				const settled = new Map<string, string>();
				const lost = new Set<string>();
				let childCount = 0;
				const eventsFor = (
					{
						do: action,
						agent,
						backgrounded,
						outcome,
						earlier,
					}: typeof Step.Type,
					now: number,
				): CanonicalEvent[] => {
					const latest = runs[agent] ?? 0;
					const key = {
						taskId: agent,
						runId: `${agent}-${earlier ? Math.max(latest - 1, 0) : latest}`,
					};
					switch (action) {
						case "start":
							runs[agent] = latest + 1;
							return [
								task(
									now,
									{ taskId: agent, runId: `${agent}-${latest + 1}` },
									started({
										backgrounded,
										...launchedBy(agent, backgrounded),
									}),
								),
							];
						case "childStart": {
							const runId = `child-${++childCount}`;
							linked.set(runId, key);
							return childStart(now, `c-${agent}`, runId, key);
						}
						case "end":
							return [task(now, key, { tag: "ended", outcome })];
						case "background":
							return [task(now, key, { tag: "updated", backgrounded: true })];
						case "mainIdle":
							return [mainIdle(now, outcome === "stopped")];
						case "processLost":
							return [processLost(now)];
						case "restart":
							return [];
					}
				};
				const check = Effect.gen(function* () {
					const tasks = yield* taskRunsOf;
					const children = yield* childRuns;
					for (const [runId, key] of linked) {
						const [status] = children[runId] ?? [];
						const run = tasks.find(
							(run) =>
								run.key.taskId === key.taskId && run.key.runId === key.runId,
						);
						if (run?.state !== "ended") {
							if (status !== "running")
								return `${runId} ended early: ${status}`;
							continue;
						}
						if (!settled.has(runId)) {
							settled.set(
								runId,
								run.outcome === "completed"
									? "completed"
									: run.outcome === "failed"
										? "error"
										: "interrupted",
							);
							hit(`settled:${run.outcome}`);
							if (run.outcome === "lost") hit(`lost:${run.reason}`);
							if (run.outcome === "lost") lost.add(runId);
						} else if (lost.has(runId) && run.outcome !== "lost")
							hit("corrected");
						if (status !== settled.get(runId))
							return `${runId} is ${status}, its Task Run first ended ${settled.get(runId)}`;
					}
					return undefined;
				});
				const parts: { step: typeof Step.Type; now: number }[][] = [[]];
				for (const [index, step] of steps.entries())
					if (step.do === "restart") parts.push([]);
					else parts.at(-1)?.push({ step, now: 2000 + 100 * index });
				for (const [index, part] of parts.entries()) {
					const found = yield* Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						const commit = yield* makeCommitAndSignal;
						if (index === 0)
							yield* commit([
								...prefix(AGENTS.map((agent) => `c-${agent}`)),
								...[...linked].flatMap(([runId, key]) => [
									task(
										1500,
										key,
										started({
											backgrounded: false,
											...launchedBy(key.taskId, false),
										}),
									),
									...childStart(1500, `c-${key.taskId}`, runId, key),
								]),
							]);
						else hit("restart");
						for (const { step, now } of part) {
							const events = eventsFor(step, now);
							hit(step.do);
							if (step.crash !== "none") {
								const prior = [yield* taskRunsOf, yield* childRuns];
								yield* step.crash === "child"
									? sql`CREATE TRIGGER crash BEFORE UPDATE OF status ON provider_runs
										WHEN NEW.session_id != 'root'
										BEGIN SELECT RAISE(ABORT, 'crash'); END`
									: sql`CREATE TRIGGER crash BEFORE INSERT ON projector_cursors
										WHEN NEW.projector_name LIKE '@batch:%'
										BEGIN SELECT RAISE(ABORT, 'crash'); END`;
								const crashed = yield* Effect.exit(commit(events));
								yield* sql`DROP TRIGGER crash`;
								if (crashed._tag === "Failure") {
									hit(`rollback:${step.crash}`);
									const after = [yield* taskRunsOf, yield* childRuns];
									if (JSON.stringify(after) !== JSON.stringify(prior))
										return `${step.do}'s rolled-back write left a trace`;
									yield* commit(events);
								}
							} else yield* commit(events);
							const broken = yield* check;
							if (broken) return `after ${step.do}: ${broken}`;
						}
						return undefined;
					}).pipe(Effect.provide(layer));
					if (found) return found;
				}
				return undefined;
			}),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	).pipe(
		Effect.flatMap((found) =>
			found === undefined ? Effect.succeed(true) : Effect.fail(found),
		),
	);

it.effect(
	"no write leaves a child Run open whose Task Run has ended, across crashes and restarts",
	() =>
		Arbitrary.checkEffect(Arbitrary.schema(Trace), evaluate, {
			seed: Number(process.env["CHILD_RUNS_SEED"] ?? 1_507_015),
			runs: Number(process.env["CHILD_RUNS_RUNS"] ?? 80),
			maxShrinks: 60,
		}).pipe(
			Effect.tap((result) =>
				Effect.sync(() => {
					expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
					expect(
						[
							"settled:completed",
							"settled:failed",
							"settled:stopped",
							"settled:lost",
							"lost:Run ended",
							"lost:process ended",
							"corrected",
							"rollback:child",
							"rollback:batch",
							"restart",
						].filter((key) => !hits.has(key)),
					).toEqual([]);
				}),
			),
		),
	300_000,
);
