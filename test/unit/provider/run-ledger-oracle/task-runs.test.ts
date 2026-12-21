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
	const step = (command: LedgerCommand) => {
		const want = expected.step(command, now);
		const got = actual.step(command, now);
		assert.deepEqual(
			publicStep(got, actual.view()),
			publicStep(want, expected.view()),
			`${JSON.stringify(command)} at ${now}`,
		);
		return got;
	};
	const observe = (label: string, evidence: Unsolicited, eventId?: string) =>
		({
			verb: "observe",
			observation: {
				tag: "Unsolicited",
				label,
				eventId: eventId ?? `e${++serial}`,
				...evidence,
			},
		}) satisfies LedgerCommand;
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
	eventId?: string,
) => p.step(p.observe(label, { kind: "task_event", key, event }, eventId));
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
const listed = (keys: readonly TaskKey[]): Listed =>
	keys.map((key) => ({
		key,
		taskType: key.runId === undefined ? "local_bash" : "local_agent",
		description: `${key.taskId} ${key.runId ?? ""}`,
		ambient: false,
	}));
const snapshot = (p: Pair, label: string, tasks: Listed) =>
	p.step(p.observe(label, { kind: "tasks_snapshot", tasks }));
const list = (p: Pair, label: string, keys: readonly TaskKey[]) =>
	snapshot(p, label, listed(keys));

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
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("a", "r2"));
		task(p, "r1:1", keyOf("a", "r1"), { tag: "ended", outcome: "stopped" });
		list(p, "r1:1", [keyOf("a", "r2")]);
		list(p, "r1:1", [keyOf("a", "r1")]);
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
			if (startFirst) task(p, "r1:1", ...start("a", "r1"));
			list(p, "r1:1", [keyOf("a")]);
			if (!startFirst) task(p, "r1:1", ...start("a", "r1"));
			const tasks = p.view().tasks;
			assert(tasks.tag === "live");
			expect(tasks.tasks.map(({ key }) => id(key))).toEqual(["a/r1"]);
			expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
			expect(p.alarmAt).toBeUndefined();
			list(p, "r1:1", [keyOf("a")]);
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
			task(p, "r1:1", ...start("b", "r1"));
			if (listFirst) snapshot(p, "r1:1", [entry]);
			task(p, "r1:1", ...start("a", "r1", { parentTaskId: "b" }));
			if (!listFirst) snapshot(p, "r1:1", [entry]);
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
		snapshot(p, "r1:1", [{ ...entry, ambient: false }]);
		expect(p.events).toBeGreaterThan(0);
		expect(runs(p.view()).get("a/r1")?.ambient).toBe(false);
		snapshot(p, "r1:1", [{ ...entry, ambient: false }]);
		expect(p.events).toBe(0);
	});

	it("C: replayed ends write nothing, and a bare end with no open run writes nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1"));
		const end = { tag: "ended", outcome: "completed" } as const;
		task(p, "r1:1", keyOf("a", "r1"), end);
		task(p, "r1:1", keyOf("b", "r1"), end);
		task(p, "r1:1", keyOf("a", "r1"), end);
		expect(p.events).toBe(0);
		task(p, "r1:1", keyOf("b", "r1"), end);
		expect(p.events).toBe(0);
		task(p, "r1:1", keyOf("c"), end);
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

// ---------------------------------------------------------------------------------------------
// Generated traces: shuffled, duplicated and dropped evidence, mixed with alarms, replaced
// queries, reattaches, a fresh process and daemon restarts.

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
	| { readonly t: "list"; readonly keys: readonly TaskKey[] };
type Action =
	| Frame
	| { readonly t: "older"; readonly frame: Frame }
	| {
			readonly t:
				| "raise"
				| "reattach"
				| "reconnect"
				| "fresh"
				| "restart"
				| "dup";
	  }
	| { readonly t: "wait"; readonly ms: number };

const taskArb = fc.constantFrom(...tasks);
const runArb = fc.option(fc.constantFrom(...runIds), {
	nil: undefined,
	freq: 6,
});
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
			patch: fc.constantFrom<Extract<TaskRunEvent, { tag: "updated" }>>(
				{ tag: "updated", paused: true },
				{ tag: "updated", paused: false },
				{ tag: "updated", backgrounded: true },
				{ tag: "updated", description: "renamed" },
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
		arbitrary: fc
			.subarray([
				keyOf("p"),
				...tasks.map((taskId) => keyOf(taskId)),
				...tasks.flatMap((taskId) =>
					runIds.map((runId) => keyOf(taskId, runId)),
				),
			])
			.map((keys) => ({ t: "list" as const, keys })),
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
		weight: 4,
		arbitrary: fc.constantFrom(
			{ t: "raise" as const },
			{ t: "reattach" as const },
			{ t: "reconnect" as const },
			{ t: "fresh" as const },
			{ t: "restart" as const },
			{ t: "dup" as const },
			{ t: "dup" as const },
		),
	},
);

