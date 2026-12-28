/**
 * conduit-test-hyx7k.4: the Run Ledger owns Task Runs from Claude evidence (8.3).
 *
 * Failure modes, written before the code (epic F1-F14, then the ones this ticket adds):
 * - F1  a run shows different states on two surfaces: the ledger's view is the one Task Run state;
 *       Session Activity reads it (session-activity tests). Covered here only as N8.
 * - F2  an ended run reopens: "no ended run reopens" after every generated step.
 * - F3  a real outcome is overwritten: "a real outcome never changes" after every generated step.
 * - F4  repeated evidence or a replay changes state or writes events: the generated "dup" step
 *       repeats the last evidence and must write nothing; "restart" refolds and must change nothing.
 * - F5  an unchanged task list writes events: every generated list is repeated as a dup.
 * - F6  a run ends lost without a reason: every lost run names one of the reasons this ticket can
 *       produce (off list, process ended).
 * - F7  the Restart Note misfires: an off-list loss records no lost work (the unit case).
 * - F8  the wake Run's start limits: out of scope here (.10).
 * - F9  the alarm fires while a runner's tasks are Unknown: no off-list loss while the trace's
 *       model holds the runner Unknown, and alarmAt omits its runs (the unit case).
 * - F10 a process dies while Stopping: Stopping is .7; out of scope.
 * - F11 the session reads working with only paused or monitoring runs: session-activity tests.
 * - F12 the same evidence in another order changes the final outcome: the shuffle property.
 * - F13 the launch row shows the tool input's description: the run keeps the provider's (unit).
 * - F14 a nested run is missing from its parent's counts: the run names its parent run (unit).
 * New:
 * - N1  task_started without run_id opens a run.
 * - N2  a late started (a run id below the task's latest held) opens a run.
 * - N3  a frame without run_id touches a run other than its task's latest open run.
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
 *       before the catch-up list (D).
 * - N14 a late list naming a task's earlier run checks or ends its later run, and a runless
 *       entry for a task with an open run shows twice and arms its alarm (A).
 * - N15 a list and a start for one run lose facts depending on their order, or a later list's
 *       ambient flag is ignored (B).
 * - N16 a replayed end, or a runless end with no open run, writes events (C).
 * - N17 a pause without the provider's total loses its paused time (the pause clock).
 * Review round 2 (also written before the code):
 * - N18 a terminal task_updated drops the provider's paused total or description, so the ledger's
 *       measured pause wins over the provider's.
 *
 * conduit-test-hyx7k.16: every task fact carries its runner's position. Written before the code:
 * - P1  a replayed frame without a run id reaches a run opened after it (finding 2).
 * - P2  a replayed list or start restores a fact a later one changed, and writes events (finding 3).
 * - P3  a replayed pause or resume moves the pause clock, or leaves a running task paused (finding 4).
 * - P4  a per-runner watermark drops a real outcome that arrives after a later fact (F3, F12).
 * - P5  a run first seen in a list, its earlier start still to come, takes a later position than its
 *       own frames, or a frame from before it (question 2).
 * - P6  positions of two runners are compared: a second runner's facts replace the owner's, or its
 *       frame without a run id reaches the owner's run (question 3).
 * - P7  a bare list entry handed to the run that starts after it overwrites that start, or makes the
 *       run seem opened before frames that precede it (question 4).
 * - P8  a list replayed at its own position opens a run, clears or starts a check on a Known list,
 *       replaces a newer set, or fails to settle an Unknown list and restart its waits.
 * - P9  a list equal to the last writes nothing, so its position is not kept: its replay then shows
 *       an ended run's bare entry again, or checks a run backgrounded after it.
 * - P10 a list without a position (an older runner's) opens runs, or stops replacing the set.
 * - P11 a second frame of one run loses its fact because the first carried a different one: each
 *       fact has its own last position, never the run.
 * - P12 evidence that came before its run was held, an older query's start or an early update, is
 *       replayed once the run opened: it dates the run earlier, so a replayed frame without a run
 *       id moves to it, or its parent changes.
 *
 * conduit-test-hyx7k.17: the daemon starts with a stored list. Written before the code:
 * - S1  an off-list alarm fires between the daemon's start and the runner's next list, at the start
 *       or after it, whether it came due while the daemon was down or not.
 * - S2  a second start before that list fires it, or writes again.
 * - S3  the reattach and its list do not settle the start: a named run stays checking, or an
 *       omitted one keeps a stale deadline instead of a fresh 60 s.
 * - S4  a start with no off-list alarm writes events, or moves another deadline.
 * - S5  a runner that never returns keeps its runs open after its process_lost.
 */
