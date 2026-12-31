/**
 * The Run Ledger's Task Run traces: the oracle and the decider in lockstep, and the generator that
 * drives them. The ledger's own properties read it (task-runs.test.ts), and so does everything the
 * ledger's view feeds, so both see what a provider can say.
 */

import fc from "fast-check";
import { assert } from "vitest";
import type { ProcessEndCause } from "../../../../src/lib/contracts/stored-event.js";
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

export type Listed = Extract<Unsolicited, { kind: "tasks_snapshot" }>["tasks"];
export const offList = 60_000;
export const realOutcomes = new Set(["completed", "failed", "stopped"]);
/** hyx7k.7: how long the provider has to confirm a person's Stop of a task. */
export const stopWait = 10_000;
/** Why a run ends lost. */
export const reasons = new Set([
	"off list",
	"process ended",
	"Run ended",
	"stop unconfirmed",
]);
/** hyx7k.8: why a process Conduit asked to end is gone, which stops its runs. */
export const askedCauses = [
	"runner exited idle",
	"Conduit ended the process",
] as const;

/** The oracle and the decider in lockstep: every step agrees on its decision and view (3.1). */
export type TaskProvider = "claude" | "codex";
export function pair(provider: TaskProvider = "claude") {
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
	const told: ReturnType<typeof publicStep>[] = [];
	const step = (command: LedgerCommand) => {
		const want = expected.step(command, now);
		const got = actual.step(command, now);
		const said = publicStep(got, actual.view());
		told.push(said);
		assert.deepEqual(
			said,
			publicStep(want, expected.view()),
			`${JSON.stringify(command)} at ${now}`,
		);
		for (const { key } of actual.view().taskRuns ?? [])
			assert.equal(
				actual.stopWanted(key),
				expected.stopWanted(key),
				`K12, K13: a Stop of ${id(key)} is still wanted, after ${JSON.stringify(command)}`,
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
		/** What each step decided, and the view after it. */
		told,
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
		/** Whether a Stop of this run not yet sent would go. */
		stopWanted: (key: TaskKey) => actual.stopWanted(key),
		get events() {
			return actual.lastEventCount;
		},
		get alarmAt() {
			return actual.alarmAt;
		},
	};
}
export type Pair = ReturnType<typeof pair>;

export const keyOf = (taskId: string, runId?: string): TaskKey =>
	runId === undefined ? { taskId } : { taskId, runId };
export const id = ({ taskId, runId }: TaskKey) => `${taskId}/${runId ?? "-"}`;
export const runs = (view: LedgerView) =>
	new Map((view.taskRuns ?? []).map((run) => [id(run.key), run]));
export const task = (
	p: Pair,
	label: string,
	key: TaskKey,
	event: TaskRunEvent,
) => p.observe(label, { kind: "task_event", key, event });
export const start = (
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
export const end = (outcome: "completed" | "failed" | "stopped") =>
	({ tag: "ended", outcome }) as const;
export const update = (
	more: Omit<Extract<TaskRunEvent, { tag: "updated" }>, "tag">,
) => ({ tag: "updated", ...more }) as const;
export const listed = (keys: readonly TaskKey[]): Listed =>
	keys.map((key) => ({
		key,
		taskType: key.runId === undefined ? "local_bash" : "local_agent",
		description: `${key.taskId} ${key.runId ?? ""}`,
		ambient: false,
	}));
/** When the daemon received what the runner said: the same moment, unless it waited to be sent. */
export type Received = { readonly receivedAt?: number };
export const snapshot = (
	p: Pair,
	label: string,
	tasks: Listed,
	received: Received = {},
) => p.observe(label, { kind: "tasks_snapshot", tasks, ...received });
export const list = (
	p: Pair,
	label: string,
	keys: readonly TaskKey[],
	received?: Received,
) => snapshot(p, label, listed(keys), received);
export const confirm = (p: Pair, label: string, received: Received = {}) =>
	p.observe(label, { kind: "tasks_confirmed", ...received });
/** The provider's main thread waits for nothing more; `interrupted` when a Stop ended its turn. */
export const idle = (p: Pair, interrupted = false, label = "r1:1") =>
	p.observe(label, { kind: "main_thread_idle", interrupted });
export type TurnOutcome = "completed" | "error" | "interrupted";
/** A turn the provider starts itself: a wake Run with no input. */
export const wake = (p: Pair, label = "r1:1") =>
	p.observe(label, { kind: "turn_started" });
/** A Claude Stop's end reports no result; Codex reports nothing but one (8.3). */
export const wakeEnds = (
	p: Pair,
	outcome: TurnOutcome = "completed",
	label = "r1:1",
) => {
	if (p.provider === "codex")
		return p.observe(label, { kind: "result", outcome });
	if (outcome !== "interrupted") p.observe(label, { kind: "result", outcome });
	return p.observe(label, { kind: "turn_ended" });
};
export const main = (p: Pair, eventId: string, event: MainRunEvent) =>
	p.step({
		verb: "observe",
		observation: { tag: "Main", eventId, ...event },
	});
/** hyx7k.9: the runs in the Restart Note, by key: "pending", or the Run taking it to the agent. */
export const noted = (view: LedgerView) =>
	Object.fromEntries(
		(view.taskRuns ?? []).flatMap(({ key, restartNote }) =>
			restartNote ? [[id(key), restartNote.runId ?? "pending"]] : [],
		),
	);
/** An input's Run, requested of main: `main-<inputId>`. `noteInputId`: it takes the Restart Note. */
export const requestRun = (
	p: Pair,
	inputId: string,
	delivery: "queue" | "steer" = "queue",
	noteInputId?: string,
) => {
	const runId = `main-${inputId}`;
	p.step({ verb: "admit", inputId, delivery, request: { text: inputId } });
	main(p, `requested-${runId}`, {
		kind: "run_requested",
		runId,
		inputId,
		direct: false,
		...(noteInputId !== undefined && { noteInputId }),
	});
	return runId;
};
export const answer = (p: Pair, runId: string, evidence: Evidence) =>
	p.step({
		verb: "observe",
		observation: {
			tag: "Answer",
			token: `hold-${runId}` as SendToken,
			...evidence,
		},
	});
/** The runner hands an input's Run to the provider. */
export const dispatch = (p: Pair, runId: string, runnerId = "r1") =>
	answer(p, runId, {
		kind: "run_dispatched",
		runId,
		runnerId,
		commandId: `cmd-${runId}`,
		transmission: 1,
	});
export const terminal = (
	p: Pair,
	runId: string,
	outcome: TurnOutcome = "completed",
) => main(p, `terminal-${runId}`, { kind: "run_terminal", runId, outcome });
export const stop = (
	p: Pair,
	commandId = "stop",
	deadlineAt: number | null = null,
) =>
	p.step({
		verb: "control",
		control: { kind: "stop", commandId, deadlineAt },
	});
/** A person's Stop of running tasks, decided `late` ms after they asked. */
export const stopTasks = (
	p: Pair,
	named: "all" | readonly TaskKey[],
	late = 0,
) =>
	p.step({
		verb: "control",
		control: {
			kind: "stop_tasks",
			tasks: named,
			deadlineAt: p.now + stopWait - late,
		},
	});
/** hyx7k.8: the provider process of a query is gone: asked, or killed. */
export const queryEnds = (p: Pair, asked: boolean, label = "r1:1") =>
	p.step({
		verb: "settle",
		settlement: { kind: "query_ended", label, asked },
	});
/** The runner is gone, and why; an event from before hyx7k.8 does not say. */
export const processLost = (
	p: Pair,
	cause?: ProcessEndCause,
	runnerId = "r1",
) =>
	p.step({
		verb: "settle",
		settlement: {
			kind: "process_lost",
			runnerId,
			retiredAt: p.now,
			...(cause && { cause }),
		},
	});
/** The native session is over: a delete, or a provider that lost it. */
export const sessionOver = (p: Pair) =>
	p.step({
		verb: "settle",
		settlement: { kind: "session_ended", cause: "native_session_vanished" },
	});
/** A person ends the session, whatever still runs in it: its end_session goes to the provider. */
export const endSession = (
	p: Pick<Pair, "step" | "view">,
	commandId = "end",
) => {
	p.step({
		verb: "control",
		control: { kind: "end", commandId, deadlineAt: null },
	});
	const gate = p.view().pendingConfirm;
	if (gate?.step === "end_session")
		p.step({
			verb: "control",
			control: {
				kind: "confirm_escalation",
				snapshotEntry: gate.snapshotEntry,
			},
		});
};
/** The provider says the session it was asked to end is over. */
export const sessionEnded = (p: Pick<Pair, "step">, commandId = "end") =>
	p.step({
		verb: "observe",
		observation: {
			tag: "Answer",
			token: `${commandId}:1` as SendToken,
			kind: "effect_outcome",
			outcome: { tag: "succeeded" },
			transmission: { commandId, transmission: 1 },
		},
	});
export const shown = (view: LedgerView) => {
	assert(view.tasks.tag !== "unknown", "the session's tasks are Known");
	return view.tasks.tag === "live"
		? view.tasks.tasks.map(({ key }) => id(key))
		: [];
};

// ---------------------------------------------------------------------------------------------
// Generated traces: what the provider says is repeated, missing, late and out of order, with and
// without run ids. The runner delivers every fact once and in order (8.3), so no trace delivers one
// twice. Mixed in are confirmations, alarms, replaced queries, reattaches, a fresh process, daemon
// restarts, and daemon starts whose alarms, due while it was down, come before the runner's reattach.

export const tasks = ["a", "b"] as const;
export const runIds = ["r1", "r2", "r3"] as const;
export type Frame =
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
export type Action =
	| Frame
	/** Said at an earlier query; `replaced`: by the process a fresh one replaced, once there is one. */
	| { readonly t: "older"; readonly frame: Frame; readonly replaced: boolean }
	| { readonly t: "raise" | "reattach" | "reconnect" | "restart" }
	/** hyx7k.8: the query's process is gone, told at its own label or once the next one is known. */
	| {
			readonly t: "queryEnds";
			readonly asked: boolean;
			readonly older: boolean;
	  }
	/** Another process serves the session. The old one's loss, and why, comes first where it is told. */
	| { readonly t: "fresh"; readonly cause?: ProcessEndCause | undefined }
	/** The provider says an earlier frame twice more; counted back from the latest. */
	| { readonly t: "repeat"; readonly back: number }
	/** The host confirms, at the current query or an earlier one. */
	| { readonly t: "confirm"; readonly older: boolean }
	/** The main Run: a turn the provider starts, an input's, a Stop, and its end. */
	| { readonly t: "wake" | "stop" }
	/** `notes`: the message can take a Restart Note: no command, and no hidden continuation. */
	| { readonly t: "input"; readonly notes: boolean }
	/** The provider turns the running input away, before its agent has it. */
	| { readonly t: "refuse" }
	/** hyx7k.9: word of an ended input, counted back from the latest: its agent had it, or never did. */
	| { readonly t: "late"; readonly back: number; readonly had: boolean }
	/** hyx7k.7: a person stops tasks; `late` as a replay of an old Stop decides it. */
	| {
			readonly t: "stopTasks";
			readonly named: "all" | readonly TaskKey[];
			readonly late: number;
	  }
	| { readonly t: "sessionOver" }
	/** An end_session goes to the provider, and later the provider's success for the oldest one. */
	| { readonly t: "endSession" | "sessionEnded" }
	| { readonly t: "turnEnd"; readonly outcome: TurnOutcome }
	/** The main thread waits for nothing more, said at the current query or an earlier one. */
	| {
			readonly t: "idle";
			readonly interrupted: boolean;
			readonly older: boolean;
	  }
	/** `down`: the daemon stops, `ms` pass, and it starts with its runner yet to reattach. */
	| { readonly t: "wait" | "down"; readonly ms: number };

export const taskArb = fc.constantFrom(...tasks);
export const runArb = fc.option(fc.constantFrom(...runIds), {
	nil: undefined,
	freq: 6,
});
export const nameArb = fc.constantFrom("name 1", "name 2", "name 3");
export const inputArb = fc
	.nat(3)
	.map((n) => ({ t: "input" as const, notes: n > 0 }));
/** hyx7k.9: what an ended input's hold says, which may come long after its Run ended. */
export const lateArb = fc.record({
	t: fc.constant("late" as const),
	back: fc.nat(2),
	had: fc.boolean(),
});
export const turnOutcomes = ["completed", "error", "interrupted"] as const;
export const turnEndArb = fc
	.constantFrom(...turnOutcomes)
	.map((outcome) => ({ t: "turnEnd" as const, outcome }));
export const frameArb: fc.Arbitrary<Frame> = fc.oneof(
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
export const actionArb: fc.Arbitrary<Action> = fc.oneof(
	{ weight: 12, arbitrary: frameArb },
	{
		weight: 2,
		arbitrary: fc.record({
			t: fc.constant("older" as const),
			frame: frameArb,
			replaced: fc.boolean(),
		}),
	},
	{
		weight: 3,
		arbitrary: fc
			.constantFrom(1_000, stopWait - 1, stopWait, 30_000, offList + 1)
			.map((ms) => ({ t: "wait" as const, ms })),
	},
	{
		weight: 2,
		arbitrary: fc
			.constantFrom(1_000, stopWait, offList + 1)
			.map((ms) => ({ t: "down" as const, ms })),
	},
	{
		weight: 6,
		arbitrary: fc.record({
			t: fc.constant("stopTasks" as const),
			named: fc.oneof(
				fc.constant("all" as const),
				fc.subarray(
					tasks.flatMap((taskId) =>
						runIds.map((runId) => keyOf(taskId, runId)),
					),
					{ minLength: 1 },
				),
			),
			late: fc.constantFrom(0, 0, 0, stopWait * 2),
		}),
	},
	{ weight: 1, arbitrary: fc.constant({ t: "sessionOver" as const }) },
	{ weight: 1, arbitrary: lateArb },
	{
		weight: 3,
		arbitrary: fc.constantFrom(
			{ t: "endSession" as const },
			{ t: "sessionEnded" as const },
		),
	},
	{
		weight: 4,
		arbitrary: fc.constantFrom(
			{ t: "raise" as const },
			{ t: "reattach" as const },
			{ t: "reconnect" as const },
			{ t: "restart" as const },
		),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			t: fc.constant("queryEnds" as const),
			asked: fc.boolean(),
			older: fc.nat(3).map((n) => n === 0),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			t: fc.constant("fresh" as const),
			cause: fc.constantFrom(undefined, "process ended", ...askedCauses),
		}),
	},
	{
		weight: 1,
		arbitrary: inputArb,
	},
	{
		weight: 4,
		arbitrary: fc.constantFrom(
			{ t: "wake" as const },
			{ t: "refuse" as const },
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
export const turnArb: fc.Arbitrary<Action[]> = fc
	.tuple(
		fc.oneof(fc.constant({ t: "wake" as const }), inputArb),
		fc.array(actionArb, { maxLength: 5 }),
		inputArb.chain((input) => fc.subarray([input, { t: "stop" as const }])),
		fc.constantFrom(...turnOutcomes),
	)
	.map(([begin, during, before, outcome]) => [
		begin,
		...during,
		...before,
		{ t: "idle", interrupted: outcome === "interrupted", older: false },
		{ t: "turnEnd", outcome },
	]);
/**
 * K12, K13: a process with a stopped run is replaced by one that uses the task id again and has its
 * run stopped too, while the first still reports. Any step may be missing.
 */
export const replacedArb: fc.Arbitrary<Action[]> = fc
	.record({
		task: taskArb,
		first: fc.constantFrom(...runIds),
		again: fc.constantFrom(...runIds),
		late: fc.oneof(
			{
				weight: 3,
				arbitrary: fc.record({
					t: fc.constant("end" as const),
					task: taskArb,
					run: fc.constantFrom(...runIds),
					outcome: fc.constantFrom("completed", "stopped" as const),
				}),
			},
			{ weight: 1, arbitrary: frameArb },
		),
	})
	.chain(({ task, first, again, late }) => {
		const starts = (run: string): Action => ({
			t: "start",
			task,
			run,
			bg: true,
		});
		const stops = (run: string): Action => ({
			t: "stopTasks",
			named: [keyOf(task, run)],
			late: 0,
		});
		const reports: Action = {
			t: "older",
			frame: late.t === "list" ? late : { ...late, task },
			replaced: true,
		};
		const passes: Action = { t: "wait", ms: stopWait };
		return fc.subarray(
			[
				starts(first),
				stops(first),
				passes,
				{ t: "fresh" },
				reports,
				starts(again),
				reports,
				stops(again),
				reports,
				passes,
			],
			{ minLength: 5 },
		);
	});
/** hyx7k.8: a replaced query's end, then the next query's first fact, which may be anything. */
export const replacingArb: fc.Arbitrary<Action[]> = fc
	.tuple(
		fc.boolean(),
		fc.constantFrom({ t: "raise" as const }, { t: "reattach" as const }),
		fc.array(actionArb, { maxLength: 3 }),
	)
	.map(([asked, next, after]) => [
		{ t: "queryEnds", asked, older: false },
		next,
		...after,
	]);
/**
 * hyx7k.9: work lost to a death nobody asked for, then a message, its end, what is learned of it
 * late, with other messages between, and another message.
 */
export const crashArb: fc.Arbitrary<Action[]> = fc
	.tuple(
		fc.array(frameArb, { minLength: 1, maxLength: 4 }),
		fc.boolean(),
		inputArb,
		fc.array(actionArb, { maxLength: 3 }),
		fc.oneof(fc.constant({ t: "refuse" as const }), turnEndArb),
		fc.array(fc.oneof(lateArb, inputArb, turnEndArb), { maxLength: 4 }),
	)
	.map(([before, asked, input, during, ends, late]) => [
		...before,
		{ t: "queryEnds", asked, older: false },
		input,
		...during,
		ends,
		...late,
		{ t: "input", notes: true },
	]);
export const traceArb = fc
	.array(
		fc.oneof(
			{ weight: 6, arbitrary: actionArb.map((action) => [action]) },
			{ weight: 1, arbitrary: replacingArb },
			{ weight: 1, arbitrary: turnArb },
			{ weight: 1, arbitrary: replacedArb },
			{ weight: 1, arbitrary: crashArb },
		),
		{ maxLength: 40 },
	)
	.map((parts) => parts.flat());

export const evidenceOf = (frame: Frame, now: number): Unsolicited => {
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
export const cameBefore = (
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
export type Waits = ReadonlyMap<string, "main" | "parent">;

/** E1-E5, E7, E9: which open runs a step may and must end with what waits for them, and how. */
export function checkRunEnds(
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
		if (run.state !== "ended") {
			assert(!withParent, `E5: ${key} outlived the run that waits for it`);
			assert(!withMain, `E1: ${key} outlived the main thread's idle`);
			continue;
		}
		if (before.get(key)?.state === "ended") continue;
		if (run.reason !== "Run ended") continue;
		assert(withParent || withMain, `E3, E4, E9: ${key} ended with no cause`);
		// K5: one a person had stopped is stopped, whatever its waiter's end gives an open run.
		const stopped =
			before.get(key)?.state === "stopping" ||
			(withMain ? idle.interrupted : parent?.outcome === "stopped");
		assert.equal(
			run.outcome,
			stopped ? "stopped" : "lost",
			`E2: ${key}'s outcome`,
		);
	}
}

/** K1-K9, K12, K13: what a step may do to each run a person had stopped, whose deadlines are `asked`. */
export function checkStops(
	before: ReadonlyMap<string, LedgerTaskRun>,
	after: ReadonlyMap<string, LedgerTaskRun>,
	asked: ReadonlyMap<string, number>,
	alarmAt: number | undefined,
	wanted: (key: TaskKey) => boolean | undefined,
) {
	for (const [key, run] of after) {
		assert(
			run.state !== "stopping" || wanted(run.key),
			`K12: the Stop of ${key} would never be sent`,
		);
		const reused = [...after.values()].some(
			(other) =>
				other !== run &&
				other.state !== "ended" &&
				other.key.taskId === run.key.taskId,
		);
		assert(
			!reused || !wanted(run.key),
			`K13: a Stop of ${key} would stop another run of its task`,
		);
		const was = before.get(key);
		const deadline = asked.get(key);
		const unconfirmed =
			run.outcome === "lost" && run.reason === "stop unconfirmed";
		assert(
			run.state !== "stopping" || deadline !== undefined,
			`K1: ${key} is stopping and nobody asked`,
		);
		if (deadline === undefined) {
			assert(!unconfirmed, `K4: ${key} was never asked to stop`);
			continue;
		}
		assert.notEqual(run.state, "open", `K1: ${key} forgot its Stop`);
		assert(!run.checking, `K2: ${key} is stopping and reads checking`);
		assert.notEqual(run.outcome, "failed", `K6: stopped ${key} reads failed`);
		if (run.state === "stopping")
			assert(
				alarmAt === undefined || deadline > alarmAt,
				`K3: ${key} outlived its deadline`,
			);
		if (was?.state !== "stopping" || run.state !== "ended") continue;
		assert(
			run.outcome !== "lost" || unconfirmed,
			`K5: stopped ${key} ended lost "${run.reason}"`,
		);
		assert(
			!unconfirmed || (alarmAt !== undefined && deadline <= alarmAt),
			`K3: ${key} went unconfirmed before its deadline`,
		);
	}
}

/** Q1, Q2, Q4, Q5: a process's end leaves no run of its runner open, and each says why it ended. */
export function checkProcessEnd(
	before: ReadonlyMap<string, LedgerTaskRun>,
	after: ReadonlyMap<string, LedgerTaskRun>,
	cause: ProcessEndCause,
) {
	for (const [key, run] of after) {
		const was = before.get(key);
		if (was === undefined || was.state === "ended") {
			// F7 says what its Restart Note does, which its Run's end may settle in the same step.
			assert.deepEqual(
				{ ...run, restartNote: undefined },
				was && { ...was, restartNote: undefined },
				`Q4: ${key} had already ended`,
			);
			continue;
		}
		const lost = cause === "process ended" && was.state === "open";
		assert.deepEqual(
			[run.state, run.outcome, run.reason],
			["ended", lost ? "lost" : "stopped", cause],
			`Q1, Q2: ${key} after its process ended`,
		);
	}
}

/** Checks every generated step: F2, F3, F6, F9, N1, N2, N4, N5, N7, N8, N19, E1-E5, E7, E9. */
export function checkStep(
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
	const open = [...after.values()].filter(({ state }) => state !== "ended");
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

/** `seen` is told the view after every step, when it holds. */
export function runTrace(
	provider: TaskProvider,
	actions: readonly Action[],
	seen?: (view: LedgerView) => void,
): Pair {
	const p = pair(provider);
	let runner = 1;
	let querySeq = 1;
	let unknown = false;
	/** hyx7k.14: the current query's last list had an entry naming no open run, not ambient. */
	let marked = false;
	/** hyx7k.8: the current query is over, so the next one starts with nothing. */
	let over = false;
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
	/** hyx7k.7: when each run a person stopped goes unconfirmed. */
	const asked = new Map<string, number>();
	/** Each end_session the provider has yet to answer, with the runs held when it was issued. */
	const ending = new Map<string, ReadonlySet<string>>();
	let ends = 0;
	let inputs = 0;
	/** hyx7k.9: the runs a death lost, and every input's Run, with those it took word of. */
	const owed = new Set<string>();
	const sent: {
		readonly runId: string;
		readonly note?: string;
		readonly told: readonly string[];
		handed: boolean;
		/** Its agent said it had it, which no later word takes back. */
		had: boolean;
		died: boolean;
		ended: boolean;
	}[] = [];
	const reached = (run: (typeof sent)[number]) => run.had || run.handed;
	/** What F7 says of an owed run: "pending", the open Run taking it, or nothing once told. */
	const noteOf = (key: string) => {
		const taker = sent.filter(({ told }) => told.includes(key)).at(-1);
		if (taker === undefined) return "pending";
		if (!taker.ended) return taker.runId;
		return reached(taker) && !taker.died ? undefined : "pending";
	};
	/** A message goes to the engine, which gives its Run the pending note, if there is one. */
	const send = (notes: boolean) => {
		const inputId = `input-${++inputs}`;
		const told = notes
			? [...owed].filter((key) => noteOf(key) === "pending")
			: [];
		const note = told.length > 0 ? `note-${inputId}` : undefined;
		const runId = requestRun(p, inputId, "queue", note);
		sent.push({
			runId,
			...(note !== undefined && { note }),
			told,
			handed: false,
			had: false,
			died: false,
			ended: false,
		});
		return runId;
	};
	const dispatched = new Set<string>();
	const runInput = (runId: string) => {
		dispatch(p, runId, `r${runner}`);
		dispatched.add(runId);
		const input = sent.find((run) => run.runId === runId);
		if (input) {
			input.handed = true;
			// Its session is over, so its send ended it.
			input.ended = p.endedRuns.some((run) => run.runId === runId);
		}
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
		"stopTasks",
		"sessionOver",
		"endSession",
		"sessionEnded",
	]);
	const olderLabel = (replaced = false) =>
		querySeq > 1 && !(replaced && runner > 1)
			? `r${runner}:${querySeq - 1}`
			: runner > 1
				? "r1:1"
				: undefined;
	const current = (evidence: Unsolicited) => {
		p.observe(labelNow(), evidence);
		if (evidence.kind !== "tasks_snapshot") return;
		unknown = false;
		const open = [...runs(p.view()).values()].flatMap(({ key, state }) =>
			state === "ended" ? [] : [key.taskId],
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
		/** hyx7k.9: the runs open just before a death nobody asked for. */
		let died: ReadonlyMap<string, LedgerTaskRun> | undefined;
		let frame: Frame | undefined;
		let idled: { readonly interrupted: boolean } | undefined;
		let retired = false;
		switch (action.t) {
			case "raise":
				querySeq++;
				unknown = !over;
				marked = false;
				over = false;
				p.observe(labelNow(), { kind: "activity" });
				break;
			case "reattach":
				querySeq++;
				marked = false;
				over = false;
				reconnect();
				break;
			case "queryEnds": {
				const label = action.older ? olderLabel() : labelNow();
				if (label === undefined) continue;
				// After any reconnect above, which may change the runs by itself.
				const attached = runs(p.view());
				queryEnds(p, action.asked, label);
				if (label.startsWith(`r${runner}:`)) {
					checkProcessEnd(
						attached,
						runs(p.view()),
						action.asked ? "Conduit ended the process" : "process ended",
					);
					if (!action.asked) died = attached;
				} else
					assert.deepEqual(runs(p.view()), attached, "Q8: a retired runner");
				if (label === labelNow()) {
					unknown = false;
					marked = false;
					over = true;
				}
				silent(() => queryEnds(p, action.asked, label), "Q4: a query's end");
				break;
			}
			case "reconnect":
				reconnect();
				break;
			case "fresh":
				if (runner > 1) continue;
				runner = 2;
				querySeq = 1;
				unknown = false;
				marked = false;
				over = false;
				detached = false;
				// A start that comes first is a death nobody told of.
				if ((action.cause ?? "process ended") === "process ended")
					died = before;
				if (action.cause !== undefined) {
					processLost(p, action.cause);
					checkProcessEnd(before, runs(p.view()), action.cause);
				}
				p.started(labelNow());
				for (const run of p.view().taskRuns ?? []) {
					assert.equal(run.state, "ended", `N7: ${id(run.key)} stayed open`);
					assert(
						!p.stopWanted(run.key),
						`K13: ${id(run.key)}'s runner is gone`,
					);
				}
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
				const runId = send(action.notes);
				if (turn === undefined) runInput(runId);
				else queued = runId;
				break;
			}
			case "refuse": {
				const input = sent.find((run) => run.runId === turn?.runId);
				if (turn === undefined || input === undefined) continue;
				answer(p, turn.runId, { kind: "run_released", reason: "NotSent" });
				input.handed = false;
				turn.end("error");
				break;
			}
			case "late": {
				const input = sent.filter((run) => run.ended).at(-1 - action.back);
				if (input === undefined || !dispatched.has(input.runId)) continue;
				answer(
					p,
					input.runId,
					action.had
						? { kind: "input_accepted" }
						: { kind: "run_released", reason: "NotSent" },
				);
				if (action.had) input.had = true;
				else input.handed = false;
				break;
			}
			case "stop":
				if (turn === undefined) continue;
				stop(p, `stop-${p.endedRuns.length}-${turn.runId}`);
				break;
			case "stopTasks": {
				const { named } = action;
				const deadline = p.now + stopWait - action.late;
				const stopped = stopTasks(p, named, action.late);
				if (stopped.tag === "Rejected") {
					assert.deepEqual(runs(p.view()), before, "K7: a refused Stop acted");
					break;
				}
				const reached = [...before.values()].filter(
					({ key, state, backgrounded }) =>
						state === "open" &&
						(named === "all"
							? backgrounded
							: named.some((other) => id(other) === id(key))),
				);
				for (const { key } of reached) asked.set(id(key), deadline);
				assert.deepEqual(
					stopped.effects
						.map(({ effect }) =>
							effect.kind === "stop_task" ? id(effect.key) : effect.kind,
						)
						.sort(),
					reached.map(({ key }) => id(key)).sort(),
					"K7, K8: a Stop asks the provider once for each open run it reaches",
				);
				silent(() => stopTasks(p, named), "K8: a second Stop");
				break;
			}
			case "sessionOver":
				sessionOver(p);
				owed.clear();
				for (const [key, run] of runs(p.view()))
					if (before.get(key)?.state !== "ended") {
						assert.equal(run.state, "ended", `K9: ${key} outlived its session`);
						assert.equal(run.outcome, "stopped", `K9: ${key}'s outcome`);
					}
				break;
			case "endSession":
				endSession(p, `end-${++ends}`);
				break;
			case "sessionEnded": {
				const [oldest] = ending;
				if (oldest === undefined) continue;
				const [commandId, held] = oldest;
				ending.delete(commandId);
				sessionEnded(p, commandId);
				for (const key of held) owed.delete(key);
				for (const [key, run] of runs(p.view())) {
					const was = before.get(key);
					if (was === undefined || was.state === "ended") continue;
					if (held.has(key))
						assert.deepEqual(
							[run.state, run.outcome, run.reason],
							["ended", "stopped", "Conduit ended the process"],
							`K14: ${key} outlived the end_session issued after it`,
						);
					else if (run.reason !== "Run ended")
						assert.deepEqual(run, was, `K15: ${key} opened after it`);
				}
				break;
			}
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
				const label = olderLabel(action.replaced);
				if (label === undefined) continue;
				retired = !label.startsWith(`r${runner}:`);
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
		for (const [key, run] of died ?? [])
			if (run.state === "open" && !run.ambient) owed.add(key);
		if (died !== undefined)
			for (const run of sent)
				if (!run.ended && dispatched.has(run.runId)) run.died = true;
		for (const [key, { outcome }] of runs(p.view()))
			if (outcome !== undefined && realOutcomes.has(outcome)) owed.delete(key);
		for (const run of sent)
			run.ended ||= ended.some(({ runId }) => runId === run.runId);
		assert.deepEqual(
			p.view().unreadNotes ?? [],
			sent.flatMap((run) =>
				run.note !== undefined && run.ended && !reached(run) ? [run.note] : [],
			),
			"T9: the notes of the ended Runs whose agent never had them",
		);
		assert.deepEqual(
			noted(p.view()),
			Object.fromEntries(
				[...owed].flatMap((key) => {
					const note = noteOf(key);
					return note === undefined ? [] : [[key, note]];
				}),
			),
			"F7: the note is the runs a death nobody asked for lost, until the agent is told",
		);
		const turnEnd = ended.find(({ runId }) => runId === running?.runId);
		// The first start to say so stands; a retired runner's says nothing.
		if (frame?.t === "start" && frame.awaitedBy !== undefined && !retired) {
			const key = id(keyOf(frame.task, frame.run));
			if (!waits.has(key)) waits.set(key, frame.awaitedBy);
		}
		// One may wait for its confirm and go later, as its tasks end.
		for (const issued of p.view().live)
			if (
				issued.tag === "Main" &&
				issued.effect.kind === "end_session" &&
				!ending.has(issued.commandId)
			)
				ending.set(issued.commandId, new Set(runs(p.view()).keys()));
		checkStops(
			before,
			runs(p.view()),
			asked,
			action.t === "wait" || action.t === "down" ? p.now : undefined,
			p.stopWanted,
		);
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
		seen?.(p.view());
		if (turnEnd !== undefined) turn = undefined;
		if (queued !== undefined && ended.some(({ runId }) => runId === queued))
			queued = undefined;
		if (turn === undefined && queued !== undefined) {
			runInput(queued);
			queued = undefined;
		}
	}
	return p;
}

/** Every fact of every run but its off-list check, which a list that settles Unknown restarts. */
export const factsOf = (view: LedgerView) =>
	(view.taskRuns ?? []).map(({ checking: _checking, ...facts }) => facts);
