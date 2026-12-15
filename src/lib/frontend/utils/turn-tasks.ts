// The Turn tasks one Turn's Steps launched: each task's state, kind and nested
// tasks, read once per turn for the turn card and its step rows.

import type { CanonicalToolInput } from "../../persistence/events.js";
import type { BackgroundTask, ToolEndedBy } from "../../shared-types.js";
import type { ToolMessage } from "../types.js";
import { isSubagentToolName, subagentSessionId } from "./subagent-tools.js";
import {
	isTaskType,
	TASK_GROUPS,
	type TaskGroup,
	type TaskKind,
	taskKind,
} from "./task-kinds.js";
import { tasksUnder } from "./task-tree.js";
import { ensureCanonical } from "./tool-summarizers/ensure-canonical.js";
import {
	fmtDuration,
	fmtTokens,
	plural,
	type Turn,
	toolSubject,
} from "./turns.js";

export type LaunchOutcome = "completed" | "failed" | "stopped";

export type LaunchState =
	| { readonly kind: "foreground" }
	| { readonly kind: "running" }
	| { readonly kind: "finished"; readonly outcome: LaunchOutcome }
	/** The server is re-checking its tasks. */
	| { readonly kind: "unknown" }
	/** The server ended the step before its outcome arrived. */
	| { readonly kind: "ended"; readonly by: ToolEndedBy }
	| { readonly kind: "gone" };

/** What ended a tool that has no outcome of its own. */
export const ENDED_BY_LABEL: Readonly<Record<ToolEndedBy, string>> = {
	run: "Ended by the run",
	delisted: "No longer listed",
	lost: "Lost",
};

/**
 * The root session's task lists. The SDK keeps one per Claude process, so a
 * Child Session reads its root's.
 */
export interface TaskLists {
	readonly live: readonly BackgroundTask[];
	/** Tasks inside their Settle window: off the live list, outcome on its way. */
	readonly settling: ReadonlySet<string>;
	/** While the server re-checks, the last known tasks. */
	readonly stale: readonly BackgroundTask[];
}

/** What `elapsed` reads; nothing else should. */
export interface TaskTiming {
	readonly startedAt: number | undefined;
	readonly endTime: number | undefined;
	readonly pausedMs: number;
	readonly pausedAt: number | undefined;
	readonly durationMs: number | undefined;
}

export interface TurnTask {
	readonly id: string;
	readonly kind: TaskKind;
	readonly title: string;
	/** The shell command, agent type or workflow name, when known. */
	readonly detail?: string;
	readonly state: LaunchState;
	/** What a running task is doing now, e.g. "Running pnpm test". */
	readonly step?: string;
	readonly timing: TaskTiming;
	readonly tokens?: number;
	readonly toolCalls?: number;
	readonly childSessionId?: string;
	/** What a subagent was asked to do. */
	readonly prompt?: string;
	/** The launching Step, as transcript anchors name it. */
	readonly stepRef: { readonly messageId: string; readonly partId?: string };
	/** Live tasks under this one, parents first: what its row lists and Stop ends with it. */
	readonly nested: readonly BackgroundTask[];
}

export interface TurnTasks {
	/** Task ids that keep the turn's steps breathing and its pill counting. */
	readonly running: ReadonlySet<string>;
	/** Running, foreground and unknown tasks by kind, in TASK_GROUPS order. */
	readonly groups: readonly {
		readonly kind: TaskGroup;
		readonly tasks: readonly TurnTask[];
	}[];
	readonly finished: readonly TurnTask[];
	/** Every task the turn launched, by id. */
	readonly byId: ReadonlyMap<string, TurnTask>;
}

const isRunning = (state: LaunchState) =>
	state.kind === "running" || state.kind === "foreground";

/**
 * A step's outcome, then the server's end of it, win over the lists, which are
 * in no order with start and finish messages. A foreground subagent follows its
 * step; a background task runs while listed or settling, is unknown while the
 * server re-checks, and is gone after.
 */
export function turnTasks(turn: Turn, lists: TaskLists): TurnTasks {
	const byId = new Map<string, TurnTask>();
	for (const part of turn.segments.flatMap((segment) => segment.activity)) {
		if (part.type !== "tool") continue;
		const id = part.metadata?.["providerTaskId"];
		if (typeof id !== "string" || byId.has(id)) continue;
		const task = launchedTask(part, id, turn.live, lists);
		if (task) byId.set(id, task);
	}
	const tasks = [...byId.values()];
	const shown = tasks.filter(
		(task) => isRunning(task.state) || task.state.kind === "unknown",
	);
	return {
		running: new Set([
			...tasks.filter((task) => isRunning(task.state)).map((task) => task.id),
			...tasks
				.flatMap((task) => task.nested.map((nested) => nested.id))
				.filter((id) => !byId.has(id)),
		]),
		groups: TASK_GROUPS.map((kind) => ({
			kind,
			tasks: shown.filter((task) => task.kind.group === kind),
		})).filter((group) => group.tasks.length > 0),
		finished: tasks.filter((task) => !shown.includes(task)),
		byId,
	};
}

// A launch's own outcome is its status; a receipt alone leaves it running.
function launchOutcome(
	tool: ToolMessage,
): "stopped" | "failed" | "completed" | undefined {
	if (tool.status === "stopped") return "stopped";
	if (tool.outcome === "failed") return "failed";
	return tool.outcome === "succeeded" ? "completed" : undefined;
}

