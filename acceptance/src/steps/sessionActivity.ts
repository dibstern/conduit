import type { Page } from "@playwright/test";
import { rootTaskRun } from "../../../test/helpers/root-task-run.js";
import type { StepHandler } from "../runtime.js";
import { setRootRuns, setSessionRowStatus } from "./shared.js";

const openSession = (page: Page): string => {
	const sessionId = new URL(page.url()).pathname.split("/")[2];
	if (!sessionId) throw new Error("No session is open");
	return sessionId;
};

export const sessionActivityHandlers: StepHandler[] = [
	{
		// 4ejl7 and 3wxx: a wake Run is the session's own, so the composer can stop it.
		name: "wake turn runs",
		match: /^Claude's wake turn runs$/,
		run: async ({ world }) => {
			const sessionId = openSession(world.page);
			setSessionRowStatus(world.page, sessionId, "busy", {
				wakeRun: { task: "sleep 8" },
			});
		},
	},
	{
		name: "background tasks after the session's own Run ended",
		match: /^the session's own Run ends while a background task still runs$/,
		run: async ({ world }) => {
			const sessionId = openSession(world.page);
			setSessionRowStatus(world.page, sessionId, "idle", {
				wakeRun: undefined,
			});
			setRootRuns(world.page, sessionId, [
				rootTaskRun("task-sleep", "task-sleep-1"),
			]);
		},
	},
	{
		name: "assert stop button visibility",
		match: /^the stop button is (visible|not visible)$/,
		run: async ({ world, match }) => {
			await world.page.locator("#stop").waitFor({
				state: match[1] === "visible" ? "visible" : "hidden",
			});
		},
	},
];
