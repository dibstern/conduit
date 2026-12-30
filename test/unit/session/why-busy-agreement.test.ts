// Why busy (82tn.56): the view and the busy indicator read the same. Each reason is driven on and
// off by committed events; at every step the view a browser makes from the row and its root's
// message opens exactly when the indicator made from them reads busy, with exactly those reasons.
// How it could fail (lane-56 audit):
// 1. a reason nothing holds; 2. a reason that holds is missing;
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
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { loadRoots } from "../../../src/lib/persistence/effect/root-tasks-store.js";
import { ledgerTasksWakes } from "../../../src/lib/persistence/effect/run-ledger-arm.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import {
	activeTasks,
	applyRootMessage,
	type HeldRoot,
	runsOf,
	sessionIndicator,
} from "../../../src/lib/root-tasks.js";
import { deriveRootMessage } from "../../../src/lib/session/session-activity-view.js";
import { whyBusy } from "../../../src/lib/session/why-busy.js";
import type {
	HistoryMessage,
	SessionAttention,
} from "../../../src/lib/shared-types.js";
import { activeRunEvents } from "../../helpers/ledger-tasks.js";
import { makeMockAccountDirectory } from "../../helpers/mock-factories.js";
import {
	at,
	commit,
	end,
	key,
	LABEL,
	ROOT,
	seed,
	serverGone,
	serves,
	start,
	task,
} from "../../helpers/root-task-events.js";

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

/** The root's row and its root's message, read together as a browser holds them. */
const reader = Effect.gen(function* () {
	const { background } = yield* SessionActivityTag;
	ledgerTasksWakes.set(
		yield* SqlClient.SqlClient,
		new Set([(...view) => void background.publish(...view)]),
	);
	const rows = yield* makeSessionRows({ slug: "project", folders: ["/tmp"] });
	return (messages: HistoryMessage[] = []) =>
		Effect.gen(function* () {
			const row = (yield* rows.list()).find(({ id }) => id === ROOT);
			const [root] = (yield* loadRoots([ROOT])).roots;
			if (!row || !root) throw new Error("Expected the root");
			const held = applyRootMessage(undefined, deriveRootMessage(root));
			return {
				held,
				indicator: sessionIndicator(row, held),
				view: whyBusy(row, held, { pending: [], messages }),
			};
		});
});

/** A session's own Run, from its input to `ends`. */
const runs = (sessionId: string, inputId: string) => {
	const metadata = { runId: `${inputId}-run` };
	return [
		...activeRunEvents(sessionId, inputId),
		canonicalEvent(
			"message.created",
			sessionId,
			{ sessionId, messageId: inputId, inputId, role: "user" },
			at(metadata),
		),
		canonicalEvent(
			"run.started",
			sessionId,
			{ inputId, requestedRunId: metadata.runId },
			at(metadata),
		),
	];
};
const ends = (sessionId: string, inputId: string) =>
	canonicalEvent(
		"turn.completed",
		sessionId,
		{ messageId: `${inputId}-reply` },
		at({ runId: `${inputId}-run` }),
	);
const snapshot = (
	...tasks: EventPayloadMap["evidence.tasks_snapshot"]["tasks"]
) =>
	canonicalEvent(
		"evidence.tasks_snapshot",
		ROOT,
		{ label: LABEL, tasks },
		at(),
	);
const shell = { taskType: "local_bash" } as const;

