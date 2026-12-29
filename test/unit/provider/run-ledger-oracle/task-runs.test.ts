/**
 * conduit-test-hyx7k.4: the Run Ledger owns Task Runs from Claude evidence (8.3).
 *
 * Failure modes, written before the code (epic F1-F14, then the ones this ticket adds):
 * - F1  a run shows different states on two surfaces: the ledger's view is the one Task Run state;
 *       Session Activity reads it (session-activity tests). Covered here only as N8.
 * - F2  an ended run reopens: "no ended run reopens" after every generated step.
 * - F3  a real outcome is overwritten: "a real outcome never changes" after every generated step.
 * - F4  a fact the provider says twice changes state or writes events: the generated "repeat" step
 *       says an earlier frame twice and the second must write nothing; "restart" refolds and must
 *       change nothing.
 * - F5  an unchanged task list writes events: "repeat" says lists twice too.
 * - F6  a run ends lost without a reason: every lost run names one of the reasons this ticket can
 *       produce (off list, process ended).
 * - F7  the Restart Note misfires: an off-list loss records no lost work (the unit case).
 * - F8  the wake Run's start limits: out of scope here (.10).
 * - F9  the alarm fires while a runner's tasks are Unknown: no off-list loss while the trace's
 *       model holds the runner Unknown, and alarmAt omits its runs (the unit case).
 * - F10 a process dies while Stopping: Stopping is .7; out of scope.
 * - F11 the session reads working with only paused, ambient or monitoring runs, or idle while a work
 *       run is open: session-activity-view tests.
 * - F12 the order the provider reports a run's outcome and other facts in changes its final outcome:
 *       the shuffle property.
 * - F13 the launch row shows the tool input's description: the run keeps the provider's (unit).
 * - F14 a nested run is missing from its parent's counts: the run names its parent run (unit).
 * New:
 * - N1  task_started without run_id opens a run.
 * - N2  a late started (a run id below the task's latest held) opens a run.
 * - N3  a frame without run_id touches a run other than its task's latest.
 * - N4  updated opens a run the ledger does not hold.
 * - N5  a paused run's off-list alarm fires.
 * - N6  a list naming a checking run leaves it checking.
 * - N7  a retired runner's runs stay open.
 * - N8  a task shows twice, or a list entry that names no run shows as a task.
 * - N9  a deadline fires in the entry that opened it.
 * - N10 the first Known list after Unknown keeps a stale deadline, so a lagging list ends a run
 *       at once.
 * - N11 a restart changes the view.
 * - N12 a confirm given before a run joined, was renamed on or left the list still destroys it:
 *       plain-path's "a Task Run joining ... makes an earlier confirm stale".
 * Review round 1 (also written before the code):
 * - N13 a same-label reattach after a restart keeps its list Known, so a persisted alarm fires
 *       before the runner lists or confirms (D).
 * - N14 a runless entry for a task with an open run shows twice and arms its alarm (A).
 * - N15 a list and a start for one run lose facts, or a later list's ambient flag is ignored (B).
 * - N16 a repeated end, or a runless end with no run, writes events (C).
 * - N17 a pause without the provider's total loses its paused time (the pause clock).
 * Review round 2 (also written before the code):
 * - N18 a terminal task_updated drops the provider's paused total or description, so the ledger's
 *       measured pause wins over the provider's.
 * Revised rules (also written before the code):
 * - N19 a resume leaves the task's earlier run open, paused or not: two runs of one task are open.
 * - N20 the overtaken run's loss outranks its late real outcome.
 * - N21 a report that only guesses (unfinished_at_resume, worker_restart) ends an open run, changes
 *       an ended one, or opens one.
 *
 * conduit-test-hyx7k.16: the runner delivers each fact once, in order, so facts apply as they arrive.
 * Written before the code:
 * - P1  a fact that arrives after the run ended (description, paused total) is dropped, or changes
 *       the outcome.
 * - P2  a fact the provider says again is taken for the old one: A, B, A ends at B.
 * - P3  another runner's facts, or a retired one's, change a run beyond a real outcome.
 * - P5  a confirmation changes a Known list, counts from an earlier query, or leaves a check its old
 *       deadline.
 * - P6  a runner that never listed its tasks stays Unknown after a confirmation.
 * - P7  a serving runner's facts from before its query was replaced lose a run, its description or
 *       its overtaking; or its list from then settles the tasks, or arms an alarm before they settle.
 *
 * conduit-test-hyx7k.17: the daemon starts with a stored list. Written before the code:
 * - S1  an off-list alarm fires between the daemon's start and the runner's next list, at the start
 *       or after it, whether it came due while the daemon was down or not.
 * - S2  a second start before that list fires it, or writes again.
 * - S3  the reattach and its list do not settle the start: a named run stays checking, or an
 *       omitted one keeps a stale deadline instead of a fresh 60 s.
 * - S4  a start with no off-list alarm writes events, or moves another deadline.
 * - S5  a runner that never returns keeps its runs open after its process_lost.
 *
 * A list or confirmation can wait at the runner while the daemon is away. Written before the code:
 * - R1  its 60 s count from when the runner made it, so one that waited longer arms a deadline that
 *       has passed, and the scheduler ends a run the next waiting list still names.
 * - R2  a run such a list names, or ends, is dated by when the daemon received it.
 *
 * conduit-test-hyx7k.15: a run in the foreground ends with what waits for it. Written before the code:
 * - E1  a foreground run the main thread waits for stays open once the main thread is idle.
 * - E2  its outcome is wrong: a turn a Stop ended stops it, any other loses it, both "Run ended".
 * - E3  a background run, one nobody is known to wait for, or a foreground run under either, ends at
 *       the main thread's idle.
 * - E4  a Run or wake ending, however it ends and forced or not, changes a Task Run.
 * - E5  a foreground run outlives the run that waits for it, however deep, or starts under one that
 *       has ended and stays open.
 * - E6  a late real outcome does not replace lost "Run ended", or changes a run the Stop ended.
 * - E7  runs naming each other as parent never settle, or loop.
 * - E8  ending a paused run this way loses its paused time.
 * - E9  a subagent resumed by someone other than its first parent ends because that parent has ended.
 * - E10 a run whose idle was missed, or that starts after its turn's idle, outlives the next idle.
 * - E11 an idle that ends nothing writes events; one from another runner ends this one's runs.
 * - E12 an idle reported under a query replaced since ends nothing.
 *
 * conduit-test-hyx7k.12: Codex background commands are Task Runs too. The task id is the process id
 * and the run id the command's item id, which carries no order. Written before the code:
 * - C1  a process id used again under an item id sorting before the earlier one is taken as late: a
 *       start, list or end of it opens no run, or leaves the earlier run open.
 * - C2  a frame without a run id, or a parent task, names the run whose id sorts highest instead of
 *       the task's latest.
 * - C3  a list opens its runs in item id order, so the wrong one of two overtakes.
 * - C4  "a resumed task's run waits for its own end" asks the ids which run came first.
 * - C5  the working directory a start names is missing from the view, or lost to a later start, list
 *       or restart.
 * - C6  an end crossing the list that omits its command leaves the run checking, or lost over its
 *       real outcome, in either order.
 * - C7  Claude's runs stop being ordered by run id.
 *
 * conduit-test-hyx7k.14: the snapshot set goes. Of a list, the ledger keeps which runs it carries,
 * that one came, and the mark: whether it has an entry the ledger cannot name. Written before the code:
 * - M1  an entry the ledger cannot name opens a run or shows as a task, or shows no sign of itself, so
 *       the runner reads as having none and is retired.
 * - M2  an ambient one marks.
 * - M3  a marked list stops doing a list's work: a named run it omits never ends lost, or one it names
 *       stays checking, before or after a reconnect's confirmation.
 * - M4  the mark outlives a list without such an entry, its query or its process.
 * - M5  the mark is lost to a confirmation, a restart or a daemon start, or an earlier query's list
 *       sets it.
 * - M6  an older build's empty list leaves its tasks Unknown, so its idle runner is never retired.
 * - M7  the same marked list again writes events.
 * - M8  ending the session with only a mark or a paused run asks nobody, or a foreground run asks.
 * - M9  a confirm given before a run started, paused, resumed or ended, or before the mark came or
 *       went, still destroys.
 * - M10 lost work names a run lost off its list, one in the foreground, or one whose real outcome came;
 *       says nothing for a runner whose tasks were Unknown or marked; or says a label twice.
 * - M11 while marked, a person cannot stop a run they can see, or "all" stops only the named ones.
 * - M12 a stop an earlier build asked for, of a task no run was kept for, is taken as done while the
 *       runner's tasks are unknown, or never ends; or a held run's end leaves its stop acting.
 * The generated traces and the F12 shuffle run for both providers.
 */
import fc from "fast-check";
import { assert, describe, expect, it } from "vitest";
import { decodeClaudeSDKMessage } from "../../../../src/lib/contracts/providers/claude-agent-sdk.js";
import { claudeTaskRunEvidence } from "../../../../src/lib/provider/claude/claude-event-translator.js";
import type { SDKMessage } from "../../../../src/lib/provider/claude/types.js";
import * as decider from "../../../../src/lib/provider/run-ledger/run-ledger-decider.js";
import type {
	Decision,
	Evidence,
	LedgerCommand,
	LedgerTaskRun,
	LedgerView,
	MainRunEvent,
	RunEnded,
	SendToken,
	TaskKey,
	TaskRunEvent,
	Unsolicited,
} from "../../../../src/lib/provider/run-ledger/run-ledger-model.js";
import { driver, referenceImplementation } from "./harness.js";

type Listed = Extract<Unsolicited, { kind: "tasks_snapshot" }>["tasks"];
const offList = 60_000;
const realOutcomes = new Set(["completed", "failed", "stopped"]);
const reasons = new Set(["off list", "process ended", "Run ended"]);

