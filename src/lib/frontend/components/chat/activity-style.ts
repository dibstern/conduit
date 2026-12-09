// Icon and colour per activity part. Drives both the strip segments and the
// rows in the expanded log, so a colour always means the same kind of work.

import type { ToolMessage } from "../../types.js";
import { isSubagentToolName } from "../../utils/subagent-tools.js";
import {
	getToolCategory,
	type ToolCategory,
} from "../../utils/tool-category.js";
import type { ActivityPart } from "../../utils/turns.js";

export interface PartStyle {
	icon: string;
	/** Foreground class, for the row icon. */
	text: string;
	/** Semantic paint chosen by the timeline primitive. */
	tone: ToolCategory | "thinking" | "text" | "fail" | "compaction" | "live";
}

const CATEGORY_STYLE: Record<ToolCategory, PartStyle> = {
	explore: { icon: "search", text: "text-act-explore", tone: "explore" },
	edit: {
		icon: "pencil",
		text: "text-seg-edit",
		tone: "edit",
	},
	shell: { icon: "terminal", text: "text-act-shell", tone: "shell" },
	fetch: { icon: "external-link", text: "text-act-fetch", tone: "fetch" },
	task: {
		icon: "git-fork",
		text: "text-act-task",
		tone: "task",
	},
	other: { icon: "settings-2", text: "text-act-other", tone: "other" },
};

const THINKING_STYLE: PartStyle = {
	icon: "brain",
	text: "text-act-thinking",
	tone: "thinking",
};

const TEXT_STYLE: PartStyle = {
	icon: "message-square",
	text: "text-act-text",
	tone: "text",
};

/** Full contrast, so the seam reads as a cut through the strip rather than work. */
const COMPACTION_STYLE: PartStyle = {
	icon: "minimize",
	text: "text-text-muted",
	tone: "compaction",
};

/** Tools whose own icon reads better than their category's. */
const TOOL_ICONS: Record<string, string> = {
	Read: "file-text",
	Write: "file-code",
	Skill: "sparkles",
	html_render: "app-window",
	html_preview: "scan-eye",
};

export function toolStyle(tool: ToolMessage): PartStyle {
	const base =
		CATEGORY_STYLE[
			isSubagentToolName(tool.name) ? "task" : getToolCategory(tool.name)
		];
	const icon = TOOL_ICONS[tool.name];
	return icon ? { ...base, icon } : base;
}

export function partStyle(part: ActivityPart): PartStyle {
	switch (part.type) {
		case "tool":
			return toolStyle(part);
		case "thinking":
			return THINKING_STYLE;
		case "system":
			return COMPACTION_STYLE;
		default:
			return TEXT_STYLE;
	}
}

/**
 * Failures always read as failures, whatever kind of work they were. A step
 * breathes while it runs, and while a background task it launched is live.
 */
export function segmentAppearance(
	part: ActivityPart,
	running: ReadonlySet<string>,
	live = false,
): { tone: PartStyle["tone"]; running: boolean } {
	if (part.type === "thinking" && live && !part.done)
		return { tone: "live", running: true };
	if (part.type === "tool") return toolAppearance(part, running, live);
	return { tone: partStyle(part).tone, running: false };
}

function toolAppearance(
	tool: ToolMessage,
	running: ReadonlySet<string>,
	live: boolean,
): { tone: PartStyle["tone"]; running: boolean } {
	if (tool.outcome === "failed") return { tone: "fail", running: false };
	if (toolRunning(tool, running, live)) return { tone: "live", running: true };
	return { tone: toolStyle(tool).tone, running: false };
}

/** A backgrounded task runs as long as the task does; any other step, while it does. */
function toolRunning(
	tool: ToolMessage,
	running: ReadonlySet<string>,
	live: boolean,
): boolean {
	const taskId = backgroundTaskId(tool);
	return taskId !== undefined
		? running.has(taskId)
		: tool.status === "running" ||
				tool.status === "pending" ||
				(live && tool.result === undefined);
}

function backgroundTaskId(tool: ToolMessage): string | undefined {
	const taskId = tool.metadata?.["providerTaskId"];
	return typeof taskId === "string" && tool.metadata?.["backgrounded"] === true
		? taskId
		: undefined;
}