const evidenceOf = (frame: Frame): Unsolicited => {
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
			return { kind: "tasks_snapshot", tasks: listed(frame.keys) };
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

function runTrace(actions: readonly Action[]) {
	const p = pair();
	let runner = 1;
	let querySeq = 1;
	let unknown = false;
	let last: LedgerCommand | undefined;
	const replayable: { readonly label: string; readonly frame: Frame }[] = [];
	const labelNow = () => `r${runner}:${querySeq}`;
	const olderLabel = () =>
		querySeq > 1
			? `r${runner}:${querySeq - 1}`
			: runner > 1
				? "r1:1"
				: undefined;
	for (const action of actions) {
		const before = runs(p.view());
		const wasUnknown = unknown;
		let frame: Frame | undefined;
		switch (action.t) {
			case "raise":
				querySeq++;
				unknown = true;
				p.step(p.observe(labelNow(), { kind: "activity" }));
				last = undefined;
				break;
			case "reattach":
				querySeq++;
				unknown = true;
				p.started(labelNow(), true);
				last = undefined;
				break;
			case "reconnect":
				// D: a daemon restart reconnecting to the live process at the same label.
				unknown = true;
				p.started(labelNow(), true);
				last = undefined;
				break;
			case "fresh":
				if (runner > 1) continue;
				runner = 2;
				querySeq = 1;
				unknown = false;
				p.started(labelNow());
				last = undefined;
				for (const run of p.view().taskRuns ?? [])
					assert.notEqual(run.state, "open", `N7: ${id(run.key)} stayed open`);
				break;
			case "restart":
				p.restart();
				break;
			case "wait":
				p.advance(action.ms);
				last = undefined;
				break;
			case "dup": {
				if (last === undefined) continue;
				const view = p.view();
				p.step(last);
				// F4, F5: repeated evidence, a list included, writes nothing and changes nothing.
				assert.equal(p.events, 0, `F4: ${JSON.stringify(last)} wrote events`);
				assert.deepEqual(p.view(), view, "F4: a duplicate changed the view");
				break;
			}
			case "older": {
				const label = olderLabel();
				if (label === undefined) continue;
				frame = action.frame;
				last = p.observe(label, evidenceOf(frame));
				p.step(last);
				replayable.push({ label, frame });
				break;
			}
			default:
				frame = action;
				last = p.observe(labelNow(), evidenceOf(frame));
				p.step(last);
				replayable.push({ label: labelNow(), frame });
				if (frame.t === "list") unknown = false;
		}
		checkStep(before, p.view(), {
			...(action.t === "wait" ? { alarm: { unknown: wasUnknown } } : {}),
			...(frame === undefined ? {} : { frame }),
		});
	}
	replayTable(p, replayable);
	return p;
}

/**
 * C, F4: the whole table again, every run's start and end under its own label with new event ids.
 * The first replay may fill what a start brings to a run first seen by its end or a list; the
 * second writes nothing and changes nothing.
 */
function replayTable(
	p: Pair,
	frames: readonly { readonly label: string; readonly frame: Frame }[],
) {
	const table = frames.filter(
		({ frame }) =>
			(frame.t === "start" || frame.t === "end") && frame.run !== undefined,
	);
	for (const pass of [1, 2]) {
		const view = p.view();
		let writes = 0;
		for (const { label, frame } of table) {
			const before = runs(p.view());
			p.step(p.observe(label, evidenceOf(frame)));
			writes += p.events;
			checkStep(before, p.view(), { frame });
		}
		if (pass === 1) continue;
		assert.equal(writes, 0, "C: a second whole-table replay wrote events");
		assert.deepEqual(p.view(), view, "C: a second replay changed the view");
	}
}

describe("[hyx7k.4] Task Runs: generated evidence agrees with the oracle and keeps F2-F9", () => {
	it("holds over shuffled, duplicated and dropped evidence, alarms, raises, reattaches, same-label reconnects, restarts and whole-table replays", () => {
		fc.assert(
			fc.property(fc.array(actionArb, { maxLength: 40 }), (actions) => {
				runTrace(actions);
			}),
			{ numRuns: 300 },
		);
	});
});

describe("[hyx7k.4] F12: the same evidence in another order ends every run the same way", () => {
	type Beat = Frame | { readonly t: "wait" };
	/**
	 * Each run's own frames (a start, maybe a pause, its outcome unless it is its task's last run and
	 * stays open), lists cut at in-order positions naming each task's latest started run or else its
	 * first planned run, and waits past the off-list grace.
	 */
	const planArb = fc
		.tuple(
			fc.subarray(
				tasks.flatMap((taskId) => runIds.map((runId) => keyOf(taskId, runId))),
				{ minLength: 1 },
			),
			fc.func(fc.constantFrom("completed", "failed", "stopped", "open")),
			fc.func(fc.boolean()),
			fc.func(fc.boolean()),
			fc.array(fc.nat(100), { maxLength: 4 }),
			fc.array(fc.nat(100), { maxLength: 3 }),
		)
		.map(([keys, outcomeOf, pausesOf, ambientOf, listCuts, waitCuts]) => {
			const own = (taskId: string) =>
				keys.filter((key) => key.taskId === taskId);
			const plan = keys.map((key) => {
				const drawn = outcomeOf(id(key));
				// Only a task's last run may stay open: a resume ends the earlier one.
				const outcome =
					drawn === "open" && own(key.taskId).at(-1) !== key
						? "stopped"
						: drawn;
				const frames: Frame[] = [
					{ t: "start", task: key.taskId, run: key.runId, bg: true },
				];
				if (pausesOf(id(key)))
					frames.push({
						t: "update",
						task: key.taskId,
						run: key.runId,
						patch: { tag: "updated", paused: true },
					});
				if (outcome !== "open")
					frames.push({
						t: "end",
						task: key.taskId,
						run: key.runId,
						outcome,
					});
				return { key, outcome, frames };
			});
			const flat = plan.flatMap(({ frames }) => frames);
			const listAt = (cut: number): Beat => {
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
			const beats = flat.flatMap((frame, index): Beat[] => [
				...listCuts.filter((cut) => at(cut) === index).map(() => listAt(index)),
				...waitCuts
					.filter((cut) => at(cut) === index)
					.map(() => ({ t: "wait" as const })),
				frame,
			]);
			beats.push(
				...listCuts
					.filter((cut) => at(cut) === flat.length)
					.map(() => listAt(flat.length)),
			);
			const entryOf = (key: TaskKey): Listed[number] => ({
				key,
				taskType: "local_agent",
				description: `listed ${id(key)}`,
				ambient: ambientOf(id(key)),
			});
			return { plan, beats, entryOf };
		});
	/**
	 * A shuffle that keeps causality: a run id does not exist before its task's earlier runs
	 * started, so neither its frames nor a list naming it come first.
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
		const ready = (key: TaskKey) =>
			plan.every(
				({ key: other }) =>
					other.taskId !== key.taskId ||
					(other.runId ?? "") >= (key.runId ?? "") ||
					startedRuns.has(id(other)),
			);
		const named = (beat: Beat): readonly TaskKey[] =>
			beat.t === "wait"
				? []
				: beat.t === "list"
					? beat.keys
					: [keyOf(beat.task, beat.run)];
		const out: Beat[] = [];
		while (pending.length > 0) {
			const index = pending.findIndex((beat) => named(beat).every(ready));
			const [beat] = pending.splice(index, 1);
			assert(beat);
			if (beat.t === "start") startedRuns.add(id(keyOf(beat.task, beat.run)));
			out.push(beat);
		}
		return out;
	};
	/** Every run's final view, but for when it opened and its pause clock. */
	const finalStates = (
		beats: readonly Beat[],
		entryOf: (key: TaskKey) => Listed[number],
	) => {
		const p = pair();
		for (const beat of beats)
			if (beat.t === "wait") p.advance(offList + 1);
			else if (beat.t === "list") snapshot(p, "r1:1", beat.keys.map(entryOf));
			else p.step(p.observe("r1:1", evidenceOf(beat)));
		return new Map(
			[...runs(p.view())].map(
				([
					key,
					{
						openedAt: _openedAt,
						paused: _paused,
						pausedMs: _pausedMs,
						pausedAt: _pausedAt,
						...run
					},
				]) => [key, run],
			),
		);
	};
	it("holds for every causal shuffle, lists and alarms included", () => {
		fc.assert(
			fc.property(
				planArb,
				fc.array(fc.nat(100), { minLength: 1, maxLength: 30 }),
				({ plan, beats, entryOf }, order) => {
					const inOrder = finalStates(beats, entryOf);
					const shuffled = finalStates(causal(plan, beats, order), entryOf);
					expect(shuffled).toEqual(inOrder);
					for (const { key, outcome } of plan)
						expect(inOrder.get(id(key))).toMatchObject(
							outcome === "open"
								? { state: "open", checking: false }
								: { state: "ended", outcome },
						);
				},
			),
			{ numRuns: 300 },
		);
	});
});