import fc from "fast-check";
import { assert, describe, expect, it } from "vitest";
import { decodeClaudeSDKMessage } from "../../../../src/lib/contracts/providers/claude-agent-sdk.js";
import { claudeTaskRunEvidence } from "../../../../src/lib/provider/claude/claude-event-translator.js";
import type { SDKMessage } from "../../../../src/lib/provider/claude/types.js";
import * as decider from "../../../../src/lib/provider/run-ledger/run-ledger-decider.js";
import type {
	Decision,
	LedgerCommand,
	LedgerTaskRun,
	LedgerView,
	TaskKey,
	TaskRunEvent,
	Unsolicited,
} from "../../../../src/lib/provider/run-ledger/run-ledger-model.js";
import { driver, referenceImplementation } from "./harness.js";
import { placed, type Unstamped } from "./scenarios.js";

type Listed = Extract<Unsolicited, { kind: "tasks_snapshot" }>["tasks"];
const offList = 60_000;
const realOutcomes = new Set(["completed", "failed", "stopped"]);
const reasons = new Set(["off list", "process ended"]);

/** The oracle and the decider in lockstep: every step agrees on its decision and view (3.1). */
function pair() {
	const expected = driver(referenceImplementation, "claude", "reference");
	const actual = driver(decider, "claude", "reference");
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
	const positions = new Map<string, number>();
	let last: LedgerCommand | undefined;
	const step = (command: LedgerCommand) => {
		last = command;
		const want = expected.step(command, now);
		const got = actual.step(command, now);
		assert.deepEqual(
			publicStep(got, actual.view()),
			publicStep(want, expected.view()),
			`${JSON.stringify(command)} at ${now}`,
		);
		return got;
	};
	/** Each runner counts its own facts from one, whichever of its queries they come from. */
	const nextPosition = (label: string) => {
		const runner = label.split(":")[0] ?? label;
		const next = (positions.get(runner) ?? 0) + 1;
		positions.set(runner, next);
		return next;
	};
	/** One new observation, stamped as its runner would: by default with the next position. */
	const observe = (
		label: string,
		evidence: Unstamped,
		at = nextPosition(label),
	): LedgerCommand => ({
		verb: "observe",
		observation: {
			tag: "Unsolicited",
			label,
			eventId: `e${++serial}`,
			...placed(evidence, at),
		},
	});
	/** The same evidence at its own position, re-emitted under a new event id as a host does. */
	const replay = (command: LedgerCommand | undefined) => {
		assert(command?.verb === "observe", "only evidence is replayed");
		assert(command.observation.tag === "Unsolicited");
		return step({
			verb: "observe",
			observation: { ...command.observation, eventId: `e${++serial}` },
		});
	};
	const started = (label: string, reattached = false) =>
		step({
			verb: "settle",
			settlement: { kind: "process_started", label, reattached },
		});
	started("r1:1");
	return {
		step,
		observe,
		replay,
		started,
		/** The last command stepped, to replay later. */
		get last() {
			return last;
		},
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
const task = (
	p: Pair,
	label: string,
	key: TaskKey,
	event: TaskRunEvent,
	at?: number,
) => p.step(p.observe(label, { kind: "task_event", key, event }, at));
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
const snapshot = (p: Pair, label: string, tasks: Listed, at?: number) =>
	p.step(p.observe(label, { kind: "tasks_snapshot", tasks }, at));
const list = (p: Pair, label: string, keys: readonly TaskKey[], at?: number) =>
	snapshot(p, label, listed(keys), at);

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

	it("a resumed task opens a new run on the SendMessage call; unfinished_at_resume ends the earlier run by its id", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { toolCallId: "agent-call" }));
		task(p, "r1:1", ...start("a", "r2", { toolCallId: "send-call" }));
		task(p, "r1:1", keyOf("a", "r1"), { tag: "ended", outcome: "stopped" });
		const view = runs(p.view());
		expect(view.get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "stopped",
			toolCallId: "agent-call",
		});
		expect(view.get("a/r2")).toMatchObject({
			state: "open",
			toolCallId: "send-call",
			checking: false,
		});
	});

	it("N3: a frame without run_id applies to its task's latest open run, or to nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("a", "r2"));
		task(p, "r1:1", keyOf("a"), { tag: "updated", description: "renamed" });
		expect(runs(p.view()).get("a/r1")?.description).toBe("a r1");
		expect(runs(p.view()).get("a/r2")?.description).toBe("renamed");
		task(p, "r1:1", keyOf("a"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r2")?.outcome).toBe("completed");
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		// The latest run is ended, so a second bare frame, or a replay of the first, finds no open
		// run and never reaches r1 (F4).
		task(p, "r1:1", keyOf("a"), { tag: "ended", outcome: "failed" });
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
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

	it("N5: a paused run gets no alarm until it resumes", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		task(p, "r1:1", keyOf("a", "r1"), { tag: "updated", paused: true });
		expect(runs(p.view()).get("a/r1")?.paused).toBe(true);
		expect(p.alarmAt).toBeUndefined();
		p.advance(offList * 2);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		task(p, "r1:1", keyOf("a", "r1"), { tag: "updated", paused: false });
		expect(p.alarmAt).toBeDefined();
		p.advance(1);
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("lost");
	});

	it("F9, N10: while the list is Unknown runs keep their state and the alarm waits; the next Known list starts a fresh 60 s", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		p.step(p.observe("r1:2", { kind: "activity" }));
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

	it("D: a same-label reattach after a restart waits for the catch-up list before any off-list alarm", () => {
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

	it("A: a late list naming a task's earlier run neither checks nor ends its later run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"), 1);
		task(p, "r1:1", ...start("a", "r2"), 3);
		task(p, "r1:1", keyOf("a", "r1"), end("stopped"), 4);
		list(p, "r1:1", [keyOf("a", "r2")], 5);
		list(p, "r1:1", [keyOf("a", "r1")], 2);
		expect(runs(p.view()).get("a/r2")).toMatchObject({
			state: "open",
			checking: false,
		});
		expect(p.alarmAt).toBeUndefined();
		p.advance(offList);
		expect(runs(p.view()).get("a/r2")?.state).toBe("open");
	});

	it("A: a runless list entry is its task's open run, in either order, and shows once", () => {
		const shown = [true, false].map((startFirst) => {
			const p = pair();
			if (startFirst) task(p, "r1:1", ...start("a", "r1"), 1);
			list(p, "r1:1", [keyOf("a")], 2);
			if (!startFirst) task(p, "r1:1", ...start("a", "r1"), 1);
			const tasks = p.view().tasks;
			assert(tasks.tag === "live");
			expect(tasks.tasks.map(({ key }) => id(key))).toEqual(["a/r1"]);
			expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
			expect(p.alarmAt).toBeUndefined();
			list(p, "r1:1", [keyOf("a")], 3);
			expect(p.events).toBe(0);
			return { runs: p.view().taskRuns, tasks: p.view().tasks };
		});
		expect(shown[0]).toEqual(shown[1]);
		// A later run's end the ledger never saw start leaves r1 the open run a bare entry names.
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", keyOf("a", "r3"), { tag: "ended", outcome: "completed" });
		list(p, "r1:1", [keyOf("a")]);
		const tasks = p.view().tasks;
		assert(tasks.tag === "live");
		expect(tasks.tasks.map(({ key }) => id(key))).toEqual(["a/r1"]);
	});

	it("B: list and start facts merge in either order, and a later list's ambient flag wins", () => {
		const entry = {
			key: keyOf("a", "r1"),
			taskType: "local_agent",
			description: "listed",
			ambient: true,
		};
		const merged = [true, false].map((listFirst) => {
			const p = pair();
			const listIt = () => snapshot(p, "r1:1", [entry], 3);
			task(p, "r1:1", ...start("b", "r1"), 1);
			if (listFirst) listIt();
			task(p, "r1:1", ...start("a", "r1", { parentTaskId: "b" }), 2);
			if (!listFirst) listIt();
			return { p, run: runs(p.view()).get("a/r1") };
		});
		expect(merged[0]?.run).toEqual(merged[1]?.run);
		expect(merged[0]?.run).toMatchObject({
			state: "open",
			description: "listed",
			ambient: true,
			toolCallId: "call-a-r1",
			parent: keyOf("b", "r1"),
			checking: false,
		});
		const p = merged[0]?.p;
		assert(p);
		snapshot(p, "r1:1", [{ ...entry, ambient: false }], 4);
		expect(p.events).toBeGreaterThan(0);
		expect(runs(p.view()).get("a/r1")?.ambient).toBe(false);
		snapshot(p, "r1:1", [{ ...entry, ambient: false }], 5);
		expect(p.events).toBe(0);
	});

	it("C: replayed ends write nothing, and a bare end with no open run writes nothing", () => {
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

describe("[hyx7k.16] a task fact applies once, by its runner's position", () => {
	/** Replays each command at its own position: nothing is written and nothing anyone reads moves. */
	const replaysAreSilent = (
		p: Pair,
		commands: readonly (LedgerCommand | undefined)[],
	) => {
		const view = p.view();
		for (const command of commands) {
			p.replay(command);
			expect(p.events).toBe(0);
			expect(p.view()).toEqual(view);
		}
	};

	it("P1, finding 2: a replayed end without a run id never reaches a run opened after it", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", keyOf("a"), end("completed"));
		const bareEnd = p.last;
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("completed");
		task(p, "r1:1", ...start("a", "r2"));
		replaysAreSilent(p, [bareEnd]);
		expect(runs(p.view()).get("a/r2")?.state).toBe("open");
	});

	it.each<[string, string, readonly [TaskKey, TaskRunEvent]]>([
		["an older query's start", "r1:1", start("a", "r2")],
		["an update", "r1:2", [keyOf("a", "r2"), update({ description: "Y" })]],
	])("P12: %s refused before its run opened never dates that run", (_name, label, refused) => {
		const p = pair();
		task(p, "r1:2", ...start("a", "r1"));
		task(p, label, ...refused);
		const early = p.last;
		task(p, "r1:2", keyOf("a"), end("completed"));
		const bareEnd = p.last;
		task(p, "r1:2", ...start("a", "r2"));
		p.replay(early);
		replaysAreSilent(p, [bareEnd, early]);
		expect(runs(p.view()).get("a/r2")?.state).toBe("open");
	});

	it("P12: an older query's start, replayed once its run opened, never moves the run's parent", () => {
		const p = pair();
		task(p, "r1:2", ...start("b", "r1"));
		const child = start("a", "r1", { parentTaskId: "b" });
		task(p, "r1:1", ...child);
		const refused = p.last;
		task(p, "r1:2", ...start("b", "r2"));
		task(p, "r1:2", ...child);
		const parent = keyOf("b", "r2");
		expect(runs(p.view()).get("a/r1")?.parent).toEqual(parent);
		const view = p.view();
		p.replay(refused);
		expect(p.view()).toEqual(view);
		replaysAreSilent(p, [refused]);
	});

	it("P2, finding 3: a replayed list or start never restores what a later fact changed", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { description: "W" }));
		const started = p.last;
		snapshot(p, "r1:1", [
			{
				key: keyOf("a", "r1"),
				taskType: "local_agent",
				description: "X",
				ambient: false,
			},
		]);
		const listX = p.last;
		task(p, "r1:1", keyOf("a", "r1"), update({ description: "Y" }));
		replaysAreSilent(p, [listX, started, listX]);
		expect(runs(p.view()).get("a/r1")?.description).toBe("Y");
	});

	it("P3, finding 4: replaying a pause and its resume moves nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		p.advance(1_000);
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: true }));
		const paused = p.last;
		p.advance(4_000);
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: false }));
		const resumed = p.last;
		expect(runs(p.view()).get("a/r1")?.pausedMs).toBe(4_000);
		p.advance(5_000);
		replaysAreSilent(p, [paused]);
		expect(runs(p.view()).get("a/r1")?.paused).toBe(false);
		p.advance(5_000);
		replaysAreSilent(p, [resumed, paused, resumed]);
		expect(runs(p.view()).get("a/r1")?.pausedMs).toBe(4_000);
	});

	it("P3: a replayed paused total never replaces time the ledger measured after it", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: true }));
		p.advance(100);
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: false }));
		task(p, "r1:1", keyOf("a", "r1"), update({ pausedMs: 100 }));
		const total = p.last;
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: true }));
		p.advance(50);
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: false }));
		replaysAreSilent(p, [total]);
		expect(runs(p.view()).get("a/r1")?.pausedMs).toBe(150);
	});

	it("P4: a real outcome at an earlier position still ends its run, or replaces lost", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"), 1);
		task(p, "r1:1", keyOf("a", "r1"), update({ description: "later" }), 9);
		task(p, "r1:1", keyOf("a", "r1"), end("failed"), 5);
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("failed");
		task(p, "r1:1", ...start("b", "r1"), 10);
		list(p, "r1:1", [], 12);
		p.advance(offList);
		expect(runs(p.view()).get("b/r1")?.outcome).toBe("lost");
		task(p, "r1:1", keyOf("b", "r1"), end("completed"), 11);
		expect(runs(p.view()).get("b/r1")).toMatchObject({ outcome: "completed" });
	});

	it("P5, question 2: a run a list opened takes its earlier start's position when that arrives", () => {
		const p = pair();
		list(p, "r1:1", [keyOf("a", "r2")], 8);
		task(p, "r1:1", ...start("a", "r2"), 3);
		task(p, "r1:1", keyOf("a"), end("completed"), 4);
		expect(runs(p.view()).get("a/r2")?.outcome).toBe("completed");
	});

	it("P5, question 2: until that start arrives, an earlier frame without a run id names no newer run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"), 1);
		list(p, "r1:1", [keyOf("a", "r2")], 8);
		task(p, "r1:1", keyOf("a"), update({ description: "renamed" }), 2);
		expect(runs(p.view()).get("a/r1")?.description).toBe("renamed");
		expect(runs(p.view()).get("a/r2")?.description).toBe("a r2");
		task(p, "r1:1", keyOf("b"), end("completed"), 9);
		expect(p.events).toBe(0);
	});

	it("P6, question 3: another runner's report changes no fact of a run but a real outcome", () => {
		const p = pair();
		for (const at of [1, 2, 3])
			task(p, "r1:1", keyOf("a", "r1"), update({ paused: false }), at);
		task(p, "r1:1", ...start("a", "r1", { backgrounded: false }), 4);
		task(p, "r1:1", ...start("b", "r1"), 5);
		p.started("r2:1");
		const before = p.view().taskRuns;
		// The second runner counts from one again, and far past the first.
		for (const at of [1, 90]) {
			task(p, "r2:1", ...start("a", "r1", { description: "other" }), at);
			task(
				p,
				"r2:1",
				keyOf("a", "r1"),
				update({ description: "other" }),
				at + 1,
			);
			task(p, "r2:1", keyOf("a"), end("failed"), at + 2);
			list(p, "r2:1", [keyOf("a", "r1")], at + 3);
			expect(p.view().taskRuns).toEqual(before);
		}
		task(
			p,
			"r2:1",
			keyOf("a", "r1"),
			{ ...end("completed"), description: "other", pausedMs: 7 },
			2,
		);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "completed",
			description: "a r1",
			pausedMs: 0,
		});
	});

	it("P7, question 4: a bare entry's facts keep their list's position in the run that takes it", () => {
		const p = pair();
		const entry = {
			key: keyOf("a"),
			taskType: "local_bash",
			subagentType: "Explore",
			description: "listed",
			ambient: true,
		};
		snapshot(p, "r1:1", [entry]);
		const handedOff = p.last;
		task(p, "r1:1", keyOf("a"), end("stopped"));
		const early = p.last;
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
		// The end came after the list but before the run: it is not this run's.
		replaysAreSilent(p, [early, handedOff]);
	});

	it("P8: a replayed list opens nothing and moves no check while its list is Known", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("a", "r1"), keyOf("p")]);
		const both = p.last;
		task(p, "r1:1", ...start("b", "r1"));
		list(p, "r1:1", [keyOf("b", "r1")]);
		replaysAreSilent(p, [both]);
		expect(runs(p.view()).get("a/r1")?.checking).toBe(true);
		expect(runs(p.view()).get("b/r1")?.checking).toBe(false);
	});

	it("P8, F9: a replayed list settles its Unknown list, restarts its waits and changes no run fact", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("c", "r1"));
		list(p, "r1:1", [keyOf("c", "r1")]);
		const catchUp = p.last;
		task(p, "r1:1", ...start("b", "r1"));
		task(p, "r1:1", keyOf("c", "r1"), update({ description: "renamed" }));
		const before = runs(p.view());
		p.advance(offList - 1);
		p.restart();
		p.started("r1:1", true);
		expect(p.alarmAt).toBeUndefined();
		p.replay(catchUp);
		expect(runs(p.view())).toEqual(before);
		expect(p.alarmAt).toBe(p.now + offList);
		p.advance(offList);
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
		expect(runs(p.view()).get("b/r1")?.state).toBe("open");
	});

	it("P9: the replay of a list that wrote nothing stays silent once its tasks have moved on", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("a"), keyOf("c")]);
		list(p, "r1:1", [keyOf("a"), keyOf("c")]);
		expect(p.events).toBe(0);
		const repeated = p.last;
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		task(p, "r1:1", ...start("b", "r1"));
		task(p, "r1:1", ...start("c", "r1"));
		replaysAreSilent(p, [repeated]);
	});

	it("P10: a list without a position replaces its runner's set and opens no run", () => {
		const p = pair();
		const bare = (keys: readonly TaskKey[]) =>
			p.step({
				verb: "observe",
				observation: {
					tag: "Unsolicited",
					label: "r1:1",
					eventId: `bare-${id(keys[0] ?? keyOf("none"))}`,
					kind: "tasks_snapshot",
					tasks: listed(keys),
				},
			});
		bare([keyOf("p"), keyOf("a", "r1")]);
		expect(p.view().taskRuns).toBeUndefined();
		bare([keyOf("q")]);
		const tasks = p.view().tasks;
		assert(tasks.tag === "live");
		expect(tasks.tasks.map(({ key }) => id(key))).toEqual(["q/-"]);
	});

	it("P11: each fact has its own last position, so an earlier frame with another fact still counts", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { backgrounded: false }), 1);
		task(p, "r1:1", keyOf("a", "r1"), update({ description: "later" }), 5);
		task(p, "r1:1", keyOf("a", "r1"), update({ backgrounded: true }), 3);
		task(p, "r1:1", keyOf("a", "r1"), update({ description: "earlier" }), 4);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			description: "later",
			backgrounded: true,
		});
	});
});