/** The oracle and the decider in lockstep: every step agrees on its decision and view (3.1). */
type TaskProvider = "claude" | "codex";
function pair(provider: TaskProvider = "claude") {
	const expected = driver(referenceImplementation, provider, "reference");
	const actual = driver(decider, provider, "reference");
	const publicStep = (decision: Decision<unknown>, view: LedgerView) =>
		decision.tag === "Rejected"
			? { tag: decision.tag, view }
			: {
					tag: decision.tag,
					alarmAt: decision.alarmAt,
					effects: decision.effects,
					ended: decision.ended,
					delisted: decision.delisted,
					lost: decision.lost,
					view,
				};
	let now = 100;
	let serial = 0;
	const endedRuns: RunEnded[] = [];
	const step = (command: LedgerCommand) => {
		const want = expected.step(command, now);
		const got = actual.step(command, now);
		assert.deepEqual(
			publicStep(got, actual.view()),
			publicStep(want, expected.view()),
			`${JSON.stringify(command)} at ${now}`,
		);
		if (got.tag === "Accepted") endedRuns.push(...got.ended);
		return got;
	};
	const observe = (label: string, evidence: Unsolicited) =>
		step({
			verb: "observe",
			observation: {
				tag: "Unsolicited",
				label,
				eventId: `e${++serial}`,
				...evidence,
			},
		});
	const started = (label: string, reattached = false) =>
		step({
			verb: "settle",
			settlement: { kind: "process_started", label, reattached },
		});
	started("r1:1");
	return {
		provider,
		step,
		observe,
		started,
		/** Every main Run a step ended. */
		endedRuns,
		get now() {
			return now;
		},
		advance(ms: number) {
			now += ms;
			return step({ verb: "settle", settlement: { kind: "alarm_fired" } });
		},
		restart() {
			const before = actual.view();
			expected.restart();
			actual.restart();
			// N11, LI4: a restart is the entries' refold and changes nothing anyone reads.
			assert.deepEqual(actual.view(), before, "N11: restart changes no view");
			assert.deepEqual(expected.view(), before, "N11: the oracle agrees");
		},
		/** The daemon was down for `ms`, then starts: its alarms due by now fire before any reattach. */
		daemonStart(ms: number) {
			this.restart();
			now += ms;
			step({ verb: "settle", settlement: { kind: "daemon_started" } });
			const written = actual.lastEventCount;
			step({ verb: "settle", settlement: { kind: "alarm_fired" } });
			return written;
		},
		view: () => actual.view(),
		get events() {
			return actual.lastEventCount;
		},
		get alarmAt() {
			return actual.alarmAt;
		},
	};
}
type Pair = ReturnType<typeof pair>;

const keyOf = (taskId: string, runId?: string): TaskKey =>
	runId === undefined ? { taskId } : { taskId, runId };
const id = ({ taskId, runId }: TaskKey) => `${taskId}/${runId ?? "-"}`;
const runs = (view: LedgerView) =>
	new Map((view.taskRuns ?? []).map((run) => [id(run.key), run]));
const task = (p: Pair, label: string, key: TaskKey, event: TaskRunEvent) =>
	p.observe(label, { kind: "task_event", key, event });
const start = (
	taskId: string,
	runId: string | undefined,
	more: Partial<Extract<TaskRunEvent, { tag: "started" }>> = {},
) =>
	[
		keyOf(taskId, runId),
		{
			tag: "started",
			taskType: "local_agent",
			description: `${taskId} ${runId ?? ""}`,
			backgrounded: true,
			ambient: false,
			toolCallId: `call-${taskId}-${runId ?? ""}`,
			...more,
		},
	] as const;
const end = (outcome: "completed" | "failed" | "stopped") =>
	({ tag: "ended", outcome }) as const;
const update = (more: Omit<Extract<TaskRunEvent, { tag: "updated" }>, "tag">) =>
	({ tag: "updated", ...more }) as const;
const listed = (keys: readonly TaskKey[]): Listed =>
	keys.map((key) => ({
		key,
		taskType: key.runId === undefined ? "local_bash" : "local_agent",
		description: `${key.taskId} ${key.runId ?? ""}`,
		ambient: false,
	}));
/** When the daemon received what the runner said: the same moment, unless it waited to be sent. */
type Received = { readonly receivedAt?: number };
const snapshot = (
	p: Pair,
	label: string,
	tasks: Listed,
	received: Received = {},
) => p.observe(label, { kind: "tasks_snapshot", tasks, ...received });
const list = (
	p: Pair,
	label: string,
	keys: readonly TaskKey[],
	received?: Received,
) => snapshot(p, label, listed(keys), received);
const confirm = (p: Pair, label: string, received: Received = {}) =>
	p.observe(label, { kind: "tasks_confirmed", ...received });
/** The provider's main thread waits for nothing more; `interrupted` when a Stop ended its turn. */
const idle = (p: Pair, interrupted = false, label = "r1:1") =>
	p.observe(label, { kind: "main_thread_idle", interrupted });
type TurnOutcome = "completed" | "error" | "interrupted";
/** A turn the provider starts itself: a wake Run with no input. */
const wake = (p: Pair, label = "r1:1") =>
	p.observe(label, { kind: "turn_started" });
/** A Claude Stop's end reports no result; Codex reports nothing but one (8.3). */
const wakeEnds = (
	p: Pair,
	outcome: TurnOutcome = "completed",
	label = "r1:1",
) => {
	if (p.provider === "codex")
		return p.observe(label, { kind: "result", outcome });
	if (outcome !== "interrupted") p.observe(label, { kind: "result", outcome });
	return p.observe(label, { kind: "turn_ended" });
};
const main = (p: Pair, eventId: string, event: MainRunEvent) =>
	p.step({
		verb: "observe",
		observation: { tag: "Main", eventId, ...event },
	});
/** An input's Run, requested of main: `main-<inputId>`. */
const requestRun = (
	p: Pair,
	inputId: string,
	delivery: "queue" | "steer" = "queue",
) => {
	const runId = `main-${inputId}`;
	p.step({ verb: "admit", inputId, delivery, request: { text: inputId } });
	main(p, `requested-${runId}`, {
		kind: "run_requested",
		runId,
		inputId,
		direct: false,
	});
	return runId;
};
const answer = (p: Pair, runId: string, evidence: Evidence) =>
	p.step({
		verb: "observe",
		observation: {
			tag: "Answer",
			token: `hold-${runId}` as SendToken,
			...evidence,
		},
	});
/** The runner hands an input's Run to the provider. */
const dispatch = (p: Pair, runId: string, runnerId = "r1") =>
	answer(p, runId, {
		kind: "run_dispatched",
		runId,
		runnerId,
		commandId: `cmd-${runId}`,
		transmission: 1,
	});
const terminal = (p: Pair, runId: string, outcome: TurnOutcome = "completed") =>
	main(p, `terminal-${runId}`, { kind: "run_terminal", runId, outcome });
const stop = (p: Pair, commandId = "stop", deadlineAt: number | null = null) =>
	p.step({
		verb: "control",
		control: { kind: "stop", commandId, deadlineAt },
	});
const shown = (view: LedgerView) => {
	assert(view.tasks.tag !== "unknown", "the session's tasks are Known");
	return view.tasks.tag === "live"
		? view.tasks.tasks.map(({ key }) => id(key))
		: [];
};

describe("[hyx7k.16] task facts apply in the order they arrive", () => {
	it("task_updated after the end changes description and paused total, and leaves the outcome", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		task(
			p,
			"r1:1",
			keyOf("a", "r1"),
			update({ description: "renamed", pausedMs: 7 }),
		);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "completed",
			description: "renamed",
			pausedMs: 7,
		});
	});

	it("description A, B, A from the provider ends at A", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { description: "A" }));
		for (const description of ["B", "A"]) {
			task(p, "r1:1", keyOf("a", "r1"), update({ description }));
			expect(runs(p.view()).get("a/r1")?.description).toBe(description);
		}
	});

	it("a frame without a run id names its task's latest run, ended or not", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", keyOf("a"), end("completed"));
		task(p, "r1:1", keyOf("a"), update({ description: "renamed" }));
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "completed",
			description: "renamed",
		});
	});

	it("another runner's report changes no fact of a run but a real outcome", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { backgrounded: false }));
		p.started("r2:1");
		const before = p.view().taskRuns;
		task(p, "r2:1", ...start("a", "r1", { description: "other" }));
		task(p, "r2:1", keyOf("a", "r1"), update({ description: "other" }));
		task(p, "r2:1", keyOf("a"), end("failed"));
		list(p, "r2:1", [keyOf("a", "r1")]);
		expect(p.view().taskRuns).toEqual(before);
		task(p, "r2:1", keyOf("a", "r1"), {
			...end("completed"),
			description: "other",
			pausedMs: 7,
		});
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "completed",
			description: "a r1",
			pausedMs: 0,
		});
	});

	it("a confirmation ends Unknown, and restarts the 60 s of a checking run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		p.advance(offList - 1);
		p.restart();
		p.started("r1:1", true);
		expect(p.view().tasks.tag).toBe("unknown");
		confirm(p, "r1:1");
		expect(shown(p.view())).toEqual(["a/r1"]);
		expect(p.alarmAt).toBe(p.now + offList);
		// Delivered again behind a lost ack, by which time the tasks are Known.
		p.advance(1_000);
		confirm(p, "r1:1");
		expect(p.events).toBe(0);
		p.advance(offList - 1_000);
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
	});

	it("P7: facts undelivered when their query was replaced apply, and leave the tasks Unknown", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		p.started("r1:2", true);
		task(p, "r1:1", ...start("a", "r2"));
		task(p, "r1:1", keyOf("a", "r2"), update({ description: "renamed" }));
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
		expect(runs(p.view()).get("a/r2")?.description).toBe("renamed");
		list(p, "r1:1", [keyOf("b", "r1")]);
		expect(runs(p.view()).get("a/r2")?.checking).toBe(true);
		expect(p.view().tasks.tag).toBe("unknown");
		expect(p.alarmAt).toBeUndefined();
		list(p, "r1:1", [keyOf("b", "r1")]);
		expect(p.events).toBe(0);
		confirm(p, "r1:2");
		expect(shown(p.view()).sort()).toEqual(["a/r2", "b/r1"]);
		expect(p.alarmAt).toBe(p.now + offList);
		// The runner delivers in order, so nothing earlier follows what settled them.
		list(p, "r1:1", []);
		expect(p.events).toBe(0);
	});

	it("a confirmation from an earlier query changes nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		p.started("r1:2", true);
		confirm(p, "r1:1");
		expect(p.events).toBe(0);
		expect(p.view().tasks.tag).toBe("unknown");
		expect(p.alarmAt).toBeUndefined();
	});

	it.each([
		"claude",
		"codex",
	] as const)("a %s runner that never listed a task, or listed one before the restart, is Known once it confirms", (provider) => {
		const p = pair(provider);
		p.daemonStart(1_000);
		p.started("r1:1", true);
		expect(p.view().tasks.tag).toBe("unknown");
		confirm(p, "r1:1");
		expect(shown(p.view())).toEqual([]);
		list(p, "r1:1", [keyOf("p", "r1")]);
		p.daemonStart(1_000);
		p.started("r1:1", true);
		expect(p.view().tasks.tag).toBe("unknown");
		confirm(p, "r1:1");
		expect(shown(p.view())).toEqual(["p/r1"]);
	});
});

