// How a turn's Task Runs show: `turnRows` picks the runs, each run says its own state, and the tool
// row that launched it adds its progress. Read once per turn for the turn card and its step rows.

import type { RootTaskRun } from "../../contracts/root-tasks.js";
import { activeRuns, runKey, turnRows } from "../../root-tasks.js";
import type { ToolEndedBy } from "../../shared-types.js";
import type { ToolMessage } from "../types.js";
import {
	TASK_GROUPS,
	type TaskGroup,
	type TaskKind,
	taskKind,
} from "./task-kinds.js";
import { ensureCanonical } from "./tool-summarizers/ensure-canonical.js";
import { fmtDuration, fmtTokens, plural, type Turn } from "./turns.js";

/** A stopped run and a lost one were both cut short; a lost one says why. */
export type LaunchOutcome = "completed" | "failed" | "interrupted";

export type LaunchState =
	| { readonly kind: "foreground" }
	| { readonly kind: "running" }
	| { readonly kind: "paused" }
	| {
			readonly kind: "finished";
			readonly outcome: LaunchOutcome;
			readonly reason?: string;
	  };

/** What ended a tool that has no outcome of its own. */
export const ENDED_BY_LABEL: Readonly<Record<ToolEndedBy, string>> = {
	run: "Ended by the run",
	delisted: "No longer listed",
	lost: "Lost",
};

export interface TurnTask {
	/** Its run's key: a resumed task has a row for each of its runs. */
	readonly id: string;
	/** The provider's id for the task, which Stop and the task drawer name it by. */
	readonly taskId: string;
	readonly kind: TaskKind;
	readonly title: string;
	/** The shell command, agent type or workflow name, when known. */
	readonly detail?: string;
	readonly state: LaunchState;
	/** What a running task is doing now, e.g. "Running pnpm test". */
	readonly step?: string;
	/** What `elapsed` reads; nothing else should. */
	readonly timing: {
		readonly startedAt: number;
		readonly endTime: number | undefined;
		readonly pausedMs: number;
		readonly pausedAt: number | undefined;
		readonly durationMs: number | undefined;
	};
	readonly tokens?: number;
	readonly toolCalls?: number;
	readonly childSessionId?: string;
	/** What a subagent was asked to do. */
	readonly prompt?: string;
	/** The launching Step, as transcript anchors name it; absent when no tool call launched the run. */
	readonly stepRef?: { readonly messageId: string; readonly partId?: string };
	/** Open runs under this one, parents first: what its row lists and Stop ends with it. */
	readonly nested: readonly RootTaskRun[];
}

export interface TurnTasks {
	/** Unfinished tasks by kind, in TASK_GROUPS order. */
	readonly groups: readonly {
		readonly kind: TaskGroup;
		readonly tasks: readonly TurnTask[];
		/** How many of them are not paused, which is what the badge and chips count. */
		readonly running: number;
	}[];
	readonly finished: readonly TurnTask[];
	/**
	 * Every backgrounded task by the row that shows its launch: the tool call that launched it, or
	 * for one in `uncalled` a row of its own, under its own id. Ambient tasks are here alone.
	 */
	readonly byCall: ReadonlyMap<string, TurnTask>;
	readonly uncalled: readonly TurnTask[];
}

export const NO_TASKS: TurnTasks = {
	groups: [],
	finished: [],
	byCall: new Map(),
	uncalled: [],
};

export const turnStart = (turn: Turn | undefined): number | undefined =>
	turn?.user?.createdAt ?? turn?.segments[0]?.activity[0]?.createdAt;

const kindOf = (run: RootTaskRun): TaskKind =>
	taskKind({ type: run.taskType, kind: run.kind });

/** A shell its agent waits on is an ordinary step; a subagent is a task either way. */
const isListed = (run: RootTaskRun): boolean =>
	!run.ambient && (run.backgrounded || kindOf(run).group === "subagent");

/** The tasks of one turn, from its session's `runs`; `until` is when the next turn starts. */
export function turnTasks(
	turn: Turn,
	runs: readonly RootTaskRun[],
	until: number,
): TurnTasks {
	const tools = new Map(
		turn.segments.flatMap((segment) =>
			segment.activity.flatMap((part) =>
				part.type === "tool" ? [[part.id, part] as const] : [],
			),
		),
	);
	const rows = turnRows(runs, {
		calls: new Set(tools.keys()),
		from: turnStart(turn) ?? until,
		until,
	}).map(({ run, nested }) => ({
		run,
		task: turnTask(
			run,
			nested.filter(isListed),
			tools.get(run.toolCallId ?? ""),
		),
	}));
	const listed = rows.filter(({ run }) => isListed(run));
	const tasksOf = (kept: typeof rows) => kept.map(({ task }) => task);
	const open = listed.filter(({ run }) => run.state !== "ended");
	return {
		groups: TASK_GROUPS.map((kind) => {
			const group = open.filter(({ task }) => task.kind.group === kind);
			return {
				kind,
				tasks: tasksOf(group),
				running: activeRuns(group.map(({ run }) => run)).length,
			};
		}).filter((group) => group.tasks.length > 0),
		finished: tasksOf(listed.filter(({ run }) => run.state === "ended")),
		byCall: new Map(
			rows
				.filter(({ run }) => run.backgrounded)
				.map(({ run, task }) => [run.toolCallId ?? task.id, task]),
		),
		uncalled: tasksOf(
			listed.filter(
				({ run }) => run.backgrounded && run.toolCallId === undefined,
			),
		),
	};
}

