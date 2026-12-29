// Why busy (82tn.56): the view and the busy indicator read the same. Each reason is driven on and
// off through the real Session Activity service and read model; at every step the view opens
// exactly when the row's indicator reads busy, with exactly the reasons Session Activity holds.
// How it could fail (lane-56 audit):
// 1. a reason Session Activity does not hold; 2. a reason it holds is missing;
// 3. open tool rows on a calm session open the view; 4, 5. an ended-by-run or finished tool lists;
// 7. the indicator reads busy (a member's Run) and the view has no reason;
// 8. the view opens beside a calm indicator (error tier, done-unread);
// 10. checking shows the last known tasks as live; 14. one call listed twice;
// 15. reasons move order.

import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import type { EventPayloadMap } from "../../../src/lib/contracts/stored-event.js";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import {
	makeSessionActivity,
	SessionActivityTag,
} from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { makeSessionRows } from "../../../src/lib/domain/daemon/Services/session-rows.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ledgerTasksWakes } from "../../../src/lib/persistence/effect/run-ledger-arm.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { whyBusy } from "../../../src/lib/session/why-busy.js";
import type {
	HistoryMessage,
	SessionAttention,
} from "../../../src/lib/shared-types.js";
import { publishLedgerTasks, publishRun } from "../../helpers/ledger-tasks.js";
import { makeMockAccountDirectory } from "../../helpers/mock-factories.js";

/** The indicator's busy tiers: the glyph that spins or asks (SessionStatusGlyph). */
const BUSY_TIERS: readonly SessionAttention[] = [
	"needs-approval",
	"needs-reply",
	"working",
	"monitoring",
];

const tool = (
	id: string,
	state: NonNullable<NonNullable<HistoryMessage["parts"]>[number]["state"]>,
	callID = id,
) => ({
	id,
	type: "tool" as const,
	callID,
	tool: "Bash",
	state,
	time: { start: 1_000 },
});

/** One open call (twice, as two parts), one ended by the run, one stopped, one finished, one failed. */
const transcript: HistoryMessage[] = [
	{
		id: "assistant",
		role: "assistant",
		parts: [
			tool("open", { status: "running" }),
			tool("open-again", { status: "running" }, "open"),
			tool("ended", { endedBy: "run" }),
			tool("stopped", { status: "stopped" }),
			tool("done", { status: "completed" }),
			tool("failed", { status: "error" }),
		],
	},
];

const storeWithActivity = () =>
	Layer.mergeAll(
		makePersistenceEffectLayer(":memory:", "project"),
		Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
		Layer.effect(SessionActivityTag, makeSessionActivity),
	);