describe("[hyx7k.4] Task Runs: the ledger's own cases", () => {
	it("N1, N2: a start without run_id or below the task's latest run opens nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", undefined));
		expect(p.view().taskRuns).toBeUndefined();
		expect(p.events).toBe(0);
		task(p, "r1:1", ...start("a", "r2"));
		task(p, "r1:1", ...start("a", "r1"));
		expect([...runs(p.view()).keys()]).toEqual(["a/r2"]);
	});

	it.each([
		{ by: "its start", paused: false },
		{ by: "its start", paused: true },
		{ by: "a list", paused: false },
		{ by: "a list", paused: true },
	])("N19, N20: a resumed run opened by $by ends the earlier one lost, off list, with paused $paused; its late real outcome replaces that", ({
		by,
		paused,
	}) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { toolCallId: "agent-call" }));
		if (paused) task(p, "r1:1", keyOf("a", "r1"), update({ paused }));
		p.advance(1_000);
		if (by === "a list") list(p, "r1:1", [keyOf("a", "r2")]);
		task(p, "r1:1", ...start("a", "r2", { toolCallId: "send-call" }));
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "lost",
			reason: "off list",
			toolCallId: "agent-call",
			paused: false,
			...(paused ? { pausedMs: 1_000 } : {}),
		});
		expect(runs(p.view()).get("a/r2")).toMatchObject({
			state: "open",
			toolCallId: "send-call",
			checking: false,
		});
		expect(p.alarmAt).toBeUndefined();
		task(p, "r1:1", keyOf("a", "r1"), end("stopped"));
		expect(runs(p.view()).get("a/r1")).toMatchObject({ outcome: "stopped" });
		expect(runs(p.view()).get("a/r1")?.reason).toBeUndefined();
		expect(runs(p.view()).get("a/r2")?.state).toBe("open");
	});

	it.each([
		"unfinished_at_resume",
		"worker_restart",
	] as const)("N21: a report with reason %s changes no run, open or ended, and opens none", (reason) => {
		const guess = (runId: string) =>
			claudeTaskRunEvidence(
				decodeClaudeSDKMessage({
					type: "system",
					subtype: "task_notification",
					task_id: "a",
					run_id: runId,
					status: "stopped",
					reason,
					summary: "a guess",
					output_file: "",
					uuid: "00000000-0000-4000-8000-000000000001",
					session_id: "s",
				}) as SDKMessage,
			);
		expect(guess("r1")).toBeUndefined();
	});

	it("[hyx7k.15] a failure only a notification reports keeps the provider's explanation", () => {
		const ended = (status: string, summary: string) =>
			claudeTaskRunEvidence(
				decodeClaudeSDKMessage({
					type: "system",
					subtype: "task_notification",
					task_id: "a",
					run_id: "r1",
					status,
					summary,
					output_file: "",
					uuid: "00000000-0000-4000-8000-000000000001",
					session_id: "s",
				}) as SDKMessage,
			)?.event;
		expect(ended("failed", "ran out of turns")).toEqual({
			tag: "ended",
			outcome: "failed",
			error: "ran out of turns",
		});
		expect(ended("failed", "")).toEqual({ tag: "ended", outcome: "failed" });
		expect(ended("completed", "all done")).toEqual({
			tag: "ended",
			outcome: "completed",
		});
	});

	it("N3: a frame without run_id applies to its task's latest run, or to nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("a", "r2"));
		task(p, "r1:1", keyOf("a"), { tag: "updated", description: "renamed" });
		expect(runs(p.view()).get("a/r1")?.description).toBe("a r1");
		expect(runs(p.view()).get("a/r2")?.description).toBe("renamed");
		task(p, "r1:1", keyOf("a"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r2")?.outcome).toBe("completed");
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("lost");
		// The latest run keeps its first outcome, and a second bare end never reaches r1 (F4).
		task(p, "r1:1", keyOf("a"), { tag: "ended", outcome: "failed" });
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("lost");
		expect(p.events).toBe(0);
	});

	it("N4, F13: updated only changes a held run, and the run keeps the provider's description", () => {
		const p = pair();
		task(p, "r1:1", keyOf("a", "r1"), { tag: "updated", description: "x" });
		expect(p.view().taskRuns).toBeUndefined();
		task(
			p,
			"r1:1",
			...start("a", "r1", { description: "provider's", backgrounded: false }),
		);
		task(p, "r1:1", keyOf("a", "r1"), {
			tag: "updated",
			description: "provider's later",
			backgrounded: true,
		});
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			description: "provider's later",
			backgrounded: true,
		});
	});

	it("F14: a nested run names its parent task's latest run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("a", "r2"));
		task(p, "r1:1", ...start("b", "r1", { parentTaskId: "a" }));
		expect(runs(p.view()).get("b/r1")?.parent).toEqual(keyOf("a", "r2"));
	});

	it("off list: checking, then lost after 60 s with no lost work; a later real outcome replaces lost, nothing replaces it (F3, F7, N9)", () => {
		const p = pair();
		list(p, "r1:1", []);
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("a", "r1")]);
		expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
		list(p, "r1:1", []);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "open",
			checking: true,
		});
		expect(p.alarmAt).toBe(p.now + offList);
		const lostBefore = p.view().lostWork;
		expect(p.advance(offList - 1).tag).toBe("Accepted");
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		const fired = p.advance(1);
		assert(fired.tag === "Accepted");
		expect(fired.delisted).toEqual(["a"]);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "lost",
			reason: "off list",
		});
		expect(p.view().lostWork).toEqual(lostBefore);
		task(p, "r1:1", keyOf("a", "r1"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r1")).toMatchObject({ outcome: "completed" });
		expect(runs(p.view()).get("a/r1")?.reason).toBeUndefined();
		task(p, "r1:1", keyOf("a", "r1"), { tag: "ended", outcome: "failed" });
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("completed");
		expect(p.events).toBe(0);
	});

	it("N6: a list naming a checking run clears it, and its alarm with it", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		expect(p.alarmAt).toBeDefined();
		list(p, "r1:1", [keyOf("a", "r1")]);
		expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
		expect(p.alarmAt).toBeUndefined();
	});

	it("N5: a paused run gets no alarm, and once it resumes only a list that omits it starts one", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		task(p, "r1:1", keyOf("a", "r1"), { tag: "updated", paused: true });
		expect(runs(p.view()).get("a/r1")?.paused).toBe(true);
		expect(p.alarmAt).toBeUndefined();
		p.advance(offList * 2);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		task(p, "r1:1", keyOf("a", "r1"), { tag: "updated", paused: false });
		expect(p.alarmAt).toBeUndefined();
		p.advance(1);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		list(p, "r1:1", []);
		expect(p.alarmAt).toBe(p.now + offList);
	});

	it("F9, N10: while the list is Unknown runs keep their state and the alarm waits; the next Known list starts a fresh 60 s", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		p.observe("r1:2", { kind: "activity" });
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "open",
			checking: true,
		});
		expect(p.alarmAt).toBeUndefined();
		p.advance(offList * 2);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		list(p, "r1:2", []);
		expect(p.alarmAt).toBe(p.now + offList);
		p.advance(offList);
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
	});

	it("N7: retiring a runner ends its open runs lost, process ended", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", { backgrounded: false }));
		p.started("r2:1");
		for (const run of p.view().taskRuns ?? [])
			expect(run).toMatchObject({
				state: "ended",
				outcome: "lost",
				reason: "process ended",
			});
		// A retired runner's start opens nothing; its real outcome still replaces lost.
		task(p, "r1:1", ...start("c", "r1"));
		expect(runs(p.view()).has("c/r1")).toBe(false);
		task(p, "r1:1", keyOf("a", "r1"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("completed");
	});

	it("S1-S3: an alarm due at the daemon's start waits for the runner's next list, over a second start too", () => {
		for (const named of [true, false]) {
			const p = pair();
			task(p, "r1:1", ...start("a", "r1"));
			list(p, "r1:1", []);
			expect(p.daemonStart(offList * 2)).toBeGreaterThan(0);
			expect(runs(p.view()).get("a/r1")).toMatchObject({
				state: "open",
				checking: true,
			});
			expect(p.alarmAt).toBeUndefined();
			expect(p.daemonStart(offList * 2)).toBe(0);
			p.started("r1:1", true);
			p.advance(offList * 2);
			expect(runs(p.view()).get("a/r1")?.state).toBe("open");
			list(p, "r1:1", named ? [keyOf("a", "r1")] : []);
			expect(p.alarmAt).toBe(named ? undefined : p.now + offList);
			p.advance(offList - 1);
			expect(runs(p.view()).get("a/r1")?.state).toBe("open");
			p.advance(1);
			expect(runs(p.view()).get("a/r1")?.reason).toBe(
				named ? undefined : "off list",
			);
		}
	});

	it("S4, S5: a start writes nothing without an off-list alarm, and a runner that never returns ends its runs", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("a", "r1")]);
		expect(p.daemonStart(offList * 2)).toBe(0);
		list(p, "r1:1", []);
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: true }));
		expect(p.daemonStart(offList * 2)).toBe(0);
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: false }));
		list(p, "r1:1", []);
		p.daemonStart(offList * 2);
		p.step({
			verb: "settle",
			settlement: { kind: "process_lost", runnerId: "r1", retiredAt: p.now },
		});
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "lost",
			reason: "process ended",
		});
	});

	it("D: a same-label reattach after a restart waits for a list or a confirmation before any off-list alarm", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		expect(p.alarmAt).toBe(p.now + offList);
		p.restart();
		p.started("r1:1", true);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "open",
			checking: true,
		});
		expect(p.alarmAt).toBeUndefined();
		p.advance(offList * 2);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		list(p, "r1:1", [keyOf("a", "r1")]);
		expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
		expect(p.alarmAt).toBeUndefined();
	});

	it.each([
		"list",
		"confirmation",
	])("R1: a %s that waited while the daemon was away starts the 60 s when it is received", (what) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		p.restart();
		p.started("r1:1", true);
		const received = { receivedAt: p.now + offList * 3 };
		if (what === "list") list(p, "r1:1", [], received);
		else confirm(p, "r1:1", received);
		expect(p.alarmAt).toBe(received.receivedAt + offList);
		p.advance(offList * 4 - 1);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "open",
			checking: true,
		});
		p.advance(1);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "lost",
			reason: "off list",
		});
	});

	it("R1: a run first missing from a list that waited has its 60 s from when it is received", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		const receivedAt = p.now + offList * 3;
		list(p, "r1:1", [], { receivedAt });
		expect(p.alarmAt).toBe(receivedAt + offList);
		list(p, "r1:1", [keyOf("a", "r1")], { receivedAt });
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "open",
			checking: false,
		});
		expect(p.alarmAt).toBeUndefined();
	});

	it("R2: a run opened by a list that waited keeps the runner's time", () => {
		const p = pair();
		list(p, "r1:1", [keyOf("a", "r1")], { receivedAt: p.now + offList });
		expect(runs(p.view()).get("a/r1")?.openedAt).toBe(p.now);
	});

	it("A: a runless list entry is its task's open run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("a")]);
		expect(shown(p.view())).toEqual(["a/r1"]);
		expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
		expect(p.alarmAt).toBeUndefined();
		list(p, "r1:1", [keyOf("a")]);
		expect(p.events).toBe(0);
		// A later run's end, whose start the ledger never saw, overtakes r1 too: a bare entry then
		// names no open run.
		task(p, "r1:1", keyOf("a", "r3"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
		list(p, "r1:1", [keyOf("a")]);
		expect(p.view().tasks).toMatchObject({ tag: "unknown", tasks: [] });
	});

	it("LI7: a later run's end from a retired runner is recorded and leaves the open run be", () => {
		const p = pair();
		p.started("r2:1");
		list(p, "r2:1", [keyOf("a", "r1")]);
		task(p, "r1:1", keyOf("a", "r2"), end("completed"));
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		expect(runs(p.view()).get("a/r2")?.outcome).toBe("completed");
		expect(shown(p.view())).toEqual(["a/r1"]);
	});

	it("B: a list and a start for one run merge, the last to say a fact winning", () => {
		const entry = {
			key: keyOf("a", "r1"),
			taskType: "local_agent",
			description: "listed",
			ambient: true,
		};
		for (const listFirst of [true, false]) {
			const p = pair();
			task(p, "r1:1", ...start("b", "r1"));
			if (listFirst) snapshot(p, "r1:1", [entry]);
			task(p, "r1:1", ...start("a", "r1", { parentTaskId: "b" }));
			if (!listFirst) snapshot(p, "r1:1", [entry]);
			expect(runs(p.view()).get("a/r1")).toMatchObject({
				state: "open",
				description: listFirst ? "a r1" : "listed",
				ambient: !listFirst,
				toolCallId: "call-a-r1",
				parent: keyOf("b", "r1"),
				checking: false,
			});
			snapshot(p, "r1:1", [{ ...entry, ambient: false }]);
			expect(runs(p.view()).get("a/r1")).toMatchObject({
				description: "listed",
				ambient: false,
			});
			snapshot(p, "r1:1", [{ ...entry, ambient: false }]);
			expect(p.events).toBe(0);
		}
	});

	it("C: repeated ends write nothing, and a bare end with no run writes nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1"));
		const done = end("completed");
		task(p, "r1:1", keyOf("a", "r1"), done);
		task(p, "r1:1", keyOf("b", "r1"), done);
		task(p, "r1:1", keyOf("a", "r1"), done);
		expect(p.events).toBe(0);
		task(p, "r1:1", keyOf("b", "r1"), done);
		expect(p.events).toBe(0);
		task(p, "r1:1", keyOf("c"), done);
		expect(p.events).toBe(0);
	});

	it("the pause clock: the ledger sums paused time, folds an open pause into the end, and takes the provider's total", () => {
		const p = pair();
		const paused = (taskId: string, value: boolean, pausedMs?: number) =>
			task(p, "r1:1", keyOf(taskId, "r1"), {
				tag: "updated",
				paused: value,
				...(pausedMs === undefined ? {} : { pausedMs }),
			});
		task(p, "r1:1", ...start("a", "r1"));
		paused("a", true);
		p.advance(5_000);
		paused("a", false);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			paused: false,
			pausedMs: 5_000,
		});
		paused("a", true);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			paused: true,
			pausedMs: 5_000,
			pausedAt: p.now,
		});
		p.advance(2_000);
		task(p, "r1:1", keyOf("a", "r1"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			paused: false,
			pausedMs: 7_000,
		});
		expect(runs(p.view()).get("a/r1")?.pausedAt).toBeUndefined();
		task(p, "r1:1", ...start("b", "r1"));
		paused("b", true);
		p.advance(1_000);
		paused("b", false, 4_200);
		expect(runs(p.view()).get("b/r1")?.pausedMs).toBe(4_200);
	});

	it("N18: a terminal task_updated keeps the provider's paused total and description through the translator", () => {
		const p = pair();
		const frame = (patch: Record<string, unknown>) => {
			const evidence = claudeTaskRunEvidence(
				decodeClaudeSDKMessage({
					type: "system",
					subtype: "task_updated",
					task_id: "a",
					run_id: "r1",
					patch,
					uuid: "00000000-0000-4000-8000-000000000001",
					session_id: "s",
				}) as SDKMessage,
			);
			assert(evidence !== undefined, "the frame is a run fact");
			task(p, "r1:1", evidence.key, evidence.event);
		};
		task(p, "r1:1", ...start("a", "r1"));
		frame({ status: "paused" });
		p.advance(5_000);
		frame({
			status: "completed",
			total_paused_ms: 9_000,
			description: "a, finished",
		});
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "completed",
			paused: false,
			pausedMs: 9_000,
			description: "a, finished",
		});
	});
});