// ---------------------------------------------------------------------------------------------
// Generated traces: shuffled, duplicated and dropped evidence, mixed with alarms, replaced
// queries, reattaches, a fresh process, daemon restarts, and daemon starts whose alarms, due while
// it was down, come before the runner's reattach.

const tasks = ["a", "b"] as const;
const runIds = ["r1", "r2", "r3"] as const;
type Frame =
	| {
			readonly t: "start";
			readonly task: string;
			readonly run?: string | undefined;
			readonly bg: boolean;
			readonly parent?: string;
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
	  };
type Action =
	| Frame
	| { readonly t: "older"; readonly frame: Frame }
	| {
			readonly t: "raise" | "reattach" | "reconnect" | "fresh" | "restart";
	  }
	/** A frame delivered before, again at its own position; counted back from the latest. */
	| { readonly t: "replay"; readonly back: number }
	/** `down`: the daemon stops, `ms` pass, and it starts with its runner yet to reattach. */
	| { readonly t: "wait" | "down"; readonly ms: number };

const taskArb = fc.constantFrom(...tasks);
const runArb = fc.option(fc.constantFrom(...runIds), {
	nil: undefined,
	freq: 6,
});
const nameArb = fc.constantFrom("name 1", "name 2", "name 3");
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
		weight: 6,
		arbitrary: fc
			.oneof(fc.constant(0), fc.nat(12))
			.map((back) => ({ t: "replay" as const, back })),
	},
);