describe("Why busy agrees with the busy indicator", () => {
	it.effect("for every Session Activity reason, on and off", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const commit = yield* makeCommitAndSignal;
			const { background } = yield* SessionActivityTag;
			const rows = yield* makeSessionRows({
				slug: "project",
				folders: ["/tmp"],
			});
			yield* commit([
				canonicalEvent("session.created", "root", {
					sessionId: "root",
					title: "Root",
					provider: "claude",
				}),
				canonicalEvent("session.created", "child", {
					sessionId: "child",
					title: "Subagent",
					provider: "claude",
					parentId: "root",
				}),
			]);
			const seen: unknown[] = [];
			/** Reads the root row; the view must open exactly when its indicator reads busy. */
			const expectView = (
				label: string,
				kinds: readonly string[] | null,
				options: { readonly messages?: HistoryMessage[] } = {},
			) =>
				Effect.gen(function* () {
					const row = (yield* rows.list()).find(({ id }) => id === "root");
					if (!row) throw new Error("Expected the root row");
					const view = whyBusy(row, {
						pending: [],
						messages: options.messages ?? [],
					});
					seen.push({ label, attention: row.attention, view });
					const busy = BUSY_TIERS.includes(row.attention ?? "idle");
					expect({ label, open: view !== undefined }).toEqual({
						label,
						open: busy,
					});
					expect(
						{ label, kinds: view?.reasons.map(({ kind }) => kind) ?? null },
						JSON.stringify(seen.at(-1)),
					).toEqual({ label, kinds });
					if (view) expect(view.reasons.length, label).toBeGreaterThan(0);
					return view;
				});
			const none = () => background.publish("root", { tag: "none" });

			yield* expectView("idle", null);
			yield* expectView("open tool rows on a calm session", null, {
				messages: transcript,
			});

			publishRun(background, "root");
			const run = yield* expectView("an input Run", ["run"], {
				messages: transcript,
			});
			expect(run?.tools).toEqual([
				{ callId: "open", tool: "Bash", since: 1_000 },
			]);
			expect(run?.reasons[0]).toEqual({
				kind: "run",
				origin: "input",
				queued: 0,
			});
			none();
			yield* expectView("the input Run over", null);

			publishLedgerTasks(background, {
				sessionId: "root",
				kind: "snapshot",
				tasks: [
					{
						id: "shell",
						type: "local_bash",
						description: "sleep 8",
						firstSeenAt: 2_000,
					},
				],
			});
			const work = yield* expectView("background work", ["background"]);
			expect(work?.reasons[0]).toMatchObject({
				activity: "work",
				tasks: [{ label: expect.stringContaining("sleep 8"), since: 2_000 }],
			});
			background.publish("root", { tag: "none" }, undefined, {
				active: {
					runId: "wake",
					inputs: [],
					origin: "wake",
					wakeTask: { taskId: "shell" },
					tag: "Running",
				},
				taskRuns: [
					{
						key: { taskId: "shell", runId: "shell-run" },
						taskType: "local_bash",
						kind: "shell",
						description: "sleep 8",
						state: "ended",
						outcome: "completed",
						checking: false,
						paused: false,
						pausedMs: 0,
						backgrounded: true,
						ambient: false,
						openedAt: 2_000,
					},
				],
			});
			const wake = yield* expectView("a wake Run", ["run"]);
			expect(wake?.reasons[0]).toEqual({
				kind: "run",
				origin: "wake",
				task: "sleep 8",
				queued: 0,
			});
			none();
			yield* expectView("the wake Run over", null);

			publishLedgerTasks(background, {
				sessionId: "root",
				kind: "snapshot",
				tasks: [
					{
						id: "watch",
						type: "monitor",
						description: "tail the log",
						firstSeenAt: 3_000,
					},
				],
			});
			const monitoring = yield* expectView("monitoring", ["background"]);
			expect(monitoring?.reasons[0]).toMatchObject({ activity: "monitoring" });
			background.publish(
				"root",
				{ tag: "unknown", label: "root-runner:2" },
				undefined,
				{
					taskRuns: [
						{
							key: { taskId: "watch", runId: "watch-run" },
							taskType: "monitor",
							kind: "monitor",
							description: "tail the log",
							state: "open",
							checking: true,
							paused: false,
							pausedMs: 0,
							backgrounded: true,
							ambient: false,
							openedAt: 3_000,
						},
					],
				},
			);
			const checking = yield* expectView("checking", ["checking"]);
			expect(checking?.reasons[0]).toMatchObject({
				stale: [{ label: expect.stringContaining("tail the log") }],
			});
			none();
			yield* expectView("checking over", null);

			const server = {
				key: { pid: 42, startedAt: 4_000, port: 5173 },
				command: "vite",
				cwd: "/tmp",
				source: "detected" as const,
				role: "serving" as const,
			};
			background.publish("root", { tag: "none" }, undefined, {
				servers: new Map([[5173, server]]),
			});
			const serving = yield* expectView("serving", ["background"]);
			expect(serving?.reasons[0]).toEqual({
				kind: "background",
				activity: "serving",
				tasks: [],
				servers: [{ label: "vite :5173", since: 4_000 }],
			});
			none();
			yield* expectView("serving over", null);

			yield* commit([
				canonicalEvent("permission.asked", "root", {
					id: "approval",
					sessionId: "root",
					toolName: "Bash",
					input: {},
				}),
			]);
			const approval = yield* expectView("an approval", ["needs-you"]);
			expect(approval?.reasons[0]).toEqual({
				kind: "needs-you",
				approvals: 1,
				questions: 0,
			});
			publishRun(background, "root");
			yield* expectView("an approval during a Run", ["needs-you", "run"]);
			none();
			yield* commit([
				canonicalEvent("permission.resolved", "root", {
					id: "approval",
					decision: "once",
				}),
			]);
			yield* expectView("the approval answered", null);

			yield* commit([
				canonicalEvent("question.asked", "child", {
					id: "question",
					sessionId: "child",
					questions: [],
				}),
			]);
			const reply = yield* expectView("a subagent's question", ["needs-you"]);
			expect(reply?.reasons[0]).toEqual({
				kind: "needs-you",
				approvals: 0,
				questions: 1,
			});
			yield* commit([
				canonicalEvent("question.resolved", "child", {
					id: "question",
					answers: {},
				}),
			]);
			yield* expectView("the question answered", null);

			publishRun(background, "child");
			yield* expectView("a subagent's Run", ["members"]);
			publishRun(background, "root");
			yield* expectView("a subagent's Run beside the root's", ["run"]);
			none();
			background.publish("child", { tag: "none" });
			yield* expectView("the subagent's Run over", null);

			// The indicator's calm tiers mask Session Activity; the view follows the indicator.
			publishRun(background, "root");
			yield* sql`UPDATE sessions SET last_turn_error_at = 1 WHERE id = 'root'`;
			yield* expectView("a Run beside an error", null);
			expect(seen.at(-1)).toMatchObject({ attention: "error" });
			none();
			publishLedgerTasks(background, {
				sessionId: "root",
				kind: "snapshot",
				tasks: [
					{
						id: "shell",
						type: "local_bash",
						description: "sleep 8",
						firstSeenAt: 2_000,
					},
				],
			});
			yield* expectView("background work beside an error", null);
			expect(seen.at(-1)).toMatchObject({ attention: "error" });
			yield* sql`UPDATE sessions SET last_turn_error_at = NULL, last_turn_end_version = 1, seen_version = 0 WHERE id = 'root'`;
			yield* expectView("background work, unread", ["background"]);
			none();
			yield* expectView("done, unread", null);
			expect(seen.at(-1)).toMatchObject({ attention: "done-unread" });
		}).pipe(Effect.provide(storeWithActivity())),
	);

	// ses_7b244 (hyx7k.4): a subagent that finished once and was resumed by SendMessage is a new Task
	// Run of the same task. The header counted the provider's list; the turn panel trusted the first
	// run's outcome. Both now read Task Runs, so the resumed run counts once, and so does every run
	// the list also names. How it could fail: the resumed run is hidden by its task's ended first run;
	// a run counts twice, once from Task Runs and once from the list; a paused run reads as work.
	it.effect("counts a resumed Task Run in the header and why-busy", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const commit = yield* makeCommitAndSignal;
			const { background } = yield* SessionActivityTag;
			const rows = yield* makeSessionRows({
				slug: "project",
				folders: ["/tmp"],
			});
			ledgerTasksWakes.set(
				sql,
				new Set([
					(sessionId, tasks, snapshot, ledger) =>
						void background.publish(sessionId, tasks, snapshot, ledger),
				]),
			);
			const claude = (createdAt: number) => ({
				createdAt,
				metadata: {},
				provider: "claude",
			});
			const task = (
				createdAt: number,
				taskId: string,
				runId: string,
				event: EventPayloadMap["evidence.task_event"]["event"],
			) =>
				canonicalEvent(
					"evidence.task_event",
					"root",
					{ label: "rn:1", key: { taskId, runId }, event },
					claude(createdAt),
				);
			const agent = (description: string, toolCallId: string) =>
				({
					tag: "started",
					taskType: "local_agent",
					subagentType: "general-purpose",
					description,
					backgrounded: true,
					ambient: false,
					toolCallId,
				}) as const;
			const agents = ["audit", "lexer", "parser", "docs"];
			yield* commit([
				canonicalEvent(
					"session.created",
					"root",
					{ sessionId: "root", title: "Root", provider: "claude" },
					claude(1_000),
				),
				canonicalEvent(
					"evidence.process_started",
					"root",
					{ runnerId: "rn", label: "rn:1", reattached: false },
					claude(1_001),
				),
				...agents.map((name, index) =>
					task(2_000 + index, name, "r01", agent(name, `toolu_${name}`)),
				),
				task(3_000, "docs", "r01", { tag: "ended", outcome: "completed" }),
				task(4_000, "docs", "r02", agent("docs", "toolu_SendMessage")),
				// The list names every run too; it must not count them again.
				canonicalEvent(
					"evidence.tasks_snapshot",
					"root",
					{
						label: "rn:1",
						tasks: agents.map((name) => ({
							key: { taskId: name, runId: name === "docs" ? "r02" : "r01" },
							taskType: "local_agent",
							description: name,
							ambient: false,
						})),
					},
					claude(4_001),
				),
			]);
			const header = () =>
				background.backgroundOf("root")?.tasks.map(({ id }) => id) ?? [];
			const reasons = () =>
				Effect.gen(function* () {
					const row = (yield* rows.list()).find(({ id }) => id === "root");
					if (!row) throw new Error("Expected the root row");
					return whyBusy(row, { pending: [], messages: [] })?.reasons;
				});
			expect(header()).toEqual(agents);
			const busy = yield* reasons();
			expect(busy).toMatchObject([
				{
					kind: "background",
					activity: "work",
					tasks: agents.map((name) => ({
						label: expect.stringContaining(name),
					})),
				},
			]);
			expect(busy?.[0]).toMatchObject({ tasks: { length: 4 } });

			// The other three finish and the resumed run pauses: listed, never busy (F11).
			yield* commit([
				...agents.slice(0, 3).map((name, index) =>
					task(5_000 + index, name, "r01", {
						tag: "ended",
						outcome: "completed",
					}),
				),
				task(5_100, "docs", "r02", { tag: "updated", paused: true }),
			]);
			expect(header()).toEqual(["docs"]);
			expect(yield* reasons()).toBeUndefined();
		}).pipe(Effect.provide(storeWithActivity())),
	);

	it.effect(
		"shows a Task Run off its list as checking, as the ledger does (8.3)",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const commit = yield* makeCommitAndSignal;
				const { background } = yield* SessionActivityTag;
				ledgerTasksWakes.set(
					sql,
					new Set([
						(sessionId, tasks, snapshot, ledger) =>
							void background.publish(sessionId, tasks, snapshot, ledger),
					]),
				);
				const claude = (createdAt: number) => ({
					createdAt,
					metadata: {},
					provider: "claude",
				});
				const snapshot = (
					createdAt: number,
					tasks: EventPayloadMap["evidence.tasks_snapshot"]["tasks"],
				) =>
					canonicalEvent(
						"evidence.tasks_snapshot",
						"root",
						{ label: "rn:1", tasks },
						claude(createdAt),
					);
				const key = { taskId: "audit", runId: "r01" };
				yield* commit([
					canonicalEvent(
						"session.created",
						"root",
						{ sessionId: "root", title: "Root", provider: "claude" },
						claude(1_000),
					),
					canonicalEvent(
						"evidence.process_started",
						"root",
						{ runnerId: "rn", label: "rn:1", reattached: false },
						claude(1_001),
					),
					canonicalEvent(
						"evidence.task_event",
						"root",
						{
							label: "rn:1",
							key,
							event: {
								tag: "started",
								taskType: "local_agent",
								description: "audit",
								backgrounded: true,
								ambient: false,
								toolCallId: "toolu_audit",
							},
						},
						claude(2_000),
					),
					snapshot(2_001, [
						{
							key,
							taskType: "local_agent",
							description: "audit",
							ambient: false,
						},
					]),
				]);
				expect(background.backgroundOf("root")).toMatchObject({
					work: "working",
					tasks: [{ id: "audit" }],
				});
				yield* commit([snapshot(3_000, [])]);
				expect(background.backgroundOf("root")).toMatchObject({
					checking: true,
					tasks: [],
					stale: [{ id: "audit" }],
				});
				expect(background.backgroundOf("root")?.work).toBeUndefined();
				// Greyed, but still open work: the session reads working (F11).
				expect(
					background.activityOf("root", { approvals: 0, questions: 0 }),
				).toMatchObject({ background: "work", label: "working" });
			}).pipe(Effect.provide(storeWithActivity())),
	);
});