function launchState(run: RootTaskRun): LaunchState {
	if (run.state !== "ended")
		return {
			kind: run.paused ? "paused" : run.backgrounded ? "running" : "foreground",
		};
	switch (run.outcome) {
		case "failed":
			return { kind: "finished", outcome: "failed" };
		case "stopped":
			return { kind: "finished", outcome: "interrupted" };
		case "lost":
			return {
				kind: "finished",
				outcome: "interrupted",
				reason: run.reason ?? "lost",
			};
		default:
			return { kind: "finished", outcome: "completed" };
	}
}

const NO_METADATA: Readonly<Record<string, unknown>> = {};

/** The first of `keys` that holds a number. */
const numberIn = (
	meta: Readonly<Record<string, unknown>>,
	...keys: readonly string[]
) =>
	keys
		.map((key) => meta[key])
		.find((value): value is number => typeof value === "number");

/** What the launching call's own progress says of the run it launched. */
function progressOf(tool: ToolMessage | undefined, run: RootTaskRun) {
	const meta = tool?.metadata ?? NO_METADATA;
	const step = [
		meta["currentStep"] ?? meta["activeToolName"],
		meta["lastToolName"],
	].find((value) => typeof value === "string" && value !== run.description);
	const tokens = numberIn(meta, "taskTotalTokens", "totalTokens");
	const toolCalls = numberIn(meta, "taskToolUses", "toolUses");
	return {
		endTime: numberIn(meta, "endTime"),
		durationMs: numberIn(meta, "taskDurationMs"),
		counts: {
			...(tokens ? { tokens } : {}),
			...(toolCalls ? { toolCalls } : {}),
		},
		...(typeof step === "string" && step ? { step } : {}),
	};
}

/** The launching call itself: what it asked for, and where the transcript has it. */
function launchOf(tool: ToolMessage): Pick<TurnTask, "prompt" | "stepRef"> {
	const input = ensureCanonical(tool.name, tool.input);
	const prompt = input.tool === "Task" ? input.prompt : undefined;
	// Transcript step uuids read "<message id>/<part id>".
	const [messageId = "", partId] = tool.uuid.split(/\/(.*)/s);
	return {
		...(prompt ? { prompt } : {}),
		stepRef: partId === undefined ? { messageId } : { messageId, partId },
	};
}

function turnTask(
	run: RootTaskRun,
	nested: readonly RootTaskRun[],
	tool: ToolMessage | undefined,
): TurnTask {
	const { step, counts, endTime, durationMs } = progressOf(tool, run);
	const state = launchState(run);
	return {
		id: runKey(run.key),
		taskId: run.key.taskId,
		kind: kindOf(run),
		title: run.description,
		...(run.detail ? { detail: run.detail } : {}),
		state,
		...(isRunning(state) && step ? { step } : {}),
		timing: {
			startedAt: run.openedAt,
			endTime,
			pausedMs: run.pausedMs,
			pausedAt: run.pausedAt,
			durationMs,
		},
		...counts,
		...(run.childSessionId ? { childSessionId: run.childSessionId } : {}),
		...(tool && launchOf(tool)),
		nested,
	};
}

const isRunning = (state: LaunchState) =>
	state.kind === "running" || state.kind === "foreground";

/** How long the task has run, or ran. Undefined once it ended with no way to know. */
export function elapsed(task: TurnTask, now: number): number | undefined {
	const { startedAt, endTime, pausedMs, pausedAt, durationMs } = task.timing;
	const time =
		task.state.kind === "finished"
			? (durationMs ??
				(endTime === undefined ? undefined : endTime - startedAt - pausedMs))
			: Math.min(now, pausedAt ?? now) - startedAt - pausedMs;
	return time === undefined ? undefined : Math.max(0, time);
}

export function launchStatus(state: LaunchState): string {
	switch (state.kind) {
		case "foreground":
		case "running":
			return "running";
		case "paused":
			return "paused";
		case "finished":
			if (state.outcome === "completed") return "done";
			return state.reason === undefined
				? state.outcome
				: `${state.outcome}: ${state.reason}`;
	}
}

/** "done · 18s"; a running task shows only its time, which ticks live. */
export function launchMeta(task: TurnTask, now: number): string {
	const time = elapsed(task, now);
	return [
		isRunning(task.state) ? "" : launchStatus(task.state),
		time === undefined ? "" : fmtDuration(time),
	]
		.filter(Boolean)
		.join(" · ");
}

/** "24k tokens · 6 tools": what the task used, the first thing to go when narrow. */
export function launchUsage(task: TurnTask): string {
	return [
		task.tokens === undefined ? "" : `${fmtTokens(task.tokens)} tokens`,
		plural(task.toolCalls ?? 0, "tool"),
	]
		.filter(Boolean)
		.join(" · ");
}

export const hasTasks = (tasks: TurnTasks) =>
	tasks.groups.length + tasks.finished.length > 0;

/** The launching row of a task in `uncalled`, which `byCall` holds under the same id. */
export const launchRow = (task: TurnTask): ToolMessage => ({
	type: "tool",
	uuid: task.id,
	id: task.id,
	name: task.kind.group === "shell" ? "Bash" : "Task",
	// As a call that launches in the background is; the run says how the task stands.
	status: "completed",
});