const lostWithRun = { state: "ended", outcome: "lost", reason: "Run ended" };
const foreground = { backgrounded: false };
/** Launched by the main thread's own tool call, which waits for it. */
const byMain = { ...foreground, awaitedBy: "main" } as const;
/** Launched by another run, which waits for it. */
const under = (parentTaskId: string) =>
	({ ...foreground, awaitedBy: "parent", parentTaskId }) as const;

describe("[hyx7k.14] a list entry the ledger cannot name marks its runner", () => {
	const plain = keyOf("p");
	const lose = (p: Pair, runnerId = "r1") =>
		p.step({
			verb: "settle",
			settlement: { kind: "process_lost", runnerId, retiredAt: p.now },
		});
	let ends = 0;
	/** Ends the session; the entry a person is asked to confirm, or undefined when it needs none. */
	const endSession = (p: Pair) => {
		p.step({
			verb: "control",
			control: { kind: "end", commandId: `end-${++ends}`, deadlineAt: null },
		});
		return p.view().pendingConfirm?.snapshotEntry;
	};
	const answerConfirm = (p: Pair, snapshotEntry: number | undefined) => {
		assert(snapshotEntry !== undefined, "a confirm is asked for");
		return p.step({
			verb: "control",
			control: { kind: "confirm_escalation", snapshotEntry },
		});
	};
	const marked = { tag: "unknown", label: "r1:1", tasks: [] } as const;

	it("M1, M6, M7: it opens no run and reads unknown until a list without one; an empty list ends Unknown", () => {
		const p = pair();
		list(p, "r1:1", [plain]);
		expect(p.view()).toMatchObject({ tasks: marked, anythingMayAct: true });
		expect(p.view().taskRuns ?? []).toEqual([]);
		list(p, "r1:1", [plain]);
		expect(p.events).toBe(0);
		list(p, "r1:1", []);
		expect(p.view()).toMatchObject({
			tasks: { tag: "none" },
			anythingMayAct: false,
		});
		p.daemonStart(1_000);
		p.started("r1:1", true);
		expect(p.view().tasks).toEqual({ tag: "unknown", label: "r1:1" });
		list(p, "r1:1", []);
		expect(p.view().tasks).toEqual({ tag: "none" });
	});

	it("M2: an ambient one marks nothing", () => {
		const p = pair();
		snapshot(p, "r1:1", [
			{ key: plain, taskType: "monitor", description: "w", ambient: true },
		]);
		expect(p.view()).toMatchObject({
			tasks: { tag: "none" },
			anythingMayAct: false,
		});
	});

	it.each([
		"none",
		"a restart",
		"a reconnect's confirmation",
	])("M3, M5: a run its list omits ends lost after 60 s and the runner stays marked, with %s between", (between) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1"));
		list(p, "r1:1", [plain, keyOf("b", "r1")]);
		if (between === "a restart") p.restart();
		if (between === "a reconnect's confirmation") {
			p.advance(offList - 1);
			p.daemonStart(offList);
			p.started("r1:1", true);
			expect(p.view().tasks).toEqual({ tag: "unknown", label: "r1:1" });
			p.advance(offList);
			expect(runs(p.view()).get("a/r1")?.state).toBe("open");
			confirm(p, "r1:1");
		}
		expect(runs(p.view()).get("a/r1")?.checking).toBe(true);
		expect(runs(p.view()).get("b/r1")?.checking).toBe(false);
		p.advance(offList - 1);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		p.advance(1);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "lost",
			reason: "off list",
		});
		task(p, "r1:1", keyOf("b", "r1"), end("completed"));
		expect(p.view()).toMatchObject({ tasks: marked, anythingMayAct: true });
	});

	it("M4, M5: the mark goes with its query or its process, and only the current query's list sets it", () => {
		const p = pair();
		list(p, "r1:1", [plain]);
		p.observe("r1:2", { kind: "activity" });
		list(p, "r1:1", [plain]);
		expect(p.events).toBe(0);
		confirm(p, "r1:2");
		expect(p.view().tasks).toEqual({ tag: "none" });
		list(p, "r1:2", [plain]);
		expect(p.view().tasks).toMatchObject({ tag: "unknown", tasks: [] });
		lose(p);
		expect(p.view().tasks).toEqual({ tag: "none" });
		p.started("r2:1");
		expect(p.view().tasks).toEqual({ tag: "none" });
	});

	it("M8, M9: ending the session asks for a mark alone, and again once the mark has gone and come back", () => {
		const p = pair();
		list(p, "r1:1", [plain]);
		const asked = endSession(p);
		expect(p.view().pendingConfirm).toMatchObject({
			step: "end_session",
			tasks: marked,
		});
		task(p, "r1:1", ...start("a", "r1"));
		expect(answerConfirm(p, asked)).toMatchObject({ tag: "Rejected" });
		list(p, "r1:1", [keyOf("a", "r1")]);
		const named = p.view().pendingConfirm?.snapshotEntry;
		expect(p.view().pendingConfirm?.tasks.tag).toBe("live");
		list(p, "r1:1", [plain, keyOf("a", "r1")]);
		expect(answerConfirm(p, named)).toMatchObject({ tag: "Rejected" });
		expect(answerConfirm(p, p.view().pendingConfirm?.snapshotEntry).tag).toBe(
			"Accepted",
		);
	});

	it("M8: ending the session does not ask for a foreground run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { backgrounded: false }));
		expect(endSession(p)).toBeUndefined();
	});

	it("M8, M9: ending the session asks for a paused run, and a confirm from before it paused, resumed or ended asks again", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1"));
		let asked = endSession(p);
		for (const event of [
			update({ paused: true }),
			update({ paused: false }),
			end("completed"),
		]) {
			task(p, "r1:1", keyOf("a", "r1"), event);
			expect(answerConfirm(p, asked)).toMatchObject({ tag: "Rejected" });
			asked = p.view().pendingConfirm?.snapshotEntry;
		}
		task(p, "r1:1", keyOf("b", "r1"), update({ paused: true }));
		expect(p.view().pendingConfirm?.tasks).toMatchObject({
			tag: "live",
			tasks: [{ key: keyOf("b", "r1") }],
		});
	});

	it("M10: lost work names the background runs that ended with their process, and only those", () => {
		const p = pair();
		task(p, "r1:1", ...start("off", "r1"));
		list(p, "r1:1", []);
		p.advance(offList);
		task(p, "r1:1", ...start("fg", "r1", { backgrounded: false }));
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1"));
		list(p, "r1:1", [keyOf("a", "r1"), keyOf("b", "r1")]);
		expect(p.view().lostWork).toEqual([]);
		lose(p);
		lose(p);
		expect(p.view().lostWork).toMatchObject([
			{ tag: "known", label: "r1:1", tasks: [{ key: keyOf("a", "r1") }, {}] },
		]);
		p.restart();
		// Its real outcome still came: it was not lost.
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		expect(p.view().lostWork).toMatchObject([
			{ tag: "known", tasks: [{ key: keyOf("b", "r1") }] },
		]);
	});

	it.each([
		"marked",
		"Unknown",
	])("M10: a runner whose tasks were %s says once that work may be lost, whatever runs it named", (how) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("a", "r1"), ...(how === "marked" ? [plain] : [])]);
		if (how === "Unknown") p.started("r1:1", true);
		lose(p);
		lose(p);
		expect(p.view().lostWork).toEqual([{ tag: "unknown", label: "r1:1" }]);
	});

	it("M11: while marked, a run a person names stops, and all tasks do not", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [plain, keyOf("a", "r1")]);
		const stopTasks = (tasks: "all" | readonly TaskKey[]) =>
			p.step({ verb: "control", control: { kind: "stop_tasks", tasks } });
		expect(stopTasks("all").tag).toBe("Rejected");
		expect(stopTasks([plain]).tag).toBe("Rejected");
		const stopped = stopTasks([keyOf("a", "r1")]);
		assert(stopped.tag === "Accepted");
		expect(stopped.effects).toMatchObject([
			{ effect: { kind: "stop_task", key: keyOf("a", "r1") } },
		]);
	});

	it.each([
		{ held: false, unknown: "Unknown" },
		{ held: false, unknown: "marked" },
		{ held: true, unknown: "Unknown" },
	])("M12: a stop of a task (its run held: $held) may act while tasks are $unknown until it is known to be over", ({
		held,
		unknown,
	}) => {
		let state = decider.initialSessionLedgerState("s1", "claude");
		let sequence = 0;
		const step = (command: LedgerCommand) => {
			const decision = decider.decide(state, command, {
				now: 100,
				sequence: ++sequence,
				newId: () => `id-${sequence}`,
				policy: { settleMs: 7_000, probeMs: 10, nativeCommandMs: 30 },
			});
			assert(decision.tag === "Accepted");
			state = decision.events.reduce(decider.evolve, state);
		};
		const observe = (evidence: Unsolicited) =>
			step({
				verb: "observe",
				observation: {
					tag: "Unsolicited",
					label: "r1:1",
					eventId: `e${sequence}`,
					...evidence,
				},
			});
		const reattach = (reattached: boolean) =>
			step({
				verb: "settle",
				settlement: { kind: "process_started", label: "r1:1", reattached },
			});
		const key = keyOf("a", "r1");
		reattach(false);
		observe({ kind: "task_event", key, event: start("a", "r1")[1] });
		observe({ kind: "tasks_snapshot", tasks: listed([key]) });
		step({ verb: "control", control: { kind: "stop_tasks", tasks: [key] } });
		// The records of a build that kept no Task Runs hold the stop alone.
		if (!held) {
			const empty = decider.initialSessionLedgerState("s1", "claude");
			const kept = decider
				.eventChanges(decider.correctionTo(empty, state))
				.filter(({ kind }) => kind !== "taskRun");
			state = decider.evolve(empty, decider.recordsEvent(kept));
		}
		const stops = () =>
			decider
				.viewLedger(state)
				.live.filter(({ effect }) => effect.kind === "stop_task").length;
		if (unknown === "Unknown") reattach(true);
		else observe({ kind: "tasks_snapshot", tasks: listed([keyOf("a")]) });
		expect(stops()).toBe(1);
		if (held) observe({ kind: "task_event", key, event: end("stopped") });
		else observe({ kind: "tasks_snapshot", tasks: [] });
		expect(stops()).toBe(0);
	});
});

