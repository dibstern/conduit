import { expect, type Page } from "@playwright/test";
import { detailRowsOf } from "../../../test/helpers/detail-rows.js";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import {
	openSessionRoute,
	requireRpcControl,
	setSessionRowStatus,
} from "./shared.js";

const SESSION = "sess-worktree-closure";
const PROMPT_AT = PINNED_CLOCK_MS - 120_000;
const REPLY_AT = PINNED_CLOCK_MS - 60_000;

const divider = (page: Page) => page.getByTestId("transcript-divider");
const reply = (page: Page, text: string) =>
	page.locator("#messages .msg-assistant").filter({ hasText: text });

export const worktreeClosureHandlers: StepHandler[] = [
	{
		name: "seed a session whose worktree closed before or after its reply",
		match: /^the session's worktree closed (before|after) its reply (.+)$/,
		run: async ({ world, match }) => {
			requireRpcControl(world.page).setDetailRows(
				SESSION,
				[
					{
						id: "closure-prompt",
						role: "user" as const,
						time: { created: PROMPT_AT },
						parts: [
							{
								id: "closure-prompt-text",
								type: "text",
								text: "Run the tests.",
							},
						],
					},
					{
						id: "closure-reply",
						role: "assistant" as const,
						parentID: "closure-prompt",
						time: { created: REPLY_AT, completed: REPLY_AT + 10_000 },
						parts: [
							{ id: "closure-reply-text", type: "text", text: match[2] ?? "" },
						],
					},
				].flatMap(detailRowsOf),
			);
			setSessionRowStatus(world.page, SESSION, "idle", {
				title: "Worktree closure acceptance",
				accountId: "claude",
				updatedAt: PINNED_CLOCK_MS,
				worktreeMarkers: [
					{
						kind: "closed",
						at: match[1] === "before" ? REPLY_AT - 1 : PINNED_CLOCK_MS - 30_000,
						folders: ["/workspace/app"],
					},
				],
			});
			await openSessionRoute(world.page, SESSION);
			await expect(reply(world.page, match[2] ?? "")).toBeVisible();
		},
	},
	{
		name: "assert the closure divider's text and place against the reply",
		match:
			/^the closure divider reads (.+) directly (above|below) the reply (.+)$/,
		run: async ({ world, match }) => {
			const line = divider(world.page);
			await expect(line).toHaveCount(1);
			await expect(line).toHaveText(match[1] ?? "");
			await expect(line.getByRole("button")).toHaveCount(0);
			const [lineBox, replyBox] = await Promise.all([
				line.boundingBox(),
				reply(world.page, match[3] ?? "").boundingBox(),
			]);
			if (!lineBox || !replyBox) throw new Error("No divider or reply box");
			const [upper, lower] =
				match[2] === "above" ? [lineBox, replyBox] : [replyBox, lineBox];
			const gap = lower.y - (upper.y + upper.height);
			expect(gap).toBeGreaterThan(-1);
			expect(gap).toBeLessThan(40);
		},
	},
	{
		name: "assert the checkout shows no workspace notice",
		match: /^the checkout shows no workspace notice$/,
		run: async ({ world }) => {
			await expect(
				world.page.getByTestId("workspace-notice-indicator"),
			).toHaveCount(0);
		},
	},
];