describe("Why busy agrees with the busy indicator", () => {
	it.effect("for every reason, on and off", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const read = yield* reader;
			/** The view must open exactly when the indicator reads busy. */
			const expectView = (
				label: string,
				kinds: readonly string[] | null,
				messages?: HistoryMessage[],
			) =>
				Effect.gen(function* () {
					const { view, indicator } = yield* read(messages);
					expect({
						label,
						kinds: view?.reasons.map(({ kind }) => kind) ?? null,
						busy: BUSY_TIERS.includes(indicator),
					}).toEqual({ label, kinds, busy: kinds !== null });
					return { reasons: view?.reasons, tools: view?.tools, indicator };
				});
			yield* seed;
			yield* expectView("idle", null);
			yield* expectView("open tool rows on a calm session", null, transcript);

			yield* commit(...runs(ROOT, "u1"));
			const run = yield* expectView("an input Run", ["run"], transcript);
			expect(run.tools).toEqual([
				{ callId: "open", tool: "Bash", since: 1_000 },
			]);
			expect(run.reasons).toEqual([
				{ kind: "run", origin: "input", queued: 0 },
			]);
			yield* commit(ends(ROOT, "u1"));
			yield* sql`UPDATE sessions SET seen_version = last_turn_end_version`;
			yield* expectView("the input Run over", null);

			yield* commit(start("sleep", { ...shell, description: "sleep 8" }));
			const work = yield* expectView("background work", ["background"]);
			expect(work.reasons).toMatchObject([
				{
					activity: "work",
					tasks: [{ label: expect.stringContaining("sleep 8") }],
				},
			]);
			yield* commit(
				end("sleep"),
				canonicalEvent(
					"evidence.turn_started",
					ROOT,
					{ label: LABEL, wakeTask: key("sleep") },
					at(),
				),
			);
			const wake = yield* expectView("a wake Run", ["run"]);
			expect(wake.reasons).toEqual([
				{ kind: "run", origin: "wake", task: "sleep 8", queued: 0 },
			]);
			yield* commit(
				canonicalEvent("evidence.turn_ended", ROOT, { label: LABEL }, at()),
			);
			yield* sql`UPDATE sessions SET seen_version = last_turn_end_version`;
			yield* expectView("the wake Run over", null);

			yield* commit(
				start("watch", { taskType: "monitor", description: "tail the log" }),
			);
			const monitoring = yield* expectView("monitoring", ["background"]);
			expect(monitoring.reasons).toMatchObject([{ activity: "monitoring" }]);
			yield* commit(snapshot());
			const checking = yield* expectView("checking", ["checking"]);
			expect(checking.reasons).toMatchObject([
				{ stale: [{ label: expect.stringContaining("tail the log") }] },
			]);
			yield* commit(end("watch"));
			yield* expectView("checking over", null);

			yield* commit(start("dev", shell), serves("dev"), end("dev"));
			const serving = yield* expectView("serving", ["background"]);
			expect(serving.reasons).toMatchObject([
				{
					activity: "serving",
					tasks: [],
					servers: [{ label: "pnpm dev :3000" }],
				},
			]);
			yield* commit(serverGone());
			yield* expectView("serving over", null);

			yield* commit(
				canonicalEvent("permission.asked", ROOT, {
					id: "approval",
					sessionId: ROOT,
					toolName: "Bash",
					input: {},
				}),
			);
			const approval = yield* expectView("an approval", ["needs-you"]);
			expect(approval.reasons).toEqual([
				{ kind: "needs-you", approvals: 1, questions: 0 },
			]);
			yield* commit(...runs(ROOT, "u2"));
			yield* expectView("an approval during a Run", ["needs-you", "run"]);
			yield* commit(
				canonicalEvent("permission.resolved", ROOT, {
					id: "approval",
					decision: "once",
				}),
				ends(ROOT, "u2"),
			);
			yield* sql`UPDATE sessions SET seen_version = last_turn_end_version`;
			yield* expectView("the approval answered", null);

			yield* commit(
				canonicalEvent("question.asked", "c1", {
					id: "question",
					sessionId: "c1",
					questions: [],
				}),
			);
			const reply = yield* expectView("a subagent's question", ["needs-you"]);
			expect(reply.reasons).toEqual([
				{ kind: "needs-you", approvals: 0, questions: 1 },
			]);
			yield* commit(
				canonicalEvent("question.resolved", "c1", {
					id: "question",
					answers: {},
				}),
			);
			yield* expectView("the question answered", null);

			yield* commit(...runs("c1", "c1-u1"));
			yield* expectView("a subagent's Run", ["members"]);
			yield* commit(...runs(ROOT, "u3"));
			yield* expectView("a subagent's Run beside the root's", ["run"]);

			// The indicator's calm tiers mask the work; the view follows the indicator.
			yield* sql`UPDATE sessions SET last_turn_error_at = 1 WHERE id = ${ROOT}`;
			const failed = yield* expectView("a Run beside an error", null);
			expect(failed.indicator).toBe("error");
			yield* commit(
				ends("c1", "c1-u1"),
				ends(ROOT, "u3"),
				start("late", shell),
			);
			yield* sql`UPDATE sessions SET last_turn_error_at = 1 WHERE id = ${ROOT}`;
			const beside = yield* expectView("background work beside an error", null);
			expect(beside.indicator).toBe("error");
			yield* sql`UPDATE sessions SET last_turn_error_at = NULL, last_turn_end_version = 1, seen_version = 0 WHERE id = ${ROOT}`;
			yield* expectView("background work, unread", ["background"]);
			yield* commit(end("late"));
			const unread = yield* expectView("done, unread", null);
			expect(unread.indicator).toBe("done-unread");
		}).pipe(Effect.provide(storeWithActivity())),
	);

	// ses_7b244 (hyx7k.4): a subagent that finished once and was resumed by SendMessage is a new Task
	// Run of the same task. The header counted the provider's list; the turn panel trusted the first
	// run's outcome. Both now read Task Runs, so the resumed run counts once, and so does every run
	// the list also names. How it could fail: the resumed run is hidden by its task's ended first run;
	// a run counts twice, once from Task Runs and once from the list; a paused run reads as work.
	it.effect("counts a resumed Task Run in the header and why-busy", () =>
		Effect.gen(function* () {
			const read = yield* reader;
			const agents = ["audit", "lexer", "parser", "docs"];
			const resumed = { taskId: "docs", runId: "s-docs" };
			yield* seed;
			yield* commit(...agents.map((name) => start(name)));
			yield* commit(end("docs"));
			yield* commit(
				task(resumed, {
					tag: "started",
					taskType: "local_agent",
					description: "Run docs",
					backgrounded: true,
					ambient: false,
					toolCallId: "toolu_SendMessage",
				}),
				// The list names every run too; it must not count them again.
				snapshot(
					...agents.map((name) => ({
						key: name === "docs" ? resumed : key(name),
						taskType: "local_agent",
						description: `Run ${name}`,
						ambient: false,
					})),
				),
			);
			const counted = (held: HeldRoot) =>
				activeTasks(runsOf(held, ROOT)).map((run) => run.key.taskId);
			const busy = yield* read();
			expect(counted(busy.held)).toEqual(agents);
			expect(busy.view?.reasons).toEqual([
				{
					kind: "background",
					activity: "work",
					servers: [],
					tasks: agents.map((name) => ({
						label: `(subagent): Run ${name}`,
						since: expect.any(Number),
					})),
				},
			]);

			// The other three finish and the resumed run pauses: neither counted nor busy (F11).
			yield* commit(
				...agents.slice(0, 3).map((name) => end(name)),
				task(resumed, { tag: "updated", paused: true }),
			);
			const paused = yield* read();
			expect(counted(paused.held)).toEqual([]);
			expect(paused.view).toBeUndefined();
		}).pipe(Effect.provide(storeWithActivity())),
	);

	it.effect(
		"counts a Task Run off its list as open work being checked, as the ledger does (8.3)",
		() =>
			Effect.gen(function* () {
				const { background } = yield* SessionActivityTag;
				const read = yield* reader;
				yield* seed;
				yield* commit(start("audit"));
				yield* commit(snapshot());
				const { held, view, indicator } = yield* read();
				expect(activeTasks(runsOf(held, ROOT))).toMatchObject([
					{ key: key("audit"), checking: true },
				]);
				expect(view?.reasons).toMatchObject([
					{ kind: "checking", stale: [{ label: "(subagent): Run audit" }] },
				]);
				// Greyed, but still open work: the session reads working, on the server too (F11).
				expect(indicator).toBe("working");
				expect(
					background.activityOf(ROOT, { approvals: 0, questions: 0 }),
				).toMatchObject({ background: "work", label: "working" });
			}).pipe(Effect.provide(storeWithActivity())),
	);
});
