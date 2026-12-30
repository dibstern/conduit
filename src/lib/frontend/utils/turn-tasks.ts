// How a turn's Task Runs look: `turnTaskRows` says which show and in what state, and the tool row
// that launched a run adds its progress. Read once per turn for the turn card and its step rows.

import type { RootTaskRun } from "../../contracts/root-tasks.js";
import {
	type LaunchState,
	runKey,
	TASK_GROUPS,
	type TaskGroup,
	type TaskRow,
	taskGroup,
	turnTaskRows,
} from "../../root-tasks.js";
import type { ToolEndedBy } from "../../shared-types.js";
import type { ToolMessage } from "../types.js";
import { type TaskKind, taskKind } from "./task-kinds.js";
import { ensureCanonical } from "./tool-summarizers/ensure-canonical.js";
import {
	firstStamp,
	fmtDuration,
	fmtTokens,
	plural,
	type Turn,
} from "./turns.js";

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
	/** Its agent does not wait on it, so its launching row opens the task rather than expanding. */
	readonly backgrounded: boolean;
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
		/** The turn's count of this kind, nested tasks included: what the badge and chips show. */
		readonly running: number;
	}[];
	readonly finished: readonly TurnTask[];
	/**
	 * Every task by the row that shows its launch: the tool call that launched it, or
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
	turn?.user?.createdAt ?? (turn?.segments[0] && firstStamp(turn.segments[0]));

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
	const { open, finished, launches, uncalled, running } = turnTaskRows(runs, {
		calls: new Set(tools.keys()),
		from: turnStart(turn) ?? until,
		until,
	});
	const shown = new Map(
		launches.map((row) => [
			row,
			turnTask(row, tools.get(row.run.toolCallId ?? "")),
		]),
	);
	const tasksOf = (rows: readonly TaskRow[]) =>
		rows.flatMap((row) => shown.get(row) ?? []);
	return {
		groups: TASK_GROUPS.map((kind) => {
			const ofKind = (run: RootTaskRun) => taskGroup(run.taskType) === kind;
			return {
				kind,
				tasks: tasksOf(open.filter(({ run }) => ofKind(run))),
				running: running.filter(ofKind).length,
			};
		}).filter((group) => group.tasks.length + group.running > 0),
		finished: tasksOf(finished),
		byCall: new Map(
			[...shown].map(([{ run }, task]) => [run.toolCallId ?? task.id, task]),
		),
		uncalled: tasksOf(uncalled),
	};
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
	{ run, nested, state }: TaskRow,
	tool: ToolMessage | undefined,
): TurnTask {
	const { step, counts, endTime, durationMs } = progressOf(tool, run);
	return {
		id: runKey(run.key),
		taskId: run.key.taskId,
		kind: taskKind(run),
		title: run.description,
		...(run.detail ? { detail: run.detail } : {}),
		state,
		backgrounded: run.backgrounded,
		...(state.kind === "running" && step ? { step } : {}),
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
		case "running":
		case "paused":
			return state.stopping ? "stopping" : state.kind;
		case "finished":
			if (state.outcome === "completed") return "done";
			return state.reason === undefined
				? state.outcome
				: `${state.outcome}: ${state.reason}`;
	}
}

/**
 * "done · 18s"; a running task shows only its time, which ticks live. `took` is what the launching
 * step says, for a task that ended with no time of its own.
 */
export function launchMeta(
	task: TurnTask,
	now: number,
	took?: number | undefined,
): string {
	const time = elapsed(task, now) ?? took;
	const status = launchStatus(task.state);
	return [
		status === "running" ? "" : status,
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