/** A background task with no outcome yet: the server's end, else the lists. */
function backgroundState(
	tool: ToolMessage,
	id: string,
	lists: TaskLists,
): LaunchState {
	if (tool.endedBy !== undefined) return { kind: "ended", by: tool.endedBy };
	if (lists.live.some((task) => task.id === id)) return { kind: "running" };
	if (lists.stale.some((task) => task.id === id)) return { kind: "unknown" };
	return lists.settling.has(id) ? { kind: "running" } : { kind: "gone" };
}

function launchedTask(
	tool: ToolMessage,
	id: string,
	turnLive: boolean,
	lists: TaskLists,
): TurnTask | undefined {
	const meta = tool.metadata ?? {};
	const background = meta["backgrounded"] === true;
	const subagent = isSubagentToolName(tool.name);
	// Codex's foreground Bash carries a process id; only subagents run as tasks.
	if (!background && !subagent) return undefined;
	const num = (key: string) => {
		const value = meta[key];
		return typeof value === "number" ? value : undefined;
	};
	const live = lists.live.find((task) => task.id === id);
	const stale = lists.stale.find((task) => task.id === id);
	const listed = live ?? stale;
	const outcome = launchOutcome(tool);
	const running = tool.status === "running" || tool.status === "pending";
	const state: LaunchState =
		outcome !== undefined
			? { kind: "finished", outcome }
			: !background
				? turnLive && running
					? { kind: "foreground" }
					: {
							kind: "finished",
							outcome:
								tool.outcome === "failed" ||
								tool.status === "error" ||
								tool.isError
									? "failed"
									: tool.endedBy !== undefined || running
										? "stopped"
										: "completed",
						}
				: backgroundState(tool, id, lists);
	// subagentType holds the task type, but task_progress has stored the
	// agent's type over it (general-purpose, Explore), which the SDK sends only
	// for local_agent tasks.
	const stored = meta["subagentType"];
	const input = ensureCanonical(tool.name, tool.input);
	// A shell off the lists is still a shell.
	const type =
		listed?.type ??
		(typeof stored === "string" && isTaskType(stored)
			? stored
			: subagent || typeof stored === "string"
				? "local_agent"
				: input.tool === "Bash"
					? "local_bash"
					: undefined);
	const detail = taskDetail(listed, stored, input);
	const subject = toolSubject(tool);
	const currentStep = meta["currentStep"] ?? meta["activeToolName"];
	const lastTool = meta["lastToolName"];
	const step =
		typeof currentStep === "string" && currentStep !== subject
			? currentStep
			: typeof lastTool === "string"
				? lastTool
				: undefined;
	const tokens = num("taskTotalTokens") ?? num("totalTokens");
	const toolCalls = num("taskToolUses") ?? num("toolUses");
	const childSessionId = subagent ? subagentSessionId(tool) : null;
	const prompt = input.tool === "Task" ? input.prompt : undefined;
	// Transcript step uuids read "<message id>/<part id>".
	const [messageId = tool.uuid, partId] = tool.uuid.split(/\/(.*)/s);
	return {
		id,
		kind: taskKind({ type, kind: listed?.kind }),
		title: listed?.description ?? subject,
		...(detail ? { detail } : {}),
		state,
		...(isRunning(state) && step ? { step } : {}),
		timing: {
			startedAt: num("taskStartedAt"),
			endTime: num("endTime"),
			pausedMs: num("pausedMs") ?? 0,
			pausedAt: num("pausedAt"),
			durationMs: num("taskDurationMs"),
		},
		...(tokens ? { tokens } : {}),
		...(toolCalls ? { toolCalls } : {}),
		...(childSessionId ? { childSessionId } : {}),
		...(prompt ? { prompt } : {}),
		stepRef: partId === undefined ? { messageId } : { messageId, partId },
		nested: tasksUnder(lists.live, id),
	};
}

/** The list's detail, else the stored agent type, else what the step's input names. */
function taskDetail(
	listed: BackgroundTask | undefined,
	stored: unknown,
	input: CanonicalToolInput,
): string | undefined {
	return (
		listed?.detail ??
		(typeof stored === "string" && !isTaskType(stored)
			? stored
			: input.tool === "Task"
				? input.subagentType
				: input.tool === "Bash"
					? input.command || undefined
					: undefined)
	);
}

/** How long the task has run, or ran. Undefined when the SDK gave no way to know. */
export function elapsed(task: TurnTask, now: number): number | undefined {
	const { startedAt, endTime, pausedMs, pausedAt, durationMs } = task.timing;
	const time = isRunning(task.state)
		? startedAt === undefined
			? undefined
			: Math.min(now, pausedAt ?? now) - startedAt - pausedMs
		: (durationMs ??
			(endTime === undefined || startedAt === undefined
				? undefined
				: endTime - startedAt - pausedMs));
	return time === undefined ? undefined : Math.max(0, time);
}

export function launchStatus(state: LaunchState): string {
	switch (state.kind) {
		case "foreground":
		case "running":
			return "running";
		case "finished":
			return state.outcome === "completed" ? "done" : state.outcome;
		case "unknown":
			return "checking";
		case "ended":
			return ENDED_BY_LABEL[state.by].toLowerCase();
		case "gone":
			return "no longer running";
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