describe("[hyx7k.15] a foreground run ends with what waits for it", () => {
	it.each([
		{ interrupted: false, outcome: "lost" },
		{ interrupted: true, outcome: "stopped" },
	])("E1, E2, E3: the main thread's idle (interrupted: $interrupted) ends what it waits for $outcome, and nothing else", ({
		interrupted,
		outcome,
	}) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", byMain));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		// Moved to the background while the main thread waited.
		task(p, "r1:1", ...start("c", "r1", byMain));
		task(p, "r1:1", keyOf("c", "r1"), update({ backgrounded: true }));
		task(p, "r1:1", ...start("d", "r1", under("c")));
		// A workflow, and its agent's shell: no start says anybody waits.
		task(p, "r1:1", ...start("w", "r1", foreground));
		task(p, "r1:1", ...start("s", "r1", { ...foreground, parentTaskId: "w" }));
		idle(p, interrupted);
		for (const key of ["a/r1", "b/r1"])
			expect(runs(p.view()).get(key)).toMatchObject({
				state: "ended",
				outcome,
				reason: "Run ended",
			});
		for (const key of ["c/r1", "d/r1", "w/r1", "s/r1"])
			expect(runs(p.view()).get(key)?.state).toBe("open");
		// It never rejoins or leaves the list a Stop tasks acts on, so no confirm goes stale.
		expect(p.alarmAt).toBeUndefined();
	});

	it("E3: an unflagged workflow is on no list until one names it, so a list without it starts no alarm", () => {
		const p = pair();
		task(p, "r1:1", ...start("w", "r1", foreground));
		list(p, "r1:1", []);
		expect(p.alarmAt).toBeUndefined();
		list(p, "r1:1", [keyOf("w", "r1")]);
		list(p, "r1:1", []);
		expect(p.alarmAt).toBeDefined();
	});

	it.each([
		{ how: end("completed"), outcome: "lost" },
		{ how: end("failed"), outcome: "lost" },
		{ how: end("stopped"), outcome: "stopped" },
	] as const)("E3, E5: a foreground agent nested in a background one runs on past the idle, and ends $outcome when its parent ends $how.outcome", ({
		how,
		outcome,
	}) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		task(p, "r1:1", ...start("c", "r1", under("b")));
		task(p, "r1:1", ...start("d", "r1", { parentTaskId: "a" }));
		idle(p);
		for (const run of p.view().taskRuns ?? []) expect(run.state).toBe("open");
		task(p, "r1:1", keyOf("a", "r1"), how);
		for (const key of ["b/r1", "c/r1"])
			expect(runs(p.view()).get(key)).toMatchObject({
				state: "ended",
				outcome,
				reason: "Run ended",
			});
		// It was in the background itself.
		expect(runs(p.view()).get("d/r1")?.state).toBe("open");
	});

	it("E5: a foreground run ends with a parent lost off its list, and one that starts after its parent ended ends at once", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		list(p, "r1:1", []);
		p.advance(offList);
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
		expect(runs(p.view()).get("b/r1")).toMatchObject(lostWithRun);
		const late = start("c", "r1", under("a"));
		task(p, "r1:1", ...late);
		expect(runs(p.view()).get("c/r1")).toMatchObject(lostWithRun);
		task(p, "r1:1", ...late);
		expect(p.events).toBe(0);
		task(p, "r1:1", ...start("d", "r1", { parentTaskId: "a" }));
		expect(runs(p.view()).get("d/r1")?.state).toBe("open");
	});

	it("E4: no end of a Run or wake changes a Task Run, forced or not", () => {
		for (const how of ["completed", "error", "interrupted"] as const) {
			const p = pair();
			task(p, "r1:1", ...start("a", "r1", byMain));
			const before = p.view().taskRuns;
			const runId = requestRun(p, "A");
			dispatch(p, runId);
			terminal(p, runId, how);
			wake(p);
			wakeEnds(p, how);
			wake(p);
			stop(p, "stop", p.now + 5_000);
			p.advance(5_000);
			expect(p.view().active).toBeUndefined();
			expect(p.view().taskRuns).toEqual(before);
		}
	});

	it("E9: a foreground subagent the main thread resumed runs on though its first parent has ended, until the idle", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		task(p, "r1:1", keyOf("b", "r1"), end("completed"));
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		task(p, "r1:1", ...start("b", "r2", { ...byMain, parentTaskId: "a" }));
		expect(runs(p.view()).get("b/r2")?.state).toBe("open");
		idle(p);
		expect(runs(p.view()).get("b/r2")).toMatchObject(lostWithRun);
	});

	it("E9: a foreground subagent another agent resumed runs on when its first parent ends, until its own end", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		task(p, "r1:1", keyOf("b", "r1"), end("completed"));
		// It still names its first parent, not the agent that resumed it.
		task(p, "r1:1", ...start("b", "r2", under("a")));
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		idle(p);
		expect(runs(p.view()).get("b/r2")?.state).toBe("open");
		task(p, "r1:1", keyOf("b", "r2"), end("completed"));
		expect(runs(p.view()).get("b/r2")?.outcome).toBe("completed");
	});

	it("E10: the next idle ends a run whose own turn's idle never came, or came before its start", () => {
		const p = pair();
		wake(p);
		task(p, "r1:1", ...start("a", "r1", byMain));
		wakeEnds(p);
		wake(p);
		wakeEnds(p);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		idle(p);
		expect(runs(p.view()).get("a/r1")).toMatchObject(lostWithRun);
		task(p, "r1:1", ...start("b", "r1", byMain));
		expect(runs(p.view()).get("b/r1")?.state).toBe("open");
		idle(p);
		expect(runs(p.view()).get("b/r1")).toMatchObject(lostWithRun);
	});

	it("E10: a run whose first start did not say who waits ends at the idle after a start that does", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", foreground));
		idle(p);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		task(p, "r1:1", ...start("a", "r1", byMain));
		idle(p);
		expect(runs(p.view()).get("a/r1")).toMatchObject(lostWithRun);
	});

	it("E11: an idle with nothing to end is decided and writes nothing, and one runner's ends no other's runs", () => {
		const p = pair();
		expect(idle(p)).toMatchObject({ tag: "Accepted" });
		expect(p.events).toBe(0);
		task(p, "r1:1", ...start("a", "r1", byMain));
		idle(p, false, "r2:1");
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		// Codex starts only background runs, but its runner may say so too.
		expect(idle(pair("codex"))).toMatchObject({ tag: "Accepted" });
	});

	it("E12: an idle the runner sent before its query was replaced still ends that query's runs", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", byMain));
		p.started("r1:2", true);
		idle(p, true);
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("stopped");
	});

	it("E6: a late real outcome replaces lost, Run ended, and changes nothing a Stop ended", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", byMain));
		idle(p);
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		expect(runs(p.view()).get("a/r1")).toMatchObject({ outcome: "completed" });
		expect(runs(p.view()).get("a/r1")?.reason).toBeUndefined();
		task(p, "r1:1", ...start("b", "r1", byMain));
		idle(p, true);
		task(p, "r1:1", keyOf("b", "r1"), end("stopped"));
		expect(p.events).toBe(0);
		task(p, "r1:1", keyOf("b", "r1"), end("completed"));
		expect(runs(p.view()).get("b/r1")?.outcome).toBe("stopped");
	});

	it("E7: runs that name each other as parent end with the main thread's idle", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", byMain));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		task(p, "r1:1", ...start("a", "r1", under("b")));
		idle(p);
		for (const run of p.view().taskRuns ?? [])
			expect(run).toMatchObject(lostWithRun);
	});

	it("E8: the pause a run is in when the main thread goes idle counts", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", byMain));
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: true }));
		p.advance(3_000);
		idle(p);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			...lostWithRun,
			paused: false,
			pausedMs: 3_000,
		});
	});
});

