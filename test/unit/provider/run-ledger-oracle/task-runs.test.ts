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
 * - N8  a task shows in both the snapshot set and the Task Runs (keys repeat in the task view).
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
 * - P4  a bare list entry handed to the run that starts after it overwrites that start.
 * - P5  a confirmation changes a Known list, counts from an earlier query, drops the list the ledger
 *       holds, or leaves a check its old deadline.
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
 * conduit-test-hyx7k.15: a run in the foreground ends with what launched it. Written before the code:
 * - E1  a foreground run stays open when the main Run that launched it ends, however it ends.
 * - E2  its outcome is wrong: a Stop ends it stopped, any other end loses it, both "Run ended".
 * - E3  a background run, or a foreground run anywhere under one, ends with the main Run.
 * - E4  a Run whose turn never ran (queued, refused, or a steer still pending) ends another's runs.
 * - E5  a foreground run outlives the run that launched it, however deep, or starts under one that
 *       has ended and stays open.
 * - E6  a late real outcome does not replace lost "Run ended", or changes a run the Stop ended.
 * - E7  runs naming each other as parent never settle, or loop.
 * - E8  ending a paused run this way loses its paused time.
 * - E9  one Run's end ends the runs another Run's turn launched, when both are open at once.
 * - E10 a start that arrives after the ledger gave up on its Run stays open, with no alarm.
 * - E11 a start no Run's turn launched ends with a Run that has nothing to do with it.
 * - E12 a run launched in a wake turn that has no Run of its own never ends.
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
function pair(provider: "claude" | "codex" = "claude") {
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
type TurnOutcome = "completed" | "error" | "interrupted";
/** A turn the provider starts itself: a wake Run with no input. */
let turns = 0;
/** The provider starts a turn itself, which its runner names. */
const wake = (p: Pair, label = "r1:1") => {
	const turnId = `turn-${++turns}`;
	p.observe(label, { kind: "turn_started", turnId });
	return { turnId };
};
/** A Stop's end reports no result. */
const wakeEnds = (
	p: Pair,
	outcome: TurnOutcome = "completed",
	label = "r1:1",
) => {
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

	it("a run that starts after its bare list entry takes the entry's facts, then its start's win", () => {
		const p = pair();
		snapshot(p, "r1:1", [
			{
				key: keyOf("a"),
				taskType: "local_bash",
				subagentType: "Explore",
				description: "listed",
				ambient: true,
			},
		]);
		task(p, "r1:1", ...start("a", "r1", { backgrounded: false }));
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			description: "a r1",
			taskType: "local_agent",
			ambient: false,
			backgrounded: true,
		});
		const tasks = p.view().tasks;
		assert(tasks.tag === "live");
		expect(tasks.tasks).toMatchObject([{ subagentType: "Explore" }]);
	});

	it("a confirmation says the list the ledger holds stands, and restarts the 60 s of a checking run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("p")]);
		p.advance(offList - 1);
		p.restart();
		p.started("r1:1", true);
		expect(p.view().tasks.tag).toBe("unknown");
		confirm(p, "r1:1");
		expect(shown(p.view())).toEqual(["p/-", "a/r1"]);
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
		list(p, "r1:1", [keyOf("b", "r1"), keyOf("p")]);
		expect(runs(p.view()).get("a/r2")?.checking).toBe(true);
		expect(p.view().tasks.tag).toBe("unknown");
		expect(p.alarmAt).toBeUndefined();
		list(p, "r1:1", [keyOf("b", "r1"), keyOf("p")]);
		expect(p.events).toBe(0);
		confirm(p, "r1:2");
		expect(shown(p.view()).sort()).toEqual(["a/r2", "b/r1", "p/-"]);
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
		list(p, "r1:1", [keyOf("p")]);
		p.daemonStart(1_000);
		p.started("r1:1", true);
		expect(p.view().tasks.tag).toBe("unknown");
		confirm(p, "r1:1");
		expect(shown(p.view())).toEqual(["p/-"]);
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
		list(p, "r1:1", [keyOf("p")]);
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

	it("N8: a run is one task in the view, beside the runner's snapshot set", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("p"), keyOf("a", "r1")]);
		const tasks = p.view().tasks;
		assert(tasks.tag === "live");
		expect(tasks.tasks.map(({ key }) => id(key))).toEqual(["p/-", "a/r1"]);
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
		list(p, "r1:1", [keyOf("p")]);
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

	it("A: a runless list entry is its task's open run, whether the list or the start came first", () => {
		for (const startFirst of [true, false]) {
			const p = pair();
			if (startFirst) task(p, "r1:1", ...start("a", "r1"));
			list(p, "r1:1", [keyOf("a")]);
			if (!startFirst) task(p, "r1:1", ...start("a", "r1"));
			expect(shown(p.view())).toEqual(["a/r1"]);
			expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
			expect(p.alarmAt).toBeUndefined();
			list(p, "r1:1", [keyOf("a")]);
			list(p, "r1:1", [keyOf("a")]);
			expect(p.events).toBe(0);
		}
		// A later run's end, whose start the ledger never saw, overtakes r1 too: a bare entry then
		// names no open run and stays in the snapshot set.
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", keyOf("a", "r3"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
		list(p, "r1:1", [keyOf("a")]);
		expect(shown(p.view())).toEqual(["a/-"]);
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
/** Launched in the foreground by a main turn's tool call. */
const launchedBy = (launchedIn: LaunchedIn) => ({
	...foreground,
	launchedIn,
});

describe("[hyx7k.15] a foreground run ends with what launched it", () => {
	it.each([
		{ by: "completes", end: "completed" },
		{ by: "fails", end: "error" },
	] as const)("E1, E2: the main Run $by, so its foreground run is lost, Run ended, and its background run runs on", ({
		end: how,
	}) => {
		for (const origin of ["input", "wake"]) {
			const p = pair();
			const runId = origin === "input" ? requestRun(p, "A") : undefined;
			const turn = runId === undefined ? wake(p) : { runId };
			if (runId !== undefined) dispatch(p, runId);
			task(p, "r1:1", ...start("a", "r1", launchedBy(turn)));
			task(
				p,
				"r1:1",
				...start("b", "r1", { ...launchedBy(turn), backgrounded: true }),
			);
			if (runId === undefined) wakeEnds(p, how);
			else terminal(p, runId, how);
			expect(p.view().active).toBeUndefined();
			expect(runs(p.view()).get("a/r1")).toMatchObject(lostWithRun);
			expect(runs(p.view()).get("b/r1")?.state).toBe("open");
			// It never rejoins or leaves the list a Stop tasks acts on, so no confirm goes stale.
			expect(p.alarmAt).toBeUndefined();
		}
	});

	it("E2: a stopped main Run ends its foreground runs stopped", () => {
		for (const origin of ["input", "wake"]) {
			const p = pair();
			const runId = origin === "input" ? requestRun(p, "A") : undefined;
			const turn = runId === undefined ? wake(p) : { runId };
			if (runId !== undefined) dispatch(p, runId);
			task(p, "r1:1", ...start("a", "r1", launchedBy(turn)));
			task(
				p,
				"r1:1",
				...start("b", "r1", { ...foreground, parentTaskId: "a" }),
			);
			stop(p);
			expect(runs(p.view()).get("a/r1")?.state).toBe("open");
			if (runId === undefined) wakeEnds(p, "interrupted");
			else terminal(p, runId, "interrupted");
			for (const key of ["a/r1", "b/r1"])
				expect(runs(p.view()).get(key)).toMatchObject({
					state: "ended",
					outcome: "stopped",
					reason: "Run ended",
				});
		}
	});

	it.each([
		{ how: end("completed"), outcome: "lost" },
		{ how: end("failed"), outcome: "lost" },
		{ how: end("stopped"), outcome: "stopped" },
	] as const)("E3, E5: a foreground agent nested in a background one runs on past the main Run, and ends $outcome when its parent ends $how.outcome", ({
		how,
		outcome,
	}) => {
		const p = pair();
		wake(p);
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", { ...foreground, parentTaskId: "a" }));
		task(p, "r1:1", ...start("c", "r1", { ...foreground, parentTaskId: "b" }));
		task(p, "r1:1", ...start("d", "r1", { parentTaskId: "a" }));
		wakeEnds(p);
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
		task(p, "r1:1", ...start("b", "r1", { ...foreground, parentTaskId: "a" }));
		list(p, "r1:1", []);
		p.advance(offList);
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
		expect(runs(p.view()).get("b/r1")).toMatchObject(lostWithRun);
		const late = start("c", "r1", { ...foreground, parentTaskId: "a" });
		task(p, "r1:1", ...late);
		expect(runs(p.view()).get("c/r1")).toMatchObject(lostWithRun);
		task(p, "r1:1", ...late);
		expect(p.events).toBe(0);
		task(p, "r1:1", ...start("d", "r1", { parentTaskId: "a" }));
		expect(runs(p.view()).get("d/r1")?.state).toBe("open");
	});

	it("E4: a Run whose turn never ran ends no run of the turn before it", () => {
		// A queued input behind a wake, stopped by nothing: main ends it refused.
		const refused = pair();
		task(refused, "r1:1", ...start("a", "r1", launchedBy(wake(refused))));
		terminal(refused, requestRun(refused, "A"), "error");
		expect(runs(refused.view()).get("a/r1")?.state).toBe("open");
		// A steer still pending behind the active Run.
		const steer = pair();
		const runId = requestRun(steer, "A");
		dispatch(steer, runId);
		task(steer, "r1:1", ...start("a", "r1", launchedBy({ runId })));
		const pending = requestRun(steer, "B", "steer");
		dispatch(steer, pending);
		terminal(steer, pending, "error");
		expect(runs(steer.view()).get("a/r1")?.state).toBe("open");
		terminal(steer, runId);
		expect(runs(steer.view()).get("a/r1")).toMatchObject(lostWithRun);
	});

	it("E4: a pending steer that starts its own Run ends that Run's foreground runs", () => {
		const p = pair();
		const runId = requestRun(p, "A");
		dispatch(p, runId);
		const steer = requestRun(p, "B", "steer");
		dispatch(p, steer);
		terminal(p, runId);
		main(p, "started-B", {
			kind: "run_started",
			runId: steer,
			inputId: "B",
			requestedRunId: steer,
		});
		task(p, "r1:1", ...start("a", "r1", launchedBy({ runId: steer })));
		terminal(p, steer);
		expect(runs(p.view()).get("a/r1")).toMatchObject(lostWithRun);
	});

	it("E9: a stopped wake's deadline ends the foreground runs of its own turn, not of the input Run after it", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", launchedBy(wake(p))));
		stop(p, "stop", p.now + 5_000);
		const runId = requestRun(p, "A");
		dispatch(p, runId);
		task(p, "r1:1", ...start("b", "r1", launchedBy({ runId })));
		p.advance(5_000);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "stopped",
			reason: "Run ended",
		});
		expect(runs(p.view()).get("b/r1")?.state).toBe("open");
		terminal(p, runId);
		expect(runs(p.view()).get("b/r1")).toMatchObject(lostWithRun);
	});

	it("E10: a foreground run that starts after its turn's Run ended ends at once", () => {
		const forced = pair();
		const turn = wake(forced);
		stop(forced, "stop", forced.now + 5_000);
		forced.advance(5_000);
		expect(forced.view().active).toBeUndefined();
		task(forced, "r1:1", ...start("a", "r1", launchedBy(turn)));
		expect(runs(forced.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "stopped",
			reason: "Run ended",
		});
		const done = pair();
		const runId = requestRun(done, "A");
		dispatch(done, runId);
		terminal(done, runId);
		task(done, "r1:1", ...start("a", "r1", launchedBy({ runId })));
		expect(runs(done.view()).get("a/r1")).toMatchObject(lostWithRun);
	});

	it("E13: a start names its own turn, however many the provider started since", () => {
		const p = pair();
		const first = wake(p);
		stop(p);
		wakeEnds(p, "interrupted");
		const second = wake(p);
		task(p, "r1:1", ...start("a", "r1", launchedBy(first)));
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "stopped",
			reason: "Run ended",
		});
		task(p, "r1:1", ...start("b", "r1", launchedBy(second)));
		expect(runs(p.view()).get("b/r1")?.state).toBe("open");
		wakeEnds(p);
		expect(runs(p.view()).get("b/r1")).toMatchObject(lostWithRun);
	});

	it("E14: a run whose first start named no turn ends with the turn a later start names", () => {
		for (const over of [false, true]) {
			const p = pair();
			const turn = wake(p);
			task(p, "r1:1", ...start("a", "r1", foreground));
			if (over) wakeEnds(p);
			expect(runs(p.view()).get("a/r1")?.state).toBe("open");
			task(p, "r1:1", ...start("a", "r1", launchedBy(turn)));
			if (!over) wakeEnds(p);
			expect(runs(p.view()).get("a/r1")).toMatchObject(lostWithRun);
		}
	});

	it("E11: a foreground run no turn of the session's launched belongs to none, and runs until its own end", () => {
		const p = pair();
		// A wake a Stop gave up on, a wake that completed, and an input's turn running at its start.
		wake(p);
		stop(p, "stop", p.now + 5_000);
		p.advance(5_000);
		wake(p);
		wakeEnds(p);
		task(p, "r1:1", ...start("a", "r1", foreground));
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		const runId = requestRun(p, "A");
		dispatch(p, runId);
		task(p, "r1:1", ...start("b", "r1", foreground));
		terminal(p, runId);
		expect(runs(p.view()).get("b/r1")?.state).toBe("open");
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("completed");
	});

	it("E12: a foreground run of a wake turn that began behind a waiting input ends with that turn", () => {
		const p = pair();
		const runId = requestRun(p, "A");
		dispatch(p, runId);
		task(p, "r1:1", ...start("a", "r1", launchedBy(wake(p))));
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		wakeEnds(p);
		expect(p.view().active?.runId).toBe(runId);
		expect(runs(p.view()).get("a/r1")).toMatchObject(lostWithRun);
	});

	it("E6: a late real outcome replaces lost, Run ended, and changes nothing a Stop ended", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", launchedBy(wake(p))));
		wakeEnds(p);
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		expect(runs(p.view()).get("a/r1")).toMatchObject({ outcome: "completed" });
		expect(runs(p.view()).get("a/r1")?.reason).toBeUndefined();
		task(p, "r1:1", ...start("b", "r1", launchedBy(wake(p))));
		stop(p);
		wakeEnds(p, "interrupted");
		task(p, "r1:1", keyOf("b", "r1"), end("stopped"));
		expect(p.events).toBe(0);
		task(p, "r1:1", keyOf("b", "r1"), end("completed"));
		expect(runs(p.view()).get("b/r1")?.outcome).toBe("stopped");
	});

	it("E7: runs that name each other as parent end with the main Run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", launchedBy(wake(p))));
		task(p, "r1:1", ...start("b", "r1", { ...foreground, parentTaskId: "a" }));
		task(p, "r1:1", ...start("a", "r1", { ...foreground, parentTaskId: "b" }));
		wakeEnds(p);
		for (const run of p.view().taskRuns ?? [])
			expect(run).toMatchObject(lostWithRun);
	});

	it("E8: the pause a run is in when the main Run ends counts", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", launchedBy(wake(p))));
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: true }));
		p.advance(3_000);
		wakeEnds(p);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			...lostWithRun,
			paused: false,
			pausedMs: 3_000,
		});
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
			readonly parent?: string;
			/** Whether the running turn's own call launched it; an agent inside a workflow's is not. */
			readonly byTurn: boolean;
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
type LaunchedIn = NonNullable<
	Extract<TaskRunEvent, { tag: "started" }>["launchedIn"]
