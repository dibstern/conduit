/** The groups a turn lists its tasks under, in order. */
export const TASK_GROUPS = ["subagent", "shell", "workflow", "other"] as const;
export type TaskGroup = (typeof TASK_GROUPS)[number];

export interface TaskKind {
	readonly icon: string;
	readonly label: string;
	/** Colours the header pills: one per kind, from the theme's category palette. */
	readonly hue: string;
	readonly group: TaskGroup;
}

const KINDS: Readonly<Record<string, TaskKind>> = {
	local_bash: {
		icon: "terminal",
		label: "shell",
		hue: "var(--color-cat-replan)",
		group: "shell",
	},
	local_agent: {
		icon: "bot",
		label: "subagent",
		hue: "var(--color-cat-scope)",
		group: "subagent",
	},
	remote_agent: {
		icon: "bot",
		label: "remote agent",
		hue: "var(--color-cat-scope)",
		group: "subagent",
	},
	in_process_teammate: {
		icon: "bot",
		label: "teammate",
		hue: "var(--color-cat-scope)",
		group: "subagent",
	},
	local_workflow: {
		icon: "workflow",
		label: "workflow",
		hue: "var(--color-cat-decision)",
		group: "workflow",
	},
	// 8.2 (CONTRACT.md 2778-2781): only `monitor` is a monitoring kind; monitor_mcp and
	// monitor_ws are work, so they show under their raw names (the contract is silent on them).
	monitor: {
		icon: "radar",
		label: "monitor",
		hue: "var(--color-status-green)",
		group: "other",
	},
	dream: {
		icon: "moon",
		label: "dream",
		hue: "var(--color-cat-scope)",
		group: "other",
	},
};

/** How a task of this SDK task_type shows; a type conduit does not know is Other. */
export function taskKind(task: {
	readonly type?: string | undefined;
	readonly kind?: string | undefined;
}): TaskKind {
	return (
		(task.type === undefined ? undefined : KINDS[task.type]) ?? {
			icon: "zap",
			// 8.2 (CONTRACT.md 2778-2779): a kind conduit does not know is its raw task_type.
			label: task.kind ?? task.type ?? "task",
			hue: "var(--color-text-dimmer)",
			group: "other",
		}
	);
}

/** How each group heads its list in the Tasks tab, and counts in a Head chip. */
export const TASK_GROUP_LOOKS: Readonly<
	Record<TaskGroup, { readonly name: string; readonly icon: TaskKind }>
> = {
	subagent: { name: "Subagents", icon: taskKind({ type: "local_agent" }) },
	shell: { name: "Shells", icon: taskKind({ type: "local_bash" }) },
	workflow: { name: "Workflows", icon: taskKind({ type: "local_workflow" }) },
	other: { name: "Other", icon: taskKind({}) },
};

/**
 * Whether a stored value is an SDK task_type rather than an agent type: a type
 * conduit knows, or one shaped like the SDK's (local_bash, monitor_mcp).
 */
export function isTaskType(value: string): boolean {
	return Object.hasOwn(KINDS, value) || /^[a-z]+(?:_[a-z]+)+$/.test(value);
}