describe("[hyx7k.12] Codex background commands: item ids carry no order", () => {
	/** Process 7's first command, and a later one whose item id sorts before it. */
	const first = keyOf("7", "call_z");
	const again = keyOf("7", "call_a");
	const command = (key: TaskKey, more: Parameters<typeof start>[2] = {}) =>
		start(key.taskId, key.runId, {
			taskType: "local_bash",
			description: "pnpm dev",
			cwd: "/repo",
			...more,
		});

	it.each<{ by: string; report: (p: Pair) => void }>([
		{ by: "a start", report: (p) => task(p, "r1:1", ...command(again)) },
		{ by: "a list", report: (p) => list(p, "r1:1", [again]) },
	])("C1: $by of a process id used again opens a new run, and the earlier one ends", ({
		report,
	}) => {
		const p = pair("codex");
		task(p, "r1:1", ...command(first));
		report(p);
		expect(runs(p.view()).get("7/call_a")?.state).toBe("open");
		expect(runs(p.view()).get("7/call_z")).toMatchObject({
			outcome: "lost",
			reason: "off list",
		});
	});

	it("C1: a process id used again after its first run ended leaves that outcome alone", () => {
		const p = pair("codex");
		task(p, "r1:1", ...command(first));
		task(p, "r1:1", first, end("failed"));
		task(p, "r1:1", ...command(again));
		task(p, "r1:1", again, end("completed"));
		expect(p.view().taskRuns).toMatchObject([
			{ key: first, outcome: "failed" },
			{ key: again, outcome: "completed" },
		]);
	});

	it("C1: an end alone records its run, and ends the earlier one still open", () => {
		const p = pair("codex");
		task(p, "r1:1", ...command(first));
		task(p, "r1:1", again, end("completed"));
		expect(p.view().taskRuns).toMatchObject([
			{ key: first, outcome: "lost", reason: "off list" },
			{ key: again, outcome: "completed" },
		]);
	});

	it("C2: a frame without a run id names the task's latest run", () => {
		const p = pair("codex");
		task(p, "r1:1", ...command(first));
		task(p, "r1:1", ...command(again));
		task(p, "r1:1", keyOf("7"), end("completed"));
		expect(runs(p.view()).get("7/call_a")?.outcome).toBe("completed");
		expect(runs(p.view()).get("7/call_z")?.outcome).toBe("lost");
	});

	it("C3: a list naming two new runs of one task opens them as listed", () => {
		const p = pair("codex");
		list(p, "r1:1", [first, again]);
		expect(p.view().taskRuns).toMatchObject([
			{ key: first, state: "ended" },
			{ key: again, state: "open" },
		]);
	});

	it.each([
		"claude",
		"codex",
	] as const)("C5: a %s run keeps the directory its first start named", (provider) => {
		const p = pair(provider);
		task(p, "r1:1", ...command(first));
		task(p, "r1:1", ...command(first, { cwd: "/elsewhere" }));
		list(p, "r1:1", [first]);
		p.restart();
		expect(runs(p.view()).get("7/call_z")?.cwd).toBe("/repo");
	});

	it("C5: a run whose start names no directory has none", () => {
		const p = pair("codex");
		list(p, "r1:1", [first]);
		expect(runs(p.view()).get("7/call_z")).not.toHaveProperty("cwd");
	});

	it.each([
		{ order: "before", listFirst: false },
		{ order: "after", listFirst: true },
	])("C6: an end $order the list that omits its command ends the run once, by its outcome", ({
		listFirst,
	}) => {
		const p = pair("codex");
		task(p, "r1:1", ...command(first));
		list(p, "r1:1", [first]);
		if (listFirst) {
			list(p, "r1:1", []);
			expect(runs(p.view()).get("7/call_z")?.checking).toBe(true);
			p.advance(30_000);
		}
		task(p, "r1:1", first, end("completed"));
		if (!listFirst) list(p, "r1:1", []);
		p.advance(offList + 1);
		expect(runs(p.view()).get("7/call_z")).toMatchObject({
			state: "ended",
			checking: false,
			outcome: "completed",
		});
		expect(p.alarmAt).toBeUndefined();
	});

	it("C7: a Claude start below its task's latest run is still late", () => {
		const p = pair();
		task(p, "r1:1", ...command(first));
		task(p, "r1:1", ...command(again));
		expect([...runs(p.view()).keys()]).toEqual(["7/call_z"]);
	});
});

// ---------------------------------------------------------------------------------------------
// Generated traces: what the provider says is repeated, missing, late and out of order, with and
// without run ids. The runner delivers every fact once and in order (8.3), so no trace delivers one
// twice. Mixed in are confirmations, alarms, replaced queries, reattaches, a fresh process, daemon
// restarts, and daemon starts whose alarms, due while it was down, come before the runner's reattach.

const tasks = ["a", "b"] as const;
const runIds = ["r1", "r2", "r3"] as const;
type Frame =
	| {
			readonly t: "start";
			readonly task: string;
			readonly run?: string | undefined;
			readonly bg: boolean;
			readonly cwd?: string;
			readonly parent?: string;
			readonly awaitedBy?: "main" | "parent" | undefined;
	  }
	| {
			readonly t: "update";
			readonly task: string;
			readonly run?: string | undefined;
			readonly patch: Extract<TaskRunEvent, { tag: "updated" }>;
	  }
	| {
			readonly t: "end";
			readonly task: string;
			readonly run?: string | undefined;
			readonly outcome: "completed" | "failed" | "stopped";
	  }
	| {
			readonly t: "list";
			readonly keys: readonly TaskKey[];
			readonly named?: string;
			readonly ambient?: (key: TaskKey) => boolean;
			/** How long it waited at the runner before the daemon received it. */
			readonly waited?: number;
	  };
type Action =
	| Frame
	| { readonly t: "older"; readonly frame: Frame }
	| {
			readonly t: "raise" | "reattach" | "reconnect" | "fresh" | "restart";
	  }
	/** The provider says an earlier frame twice more; counted back from the latest. */
	| { readonly t: "repeat"; readonly back: number }
	/** The host confirms, at the current query or an earlier one. */
	| { readonly t: "confirm"; readonly older: boolean }
	/** The main Run: a turn the provider starts, an input's, a Stop, and its end. */
	| { readonly t: "wake" | "input" | "stop" }
	| { readonly t: "turnEnd"; readonly outcome: TurnOutcome }
	/** The main thread waits for nothing more, said at the current query or an earlier one. */
	| {
			readonly t: "idle";
			readonly interrupted: boolean;
			readonly older: boolean;
	  }
	/** `down`: the daemon stops, `ms` pass, and it starts with its runner yet to reattach. */
	| { readonly t: "wait" | "down"; readonly ms: number };

const taskArb = fc.constantFrom(...tasks);
const runArb = fc.option(fc.constantFrom(...runIds), {
	nil: undefined,
	freq: 6,
});
const nameArb = fc.constantFrom("name 1", "name 2", "name 3");
const turnOutcomes = ["completed", "error", "interrupted"] as const;
const frameArb: fc.Arbitrary<Frame> = fc.oneof(
	{
		weight: 4,
		arbitrary: fc.record(
			{
				t: fc.constant("start" as const),
				task: taskArb,
				run: runArb,
				bg: fc.boolean(),
				cwd: fc.constantFrom("/one", "/two"),
				parent: taskArb,
				awaitedBy: fc.constantFrom("main", "main", "parent", undefined),
			},
			{ requiredKeys: ["t", "task", "bg"] },
		),
	},
	{
		weight: 3,
		arbitrary: fc.record({
			t: fc.constant("update" as const),
			task: taskArb,
			run: runArb,
			patch: fc.oneof(
				fc.constantFrom<Extract<TaskRunEvent, { tag: "updated" }>>(
					{ tag: "updated", paused: true },
					{ tag: "updated", paused: false },
					{ tag: "updated", backgrounded: true },
				),
				nameArb.map((description) => ({
					tag: "updated" as const,
					description,
				})),
				// A provider that dates its pauses sends their total with the flag.
				fc
					.tuple(fc.boolean(), fc.constantFrom(0, 700, 5_000))
					.map(([paused, pausedMs]) => ({
						tag: "updated" as const,
						paused,
						pausedMs,
					})),
			),
		}),
	},
	{
		weight: 3,
		arbitrary: fc.record({
			t: fc.constant("end" as const),
			task: taskArb,
			run: runArb,
			outcome: fc.constantFrom("completed", "failed", "stopped" as const),
		}),
	},
	{
		weight: 3,
		arbitrary: fc.record(
			{
				t: fc.constant("list" as const),
				keys: fc.subarray([
					keyOf("p"),
					...tasks.map((taskId) => keyOf(taskId)),
					...tasks.flatMap((taskId) =>
						runIds.map((runId) => keyOf(taskId, runId)),
					),
				]),
				named: nameArb,
				ambient: fc.func(fc.boolean()),
				waited: fc.constantFrom(1_000, offList * 3),
			},
			{ requiredKeys: ["t", "keys"] },
		),
	},
);
const actionArb: fc.Arbitrary<Action> = fc.oneof(
	{ weight: 12, arbitrary: frameArb },
	{
		weight: 2,
		arbitrary: frameArb.map((frame) => ({ t: "older" as const, frame })),
	},
	{
		weight: 3,
		arbitrary: fc.constantFrom(1_000, 30_000, offList + 1).map((ms) => ({
			t: "wait" as const,
			ms,
		})),
	},
	{
		weight: 2,
		arbitrary: fc.constantFrom(1_000, offList + 1).map((ms) => ({
			t: "down" as const,
			ms,
		})),
	},
	{
		weight: 4,
		arbitrary: fc.constantFrom(
			{ t: "raise" as const },
			{ t: "reattach" as const },
			{ t: "reconnect" as const },
			{ t: "fresh" as const },
			{ t: "restart" as const },
		),
	},
	{
		weight: 4,
		arbitrary: fc.constantFrom(
			{ t: "wake" as const },
			{ t: "input" as const },
			{ t: "stop" as const },
			...turnOutcomes.map((outcome) => ({ t: "turnEnd" as const, outcome })),
		),
	},
	{
		weight: 3,
		arbitrary: fc.record({
			t: fc.constant("idle" as const),
			interrupted: fc.boolean(),
			older: fc.nat(4).map((n) => n === 0),
		}),
	},
	{
		weight: 6,
		arbitrary: fc
			.oneof(fc.constant(0), fc.nat(12))
			.map((back) => ({ t: "repeat" as const, back })),
	},
	{
		weight: 3,
		arbitrary: fc.boolean().map((older) => ({ t: "confirm" as const, older })),
	},
);