>;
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
				parent: taskArb,
				byTurn: fc.integer({ max: 3, min: 0 }).map((n) => n > 0),
			},
			{ requiredKeys: ["t", "task", "bg", "byTurn"] },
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

/** A whole turn: its runs, then its end, with a Stop first or another input waiting behind it. */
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

/** The turn a start says launched it, `running` being the one at the provider when it is told. */
const launcherIn = (frame: Frame, running: LaunchedIn | undefined) =>
	frame.t === "start" &&
	frame.byTurn &&
	(frame.parent === undefined || frame.parent === frame.task)
		? running
		: undefined;

const evidenceOf = (
	frame: Frame,
	now: number,
	running?: LaunchedIn,
): Unsolicited => {
	switch (frame.t) {
		case "start": {
			const launchedIn = launcherIn(frame, running);
			const [key, event] = start(frame.task, frame.run, {
				backgrounded: frame.bg,
				...(frame.parent === undefined || frame.parent === frame.task
					? {}
					: { parentTaskId: frame.parent }),
				...(launchedIn === undefined ? {} : { launchedIn }),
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

/** Whether a run outlives the main Run: it, or a run it came from, is in the background. */
function runsOn(held: ReadonlyMap<string, LedgerTaskRun>, run: LedgerTaskRun) {
	const from = [run];
	for (const { parent } of from) {
		const next = parent && held.get(id(parent));
		if (next !== undefined && !from.includes(next)) from.push(next);
	}
	return from.some(({ backgrounded }) => backgrounded);
}

/** E1-E5, E7: which open runs a step may and must end with what launched them, and how. */
function checkRunEnds(
	before: ReadonlyMap<string, LedgerTaskRun>,
	after: ReadonlyMap<string, LedgerTaskRun>,
	context: {
		readonly turn?: RunEnded["outcome"];
		readonly turnless: ReadonlySet<string>;
	},
) {
	for (const [key, run] of after) {
		const parent = run.parent && after.get(id(run.parent));
		const orphan = parent?.state === "ended" && !run.backgrounded;
		const withTurn =
			context.turn !== undefined &&
			!context.turnless.has(key) &&
			!runsOn(after, run);
		if (run.state === "open") {
			assert(!orphan, `E5: ${key} outlived the run that launched it`);
			assert(!withTurn, `E1: ${key} outlived the main Run`);
			continue;
		}
		if (before.get(key)?.state === "ended") continue;
		if (run.reason !== "Run ended") continue;
		assert(orphan || withTurn, `E3, E4: ${key} ended with no cause`);
		assert(
			run.outcome === "stopped"
				? context.turn === "interrupted" || parent?.outcome === "stopped"
				: (withTurn && context.turn !== "interrupted") ||
						(orphan && parent.outcome !== "stopped"),
			`E2: ${key} ended ${run.outcome}`,
		);
	}
}

/** Checks every generated step: F2, F3, F6, F9, N1, N2, N4, N5, N7, N8, N19, E1-E5, E7. */
function checkStep(
	before: ReadonlyMap<string, LedgerTaskRun>,
	view: LedgerView,
	context: {
		/** The step was an alarm, and whether the trace held the runner's list Unknown before it. */
		readonly alarm?: { readonly unknown: boolean };
		readonly frame?: Frame;
		/** The step ended the main Run whose turn was running, and how. */
		readonly turn?: RunEnded["outcome"];
		/** The runs no start has named a launching turn of, which no main Run's end reaches. */
		readonly turnless: ReadonlySet<string>;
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
					(later.runId ?? "") > (run.key.runId ?? ""),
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
					(held.key.runId ?? "") > (run.key.runId ?? ""),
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
	const shown = view.tasks.tag === "live" ? view.tasks.tasks : [];
	const ids = shown.map(({ key }) => id(key));
	assert.equal(new Set(ids).size, ids.length, "N8: a task shows twice");
	const runless = new Set(
		shown.flatMap(({ key }) => (key.runId === undefined ? [key.taskId] : [])),
	);
	assert(
		!shown.some(
			({ key }) => key.runId !== undefined && runless.has(key.taskId),
		),
		"N8: a runless entry shows beside its task's run",
	);
}

function runTrace(actions: readonly Action[]) {
	const p = pair();
	let runner = 1;
	let querySeq = 1;
	let unknown = false;
	/** The daemon started and the runner has yet to reattach, which precedes anything it says. */
	let detached = false;
	const said: Frame[] = [];
	/** The main Run whose turn is running, and an input's Run waiting for it to end. */
	let turn:
		| {
				readonly runId: string;
				readonly launches: LaunchedIn;
				readonly end: (how: TurnOutcome) => void;
		  }
		| undefined;
	let queued: string | undefined;
	const turnless = new Set<string>();
	let inputs = 0;
	const runInput = (runId: string) => {
		dispatch(p, runId, `r${runner}`);
		turn = {
			runId,
			launches: { runId },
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
	const deliver = (label: string, frame: Frame) => {
		p.observe(label, evidenceOf(frame, p.now, turn?.launches));
		said.push(frame);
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
		switch (action.t) {
			case "raise":
				querySeq++;
				unknown = true;
				p.observe(labelNow(), { kind: "activity" });
				break;
			case "reattach":
				querySeq++;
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
				const launches = wake(p, label);
				const active = p.view().active;
				assert(active, "a turn nobody asked for is a wake Run");
				turn = {
					runId: active.runId,
					launches,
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
			case "repeat": {
				frame = said.at(-1 - (action.back % said.length));
				if (frame === undefined) continue;
				const again = evidenceOf(frame, p.now, turn?.launches);
				p.observe(labelNow(), again);
				if (frame.t === "list") unknown = false;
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
				deliver(label, frame);
				break;
			}
			default:
				frame = action;
				deliver(labelNow(), frame);
				if (frame.t === "list") unknown = false;
		}
		const ended = p.endedRuns.slice(endedBefore);
		const turnEnd = ended.find(({ runId }) => runId === running?.runId);
		const named =
			frame?.t === "start" && launcherIn(frame, running?.launches)
				? id(keyOf(frame.task, frame.run))
				: undefined;
		for (const key of runs(p.view()).keys())
			if (key === named) turnless.delete(key);
			else if (!before.has(key)) turnless.add(key);
		checkStep(before, p.view(), {
			turnless,
			...(turnEnd === undefined ? {} : { turn: turnEnd.outcome }),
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

describe("[hyx7k.4] Task Runs: generated evidence agrees with the oracle and keeps F2-F9", () => {
	it("holds over repeated, missing, late and out-of-order reports, confirmations, alarms, main Runs, Stops, raises, reattaches, same-label reconnects, restarts and daemon starts", () => {
		fc.assert(
			fc.property(traceArb, (actions) => {
				runTrace(actions);
			}),
			{ numRuns: 300 },
		);
	});
});

describe("[hyx7k.4] F12: the order the provider reports in changes no run's final outcome", () => {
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
				tasks.flatMap((taskId) => runIds.map((runId) => keyOf(taskId, runId))),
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
					{ t: "start", ...named, bg: true, byTurn: false },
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
	 * A shuffle that keeps causality: a run id does not exist before its task's earlier runs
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
		const ready = (beat: Beat) =>
			beat.t === "wait" ||
			about(beat.frame).every(
				(key) =>
					plan.every(
						({ key: other }) =>
							other.taskId !== key.taskId ||
							startedRuns.has(id(other)) ||
							(beat.bare ? id(other) > id(key) : id(other) >= id(key)),
					) &&
					!pending.some(
						(waiting) =>
							waiting.t === "told" &&
							waiting.bare &&
							about(waiting.frame).some(
								(bare) => bare.taskId === key.taskId && id(bare) < id(key),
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
		const p = pair();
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
