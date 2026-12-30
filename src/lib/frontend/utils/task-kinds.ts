import { type TaskGroup, taskGroup } from "../../root-tasks.js";

export interface TaskKind {
	readonly icon: string;
	readonly label: string;
	/** Colours the header pills: one per kind, from the theme's category palette. */
	readonly hue: string;
	readonly group: TaskGroup;
}

const KINDS: Readonly<Record<string, Omit<TaskKind, "group">>> = {
	local_bash: {
		icon: "terminal",
		label: "shell",
		hue: "var(--color-cat-replan)",
	},
	local_agent: {
		icon: "bot",
		label: "subagent",
		hue: "var(--color-cat-scope)",
	},
	remote_agent: {
		icon: "bot",
		label: "remote agent",
		hue: "var(--color-cat-scope)",
	},
	in_process_teammate: {
		icon: "bot",
		label: "teammate",
		hue: "var(--color-cat-scope)",
	},
	local_workflow: {
		icon: "workflow",
		label: "workflow",
		hue: "var(--color-cat-decision)",
	},
	// 8.2 (CONTRACT.md 2778-2781): only `monitor` is a monitoring kind; monitor_mcp and
	// monitor_ws are work, so they show under their raw names (the contract is silent on them).
	monitor: {
		icon: "radar",
		label: "monitor",
		hue: "var(--color-status-green)",
	},
	dream: {
		icon: "moon",
		label: "dream",
		hue: "var(--color-cat-scope)",
	},
};

/** How a task of this SDK task_type shows; a type conduit does not know is Other. */
export function taskKind(task: {
	readonly taskType?: string | undefined;
	readonly kind?: string | undefined;
}): TaskKind {
	return {
		// 8.2 (CONTRACT.md 2778-2779): a kind conduit does not know is its raw task_type.
		icon: "zap",
		label: task.kind ?? task.taskType ?? "task",
		hue: "var(--color-text-dimmer)",
		...KINDS[task.taskType ?? ""],
		group: taskGroup(task.taskType),
	};
}

/** How each group heads its list in the Tasks tab, and counts in a Head chip. */
export const TASK_GROUP_LOOKS: Readonly<
	Record<TaskGroup, { readonly name: string; readonly icon: TaskKind }>
> = {
	subagent: { name: "Subagents", icon: taskKind({ taskType: "local_agent" }) },
	shell: { name: "Shells", icon: taskKind({ taskType: "local_bash" }) },
	workflow: {
		name: "Workflows",
		icon: taskKind({ taskType: "local_workflow" }),
	},
	other: { name: "Other", icon: taskKind({}) },
};