/** A whole turn: its runs, then its idle and its end, with a Stop first or an input waiting behind. */
const turnArb: fc.Arbitrary<Action[]> = fc
	.tuple(
		fc.constantFrom({ t: "wake" as const }, { t: "input" as const }),
		fc.array(actionArb, { maxLength: 5 }),
		fc.subarray([{ t: "input" as const }, { t: "stop" as const }]),
		fc.constantFrom(...turnOutcomes),
	)
	.map(([begin, during, before, outcome]) => [
		begin,
		...during,
		...before,
		{ t: "idle", interrupted: outcome === "interrupted", older: false },
		{ t: "turnEnd", outcome },
	]);
const traceArb = fc
	.array(
		fc.oneof(
			{ weight: 6, arbitrary: actionArb.map((action) => [action]) },
			{ weight: 1, arbitrary: turnArb },
		),
		{ maxLength: 40 },
	)
	.map((parts) => parts.flat());

const evidenceOf = (frame: Frame, now: number): Unsolicited => {
	switch (frame.t) {
		case "start": {
			const [key, event] = start(frame.task, frame.run, {
				backgrounded: frame.bg,
				...(frame.cwd === undefined ? {} : { cwd: frame.cwd }),
				...(frame.parent === undefined || frame.parent === frame.task
					? {}
					: { parentTaskId: frame.parent }),
				...(frame.awaitedBy === undefined
					? {}
					: { awaitedBy: frame.awaitedBy }),
			});
			return { kind: "task_event", key, event };
		}
		case "update":
			return {
				kind: "task_event",
				key: keyOf(frame.task, frame.run),
				event: frame.patch,
			};
		case "end":
			return {
				kind: "task_event",
				key: keyOf(frame.task, frame.run),
				event: { tag: "ended", outcome: frame.outcome },
			};
		case "list":
			return {
				kind: "tasks_snapshot",
				tasks: listed(frame.keys).map((entry) => ({
					...entry,
					description: frame.named ?? entry.description,
					ambient: frame.ambient?.(entry.key) ?? entry.ambient,
				})),
				...(frame.waited === undefined
					? {}
					: { receivedAt: now + frame.waited }),
			};
	}
};

/** Whether run `a` of a task came before run `b`: by Claude's run ids, by Codex's open order. */
const cameBefore = (
	provider: TaskProvider,
	held: ReadonlyMap<string, LedgerTaskRun>,
	a: TaskKey,
	b: TaskKey,
) => {
	if (provider === "claude") return (a.runId ?? "") < (b.runId ?? "");
	const opened = [...held.keys()];
	return opened.indexOf(id(a)) < opened.indexOf(id(b));
};

/** What a start first said waits for each run, by its key. */
type Waits = ReadonlyMap<string, "main" | "parent">;

/** E1-E5, E7, E9: which open runs a step may and must end with what waits for them, and how. */
function checkRunEnds(
	before: ReadonlyMap<string, LedgerTaskRun>,
	after: ReadonlyMap<string, LedgerTaskRun>,
	{
		provider,
		idle,
		waits,
	}: {
		readonly provider: TaskProvider;
		readonly idle?: { readonly interrupted: boolean };
		readonly waits: Waits;
	},
) {
	for (const [key, run] of after) {
		const parent = run.parent && after.get(id(run.parent));
		const waiter = run.backgrounded ? undefined : waits.get(key);
		const resumed = [...after.values()].some(
			(held) =>
				held.key.taskId === run.key.taskId &&
				cameBefore(provider, after, held.key, run.key),
		);
		const withParent =
			waiter === "parent" && !resumed && parent?.state === "ended";
		const withMain = waiter === "main" && idle !== undefined;
		if (run.state === "open") {
			assert(!withParent, `E5: ${key} outlived the run that waits for it`);
			assert(!withMain, `E1: ${key} outlived the main thread's idle`);
			continue;
		}
		if (before.get(key)?.state === "ended") continue;
		if (run.reason !== "Run ended") continue;
		assert(withParent || withMain, `E3, E4, E9: ${key} ended with no cause`);
		const stopped = withMain ? idle.interrupted : parent?.outcome === "stopped";
		assert.equal(
			run.outcome,
			stopped ? "stopped" : "lost",
			`E2: ${key}'s outcome`,
		);
	}
}

/** Checks every generated step: F2, F3, F6, F9, N1, N2, N4, N5, N7, N8, N19, E1-E5, E7, E9. */
function checkStep(
	before: ReadonlyMap<string, LedgerTaskRun>,
	view: LedgerView,
	context: {
		readonly provider: TaskProvider;
		/** The step was an alarm, and whether the trace held the runner's list Unknown before it. */
		readonly alarm?: { readonly unknown: boolean };
		readonly frame?: Frame;
		/** The step was the main thread's idle at a runner whose runs these are. */
		readonly idle?: { readonly interrupted: boolean };
		readonly waits: Waits;
		/** What the trace holds the current runner's tasks to be, after the step (hyx7k.14). */
		readonly unknown: boolean;
		readonly marked: boolean;
		/** The daemon started, and the runner has yet to reattach. */
		readonly detached: boolean;
	},
) {
	const after = runs(view);
	checkRunEnds(before, after, context);
	for (const [key, run] of before) {
		const now = after.get(key);
		assert(now, `${key} never leaves the ledger`);
		if (run.state === "ended")
			assert.equal(now.state, "ended", `F2: ${key} reopened`);
		if (run.outcome !== undefined && realOutcomes.has(run.outcome))
			assert.equal(now.outcome, run.outcome, `F3: ${key}'s outcome changed`);
		if (
			run.state === "open" &&
			now.outcome === "lost" &&
			now.reason === "off list"
		) {
			// N19: the step opened a later run of its task.
			const overtaken = [...after].some(
				([other, { key: later }]) =>
					!before.has(other) &&
					later.taskId === run.key.taskId &&
					cameBefore(context.provider, after, run.key, later),
			);
			if (overtaken) continue;
			assert(context.alarm, `N9: ${key} ended off list outside an alarm`);
			assert(!context.alarm.unknown, `F9: ${key} ended off list while Unknown`);
			assert(!run.paused, `N5: paused ${key} ended off list`);
		}
	}
	for (const [key, run] of after) {
		if (run.outcome === "lost")
			assert(reasons.has(run.reason ?? ""), `F6: ${key} lost without a reason`);
		if (!before.has(key)) {
			assert(run.key.runId !== undefined, `N1: ${key} opened without run_id`);
			assert(context.frame?.t !== "update", `N4: an update opened ${key}`);
			const later = [...before.values()].some(
				(held) =>
					held.key.taskId === run.key.taskId &&
					cameBefore(context.provider, after, run.key, held.key),
			);
			assert(!later || run.state === "ended", `N2: late ${key} opened`);
		}
	}
	const open = [...after.values()].filter(({ state }) => state === "open");
	assert.equal(
		new Set(open.map(({ key }) => key.taskId)).size,
		open.length,
		"N19: two runs of one task are open",
	);
	// S4: a daemon start leaves a list with no off-list alarm Known until its runner reattaches.
	assert.equal(
		view.tasks.tag === "unknown",
		context.marked ||
			(context.detached ? view.tasks.tag === "unknown" : context.unknown),
		"M1, M4, M5: the runner reads unknown while its tasks are Unknown or its list is marked",
	);
	const shown = view.tasks.tag === "none" ? [] : (view.tasks.tasks ?? []);
	const ids = shown.map(({ key }) => id(key));
	assert.equal(new Set(ids).size, ids.length, "N8: a task shows twice");
	assert(
		shown.every(({ key }) => key.runId !== undefined),
		"N8: a list entry that names no run shows as a task",
	);
}