const evidenceOf = (frame: Frame): Unstamped => {
	switch (frame.t) {
		case "start": {
			const [key, event] = start(frame.task, frame.run, {
				backgrounded: frame.bg,
				...(frame.parent === undefined || frame.parent === frame.task
					? {}
					: { parentTaskId: frame.parent }),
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
			};
	}
};

/** Checks every generated step: F2, F3, F6, F9, N1, N2, N4, N5, N7, N8. */
function checkStep(
	before: ReadonlyMap<string, LedgerTaskRun>,
	view: LedgerView,
	context: {
		/** The step was an alarm, and whether the trace held the runner's list Unknown before it. */
		readonly alarm?: { readonly unknown: boolean };
		readonly frame?: Frame;
	},
) {
	const after = runs(view);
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

interface Delivered {
	readonly command: LedgerCommand;
	readonly frame: Frame;
	/** The frame had its run to act on when it came, so its replay has nothing left to add. */
	readonly spent: boolean;
}

function runTrace(actions: readonly Action[]) {
	const p = pair();
	let runner = 1;
	let querySeq = 1;
	let unknown = false;
	/** The daemon started and the runner has yet to reattach, which precedes anything it says. */
	let detached = false;
	const delivered: Delivered[] = [];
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
		const command = p.observe(label, evidenceOf(frame));
		p.step(command);
		delivered.push({ command, frame, spent: namesARun(p.view(), frame) });
	};
	for (const action of actions) {
		const before = runs(p.view());
		if (detached && !unattached.has(action.t)) reconnect();
		const wasUnknown = unknown;
		let frame: Frame | undefined;
		switch (action.t) {
			case "raise":
				querySeq++;
				unknown = true;
				p.step(p.observe(labelNow(), { kind: "activity" }));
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
			case "replay": {
				const item = delivered.at(-1 - (action.back % delivered.length));
				if (item === undefined) continue;
				frame = item.frame;
				replayFrame(p, item);
				if (settles(item, labelNow())) unknown = false;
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
		checkStep(before, p.view(), {
			...(action.t === "wait" ? { alarm: { unknown: wasUnknown } } : {}),
			// S1: its alarms fire before the runner lists again.
			...(action.t === "down" ? { alarm: { unknown: true } } : {}),
			...(frame === undefined ? {} : { frame }),
		});
	}
	if (detached) reconnect();
	replayTable(p, delivered);
	return p;
}

const namesARun = (view: LedgerView, frame: Frame) => {
	const held = (view.taskRuns ?? []).map(({ key }) => key);
	return frame.t === "list"
		? frame.keys.every(
				(key) =>
					key.runId === undefined || held.some((run) => id(run) === id(key)),
			)
		: held.some(
				({ taskId, runId }) =>
					taskId === frame.task &&
					(frame.run === undefined || runId === frame.run),
			);
};

const settles = ({ command, frame }: Delivered, label: string) =>
	frame.t === "list" &&
	command.verb === "observe" &&
	command.observation.tag === "Unsolicited" &&
	command.observation.label === label;

/** Every fact of every run but its off-list check, which a list that settles Unknown restarts. */
const factsOf = (view: LedgerView) =>
	(view.taskRuns ?? []).map(({ checking: _checking, ...facts }) => facts);

/**
 * F4: a frame again at its own position. It changes no run it already had to act on, and a second
 * copy, whatever the first found left to do, writes nothing.
 */
function replayFrame(p: Pair, { command, frame, spent }: Delivered) {
	const facts = factsOf(p.view());
	p.replay(command);
	if (spent)
		assert.deepEqual(factsOf(p.view()), facts, "F4: a replay changed a run");
	if (spent && frame.t !== "list")
		assert.equal(p.events, 0, "F4: a replay wrote events");
	const view = p.view();
	p.replay(command);
	assert.equal(p.events, 0, "F4, F5: a second replay wrote events");
	assert.deepEqual(p.view(), view, "F4, F5: a second replay changed the view");
}

/** C, F4: the whole table again, in order: once spent, another pass writes and changes nothing. */
function replayTable(p: Pair, delivered: readonly Delivered[]) {
	for (const item of delivered) {
		const before = runs(p.view());
		replayFrame(p, item);
		checkStep(before, p.view(), { frame: item.frame });
	}
	const view = p.view();
	for (const { command } of delivered) {
		p.replay(command);
		assert.equal(p.events, 0, "C: a second whole-table replay wrote events");
	}
	assert.deepEqual(p.view(), view, "C: a second replay changed the view");
}

describe("[hyx7k.4] Task Runs: generated evidence agrees with the oracle and keeps F2-F9", () => {
	it("holds over shuffled, duplicated and dropped evidence, alarms, raises, reattaches, same-label reconnects, restarts, daemon starts and whole-table replays", () => {
		fc.assert(
			fc.property(fc.array(actionArb, { maxLength: 40 }), (actions) => {
				runTrace(actions);
			}),
			{ numRuns: 300 },
		);
	});
});

describe("[hyx7k.4] F12: the same evidence in another order ends every run the same way", () => {
	/** One frame at its place in its runner's order. A bare one leaves its run's id out. */
	interface Told {
		readonly t: "told";
		readonly position: number;
		readonly frame: Frame;
		readonly bare: boolean;
	}
	type Beat = Told | { readonly t: "wait" };
	/**
	 * Each run's own frames (a start, maybe a pause, a resume and a rename, its outcome unless it is
	 * its task's last run and stays open), some without their run id; lists cut at in-order positions
	 * naming each task's latest started run or else its first planned run; and waits past the
	 * off-list grace.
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
			fc.func(fc.boolean()),
			fc.array(fc.nat(100), { maxLength: 4 }),
			fc.array(fc.nat(100), { maxLength: 3 }),
		)
		.map(
			([keys, outcomeOf, updatesOf, bareOf, ambientOf, listCuts, waitCuts]) => {
				const own = (taskId: string) =>
					keys.filter((key) => key.taskId === taskId);
				const plan = keys.map((key) => {
					const drawn = outcomeOf(id(key));
					// Only a task's last run may stay open: a resume ends the earlier one.
					const outcome =
						drawn === "open" && own(key.taskId).at(-1) !== key
							? "stopped"
							: drawn;
					const named = { task: key.taskId, run: key.runId };
					const patches = {
						pause: update({ paused: true }),
						resume: update({ paused: false }),
						rename: update({ description: `renamed ${id(key)}` }),
					};
					const frames: Frame[] = [
						{ t: "start", ...named, bg: true },
						...updatesOf(id(key)).map(
							(name): Frame => ({
								t: "update",
								...named,
								patch: patches[name],
							}),
						),
					];
					if (outcome !== "open") frames.push({ t: "end", ...named, outcome });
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
						// One answer a run: a list that changes nothing is not written (F5), so another order
						// could not tell which of two lists' answers came last.
						ambient: (key) => ambientOf(id(key)),
						keys: tasks.flatMap((taskId) => {
							const named =
								started.filter((key) => key.taskId === taskId).at(-1) ??
								own(taskId)[0];
							return named === undefined ? [] : [named];
						}),
					};
				};
				const at = (cut: number) => cut % (flat.length + 1);
				const beats = [...flat, undefined].flatMap(
					(frame, index): (Frame | { readonly t: "wait" })[] => [
						...listCuts
							.filter((cut) => at(cut) === index)
							.map(() => listAt(index)),
						...waitCuts
							.filter((cut) => at(cut) === index)
							.map(() => ({ t: "wait" as const })),
						...(frame === undefined ? [] : [frame]),
					],
				);
				return {
					plan,
					beats: beats.map((beat, index): Beat => {
						if (beat.t === "wait") return beat;
						const position = index + 1;
						return {
							t: "told",
							position,
							frame:
								beat.t === "list"
									? { ...beat, named: `listed ${position}` }
									: beat,
							bare:
								(beat.t === "update" || beat.t === "end") && bareOf(position),
						};
					}),
				};
			},
		);
	/** The runs a beat is about, whether or not it says so. */
	const about = ({ frame }: Told): readonly TaskKey[] =>
		frame.t === "list" ? frame.keys : [keyOf(frame.task, frame.run)];
	/**
	 * A shuffle that keeps causality: a run id does not exist before its task's earlier runs
	 * started, so neither its frames nor a list naming it come first. An update or a bare frame also
	 * follows its own run's start: before it there is no run, and 8.3 has it open none.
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
			about(beat).every((key) =>
				plan.every(({ key: other }) => {
					const [mine, theirs] = [key.runId ?? "", other.runId ?? ""];
					const needed =
						theirs < mine ||
						(theirs === mine && (beat.bare || beat.frame.t === "update"));
					return (
						other.taskId !== key.taskId || !needed || startedRuns.has(id(other))
					);
				}),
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
	/**
	 * Every run's final view, and the runs a rename missed: 8.3 has an update change only an open
	 * run, so one that comes after its run's end is lost. Left out are the ledger's own clocks: when
	 * the run opened, and the pause it timed from the frames' arrival, which another order moves.
	 */
	const finalStates = (beats: readonly Beat[]) => {
		const p = pair();
		const missed = new Set<string>();
		for (const beat of beats) {
			if (beat.t === "wait") {
				p.advance(offList + 1);
				continue;
			}
			const { frame, bare, position } = beat;
			const before = runs(p.view());
			const evidence = evidenceOf(
				bare && frame.t !== "list" ? { ...frame, run: undefined } : frame,
			);
			p.step(p.observe("r1:1", evidence, position));
			const facts = new Map(
				factsOf(p.view()).map((run) => [id(run.key), JSON.stringify(run)]),
			);
			const old = new Map(
				factsOf({ ...p.view(), taskRuns: [...before.values()] }).map((run) => [
					id(run.key),
					JSON.stringify(run),
				]),
			);
			const names = about(beat).map(id);
			for (const [key, now] of facts)
				if (now !== old.get(key))
					assert(
						names.includes(key),
						`F12: ${JSON.stringify(evidence)} at ${position} reached ${key}, not ${names}`,
					);
			if (frame.t === "update")
				for (const name of names)
					if (before.get(name)?.state === "ended") missed.add(name);
		}
		const states = [...runs(p.view())].map(
			([
				key,
				{
					openedAt: _openedAt,
					pausedMs: _pausedMs,
					pausedAt: _pausedAt,
					...run
				},
			]) => [key, run] as const,
		);
		return { states: new Map(states), missed };
	};
	// test-waits-allow timeout-override: 300 pairs of whole histories: 2s alone, past 10s in a commit hook's unit run on a loaded host, so 60s.
	it("holds for every causal shuffle, lists, frames without a run id and alarms included", () => {
		fc.assert(
			fc.property(
				planArb,
				fc.array(fc.nat(100), { minLength: 1, maxLength: 30 }),
				({ plan, beats }, order) => {
					const inOrder = finalStates(beats);
					const shuffled = finalStates(causal(plan, beats, order));
					expect(inOrder.missed.size).toBe(0);
					for (const { key, outcome } of plan) {
						const name = id(key);
						const expected = inOrder.states.get(name);
						assert(expected);
						expect({ ...shuffled.states.get(name) }).toEqual(
							shuffled.missed.has(name)
								? {
										...expected,
										description: shuffled.states.get(name)?.description,
									}
								: expected,
						);
						expect(expected).toMatchObject(
							outcome === "open"
								? { state: "open", checking: false }
								: { state: "ended", outcome },
						);
					}
					expect([...shuffled.states.keys()].sort()).toEqual(
						[...inOrder.states.keys()].sort(),
					);
				},
			),
			{ numRuns: 300 },
		);
	}, 60_000);
});
