import type { RootTaskRun } from "../../src/lib/contracts/root-tasks.js";

/** One open, backgrounded agent run as a root message carries it. */
export const rootTaskRun = (
	taskId: string,
	runId: string,
	more: Partial<RootTaskRun> = {},
): RootTaskRun => ({
	key: { taskId, runId },
	toolCallId: `call-${runId}`,
	taskType: "local_agent",
	kind: "subagent",
	class: "work",
	description: `${taskId} ${runId}`,
	state: "open",
	checking: false,
	paused: false,
	pausedMs: 0,
	backgrounded: true,
	ambient: false,
	openedAt: 1,
	...more,
});