function runTrace(provider: TaskProvider, actions: readonly Action[]) {
	const p = pair(provider);
	let runner = 1;
	let querySeq = 1;
	let unknown = false;
	/** hyx7k.14: the current query's last list had an entry naming no open run, not ambient. */
	let marked = false;
	/** The daemon started and the runner has yet to reattach, which precedes anything it says. */
	let detached = false;
	const said: Frame[] = [];
	/** The main Run whose turn is running, and an input's Run waiting for it to end. */
	let turn:
		| {
				readonly runId: string;
				readonly end: (how: TurnOutcome) => void;
		  }
		| undefined;
	let queued: string | undefined;
	const waits = new Map<string, "main" | "parent">();
	let inputs = 0;
	const runInput = (runId: string) => {
		dispatch(p, runId, `r${runner}`);
		turn = {
			runId,
			end: (how) => terminal(p, runId, how),
		};
	};
	const labelNow = () => `r${runner}:${querySeq}`;
	const reconnect = () => {
		// D: a daemon restart reconnecting to the live process at the same label.
		detached = false;
		unknown = true;
		p.started(labelNow(), true);
	};
	/** The actions no reattach need precede: the runner says nothing in them, or they are its start. */
	const unattached = new Set<Action["t"]>([
		"wait",
		"down",
		"restart",
		"fresh",
		"reattach",
		"reconnect",
	]);
	const olderLabel = () =>
		querySeq > 1
			? `r${runner}:${querySeq - 1}`
			: runner > 1
				? "r1:1"
				: undefined;
	const current = (evidence: Unsolicited) => {
		p.observe(labelNow(), evidence);
		if (evidence.kind !== "tasks_snapshot") return;
		unknown = false;
		const open = [...runs(p.view()).values()].flatMap(({ key, state }) =>
			state === "open" ? [key.taskId] : [],
		);
		marked = evidence.tasks.some(
			({ key, ambient }) =>
				key.runId === undefined && !ambient && !open.includes(key.taskId),
		);
	};
	/** The step just taken, again: it writes and changes nothing. */
	const silent = (again: () => void, why: string) => {
		const view = p.view();
		again();
		assert.equal(p.events, 0, `${why} wrote events`);
		assert.deepEqual(p.view(), view, `${why} changed the view`);
	};
	for (const action of actions) {
		const before = runs(p.view());
		if (detached && !unattached.has(action.t)) reconnect();
		const wasUnknown = unknown;
		const running = turn;
		const endedBefore = p.endedRuns.length;
		let frame: Frame | undefined;
		let idled: { readonly interrupted: boolean } | undefined;
		switch (action.t) {
			case "raise":
				querySeq++;
				unknown = true;
				marked = false;
				p.observe(labelNow(), { kind: "activity" });
				break;
			case "reattach":
				querySeq++;
				marked = false;
				reconnect();
				break;
			case "reconnect":
				reconnect();
				break;
			case "fresh":
				if (runner > 1) continue;
				runner = 2;
				querySeq = 1;
				unknown = false;
				marked = false;
				detached = false;
				p.started(labelNow());
				for (const run of p.view().taskRuns ?? [])
					assert.notEqual(run.state, "open", `N7: ${id(run.key)} stayed open`);
				break;
			case "restart":
				p.restart();
				break;
			case "wait":
				p.advance(action.ms);
				break;
			case "down":
				detached = true;
				unknown = true;
				p.daemonStart(action.ms);
				break;
			case "wake": {
				if (p.view().active !== undefined) continue;
				const label = labelNow();
				wake(p, label);
				const active = p.view().active;
				assert(active, "a turn nobody asked for is a wake Run");
				turn = {
					runId: active.runId,
					end: (how) => wakeEnds(p, how, label),
				};
				break;
			}
			case "input": {
				if (queued !== undefined || p.view().active?.origin === "input")
					continue;
				const runId = requestRun(p, `input-${++inputs}`);
				if (turn === undefined) runInput(runId);
				else queued = runId;
				break;
			}
			case "stop":
				if (turn === undefined) continue;
				stop(p, `stop-${p.endedRuns.length}-${turn.runId}`);
				break;
			case "turnEnd":
				if (queued !== undefined && action.outcome === "error")
					// E4: main refuses the waiting input; the running turn goes on.
					terminal(p, queued, "error");
				else if (turn === undefined) continue;
				else turn.end(action.outcome);
				break;
			case "idle": {
				const label = action.older ? olderLabel() : labelNow();
				if (label === undefined) continue;
				idle(p, action.interrupted, label);
				if (label.startsWith(`r${runner}:`)) idled = action;
				silent(() => idle(p, action.interrupted, label), "E11: an idle");
				break;
			}
			case "repeat": {
				frame = said.at(-1 - (action.back % said.length));
				if (frame === undefined) continue;
				const again = evidenceOf(frame, p.now);
				current(again);
				silent(() => p.observe(labelNow(), again), "F4, F5: a repeat");
				break;
			}
			case "confirm": {
				const label = action.older ? olderLabel() : labelNow();
				if (label === undefined) continue;
				if (action.older || !unknown)
					silent(() => confirm(p, label), "P5: a confirmation");
				else {
					const facts = factsOf(p.view());
					confirm(p, label);
					unknown = false;
					assert.deepEqual(
						factsOf(p.view()),
						facts,
						"P5: a confirmation changed a run",
					);
				}
				break;
			}
			case "older": {
				const label = olderLabel();
				if (label === undefined) continue;
				frame = action.frame;
				p.observe(label, evidenceOf(frame, p.now));
				said.push(frame);
				break;
			}
			default:
				frame = action;
				current(evidenceOf(frame, p.now));
				said.push(frame);
		}
		const ended = p.endedRuns.slice(endedBefore);
		const turnEnd = ended.find(({ runId }) => runId === running?.runId);
		// The first start to say so stands; a retired runner's says nothing.
		if (
			frame?.t === "start" &&
			frame.awaitedBy !== undefined &&
			(action.t !== "older" || querySeq > 1)
		) {
			const key = id(keyOf(frame.task, frame.run));
			if (!waits.has(key)) waits.set(key, frame.awaitedBy);
		}
		checkStep(before, p.view(), {
			provider,
			waits,
			unknown,
			marked,
			detached,
			...(idled === undefined ? {} : { idle: idled }),
			...(action.t === "wait" ? { alarm: { unknown: wasUnknown } } : {}),
			// S1: its alarms fire before the runner lists again.
			...(action.t === "down" ? { alarm: { unknown: true } } : {}),
			...(frame === undefined ? {} : { frame }),
		});
		if (turnEnd !== undefined) turn = undefined;
		if (queued !== undefined && ended.some(({ runId }) => runId === queued))
			queued = undefined;
		if (turn === undefined && queued !== undefined) {
			runInput(queued);
			queued = undefined;
		}
	}
}

/** Every fact of every run but its off-list check, which a list that settles Unknown restarts. */
const factsOf = (view: LedgerView) =>
	(view.taskRuns ?? []).map(({ checking: _checking, ...facts }) => facts);

describe.each([
	"claude",
	"codex",
] as const)("[hyx7k.4, hyx7k.12] %s Task Runs: generated evidence agrees with the oracle and keeps F2-F9", (provider) => {
	it("holds over repeated, missing, late and out-of-order reports, confirmations, alarms, main Runs, Stops, raises, reattaches, same-label reconnects, restarts and daemon starts", () => {
		fc.assert(
			fc.property(traceArb, (actions) => {
				runTrace(provider, actions);
			}),
			{ numRuns: 300 },
		);
	});
});

describe.each([
	"claude",
	"codex",
] as const)("[hyx7k.4, hyx7k.12] F12: the order %s reports in changes no run's final outcome", (provider) => {
	/** A task's runs, in the order they open: Codex's item ids sort the other way here. */
	const openOrder = provider === "claude" ? runIds : [...runIds].reverse();
	/** A bare frame leaves its run's id out. */
	type Beat =
		| { readonly t: "told"; readonly frame: Frame; readonly bare: boolean }
		| { readonly t: "wait" };
	/**
	 * Each run's own frames (a start, maybe a pause, a resume and a rename, then maybe its outcome:
	 * without one its task's last run stays open and an earlier one is overtaken), some without their run id; lists naming each task's latest
	 * started run or else its first planned one; and waits past the off-list grace.
	 */
	const planArb = fc
		.tuple(
			fc.subarray(
				tasks.flatMap((taskId) =>
					openOrder.map((runId) => keyOf(taskId, runId)),
				),
				{ minLength: 1 },
			),
			fc.func(fc.constantFrom("completed", "failed", "stopped", "open")),
			fc.func(fc.subarray(["pause", "resume", "rename"] as const)),
			fc.func(fc.boolean()),
			fc.array(fc.nat(100), { maxLength: 4 }),
			fc.array(fc.nat(100), { maxLength: 3 }),
		)
		.map(([keys, outcomeOf, updatesOf, bareOf, listCuts, waitCuts]) => {
			const own = (taskId: string) =>
				keys.filter((key) => key.taskId === taskId);
			const plan = keys.map((key) => {
				const drawn = outcomeOf(id(key));
				const outcome =
					drawn === "open" && own(key.taskId).at(-1) !== key ? "lost" : drawn;
				const named = { task: key.taskId, run: key.runId };
				const patches = {
					pause: update({ paused: true }),
					resume: update({ paused: false }),
					rename: update({ description: `renamed ${id(key)}` }),
				};
				const frames: Frame[] = [
					{ t: "start", ...named, bg: true },
					...updatesOf(id(key)).map(
						(name): Frame => ({ t: "update", ...named, patch: patches[name] }),
					),
				];
				if (outcome !== "open" && outcome !== "lost")
					frames.push({ t: "end", ...named, outcome });
				return { key, outcome, frames };
			});
			const flat = plan.flatMap(({ frames }) => frames);
			const listAt = (cut: number): Frame => {
				const started = flat
					.slice(0, cut)
					.flatMap((frame) =>
						frame.t === "start" ? [keyOf(frame.task, frame.run)] : [],
					);
				return {
					t: "list",
					keys: tasks.flatMap((taskId) => {
						const named =
							started.filter((key) => key.taskId === taskId).at(-1) ??
							own(taskId)[0];
						return named === undefined ? [] : [named];
					}),
				};
			};
			const at = (cut: number) => cut % (flat.length + 1);
			const beats = [...flat, undefined].flatMap((frame, index): Beat[] => [
				...listCuts
					.filter((cut) => at(cut) === index)
					.map(() => ({
						t: "told" as const,
						frame: listAt(index),
						bare: false,
					})),
				...waitCuts
					.filter((cut) => at(cut) === index)
					.map(() => ({ t: "wait" as const })),
				...(frame === undefined
					? []
					: [
							{
								t: "told" as const,
								frame,
								bare: frame.t !== "start" && bareOf(index),
							},
						]),
			]);
			return { plan, beats };
		});
	const about = (frame: Frame): readonly TaskKey[] =>
		frame.t === "list" ? frame.keys : [keyOf(frame.task, frame.run)];
	/**
	 * A shuffle that keeps causality, by the plan's order: a run id does not exist before its task's earlier runs
	 * started, so neither its frames nor a list naming it come first. A bare frame comes while its
	 * run is its task's latest: at any other time it says something about another run.
	 */
	const causal = (
		plan: readonly { key: TaskKey }[],
		beats: readonly Beat[],
		order: readonly number[],
	): Beat[] => {
		const pending = beats
			.map((beat, index) => ({
				beat,
				rank: order[index % order.length] ?? 0,
			}))
			.sort((a, b) => a.rank - b.rank)
			.map(({ beat }) => beat);
		const startedRuns = new Set<string>();
		const place = (key: TaskKey) =>
			plan.findIndex(({ key: planned }) => id(planned) === id(key));
		const ready = (beat: Beat) =>
			beat.t === "wait" ||
			about(beat.frame).every(
				(key) =>
					plan.every(
						({ key: other }) =>
							other.taskId !== key.taskId ||
							startedRuns.has(id(other)) ||
							(beat.bare
								? place(other) > place(key)
								: place(other) >= place(key)),
					) &&
					!pending.some(
						(waiting) =>
							waiting.t === "told" &&
							waiting.bare &&
							about(waiting.frame).some(
								(bare) =>
									bare.taskId === key.taskId && place(bare) < place(key),
							),
					),
			);
		const out: Beat[] = [];
		while (pending.length > 0) {
			const [beat] = pending.splice(pending.findIndex(ready), 1);
			assert(beat);
			if (beat.t === "told" && beat.frame.t === "start")
				startedRuns.add(id(keyOf(beat.frame.task, beat.frame.run)));
			out.push(beat);
		}
		return out;
	};
	const finalRuns = (beats: readonly Beat[]) => {
		const p = pair(provider);
		for (const beat of beats) {
			if (beat.t === "wait") {
				p.advance(offList + 1);
				continue;
			}
			const { frame, bare } = beat;
			p.observe(
				"r1:1",
				evidenceOf(
					bare && frame.t !== "list" ? { ...frame, run: undefined } : frame,
					p.now,
				),
			);
		}
		return runs(p.view());
	};
	// test-waits-allow timeout-override: 300 pairs of whole histories: 2s alone, past 10s in a commit hook's unit run on a loaded host, so 60s.
	it("holds for every causal shuffle, lists, frames without a run id and alarms included", () => {
		fc.assert(
			fc.property(
				planArb,
				fc.array(fc.nat(100), { minLength: 1, maxLength: 30 }),
				({ plan, beats }, order) => {
					const inOrder = finalRuns(beats);
					const shuffled = finalRuns(causal(plan, beats, order));
					for (const { key, outcome } of plan) {
						if (outcome === "open") {
							expect(inOrder.get(id(key))).toMatchObject({
								state: "open",
								checking: false,
							});
							continue;
						}
						for (const held of [inOrder, shuffled]) {
							const run = held.get(id(key));
							expect(run).toMatchObject({ state: "ended", outcome });
							expect(run?.reason).toBe(
								outcome === "lost" ? "off list" : undefined,
							);
						}
					}
					expect([...shuffled.keys()].sort()).toEqual(
						[...inOrder.keys()].sort(),
					);
				},
			),
			{ numRuns: 300 },
		);
	}, 60_000);
});
