import { expect, type Page } from "@playwright/test";
import type {
	NewWorktree,
	WorktreeMarker,
} from "../../../src/lib/contracts/session-workspace.js";
import { WsRpcError } from "../../../src/lib/contracts/ws-rpc.js";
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

const MAIN_FOLDER_REPLY = "All tests pass in the main folder.";
const CLOSED_BEFORE_REPLY = {
	kind: "closed",
	at: REPLY_AT - 1,
	folders: ["/workspace/app"],
} as const satisfies WorktreeMarker;

/** Console lines each page printed since its New worktree request was set to fail. */
const consoleLines = new WeakMap<Page, string[]>();

const divider = (page: Page) => page.getByTestId("transcript-divider");
/** The latest closure's buttons, inline or on the state's own line. */
const closureButtons = (page: Page) =>
	page
		.locator(
			'[data-testid="transcript-divider"], [data-testid="transcript-divider-state"]',
		)
		.getByRole("button");
const reply = (page: Page, text: string) =>
	page.locator("#messages .msg-assistant").filter({ hasText: text });
const words = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();

/** Opens a session with one prompt and its reply, whose row carries `fields`. */
async function seedSession(
	page: Page,
	replyText: string,
	fields: Record<string, unknown>,
): Promise<void> {
	requireRpcControl(page).setDetailRows(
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
				parts: [{ id: "closure-reply-text", type: "text", text: replyText }],
			},
		].flatMap(detailRowsOf),
	);
	setSessionRowStatus(page, SESSION, "idle", {
		title: "Worktree closure acceptance",
		accountId: "claude",
		updatedAt: PINNED_CLOCK_MS,
		...fields,
	});
	await openSessionRoute(page, SESSION);
	await expect(reply(page, replyText)).toBeVisible();
}

/** The New worktree a scenario names, as the server reports it. */
function newWorktreeOf(state: string): NewWorktree {
	const folders = CLOSED_BEFORE_REPLY.folders;
	if (state === "open" || state === "pending" || state === "creating")
		return { state, folders };
	const branchInUse = /^failed with (.+) checked out at (.+)$/.exec(state);
	if (branchInUse)
		return {
			state: "failed",
			folders,
			reason: {
				kind: "branch-in-use",
				branch: branchInUse[1] ?? "",
				path: branchInUse[2] ?? "",
			},
		};
	const gitFailed = /^failed with git error (.+)$/.exec(state);
	if (gitFailed)
		return {
			state: "failed",
			folders,
			reason: { kind: "git-failed", message: gitFailed[1] ?? "" },
		};
	if (state === "failed after a restart")
		return { state: "failed", folders, reason: { kind: "restarted" } };
	throw new Error(`Unknown New worktree state: ${state}`);
}

export const worktreeClosureHandlers: StepHandler[] = [
	{
		name: "seed a session whose worktree closed before or after its reply",
		match: /^the session's worktree closed (before|after) its reply (.+)$/,
		run: async ({ world, match }) => {
			await seedSession(world.page, match[2] ?? "", {
				worktreeMarkers: [
					match[1] === "before"
						? CLOSED_BEFORE_REPLY
						: { ...CLOSED_BEFORE_REPLY, at: PINNED_CLOCK_MS - 30_000 },
				],
			});
		},
	},
	{
		name: "seed a closed session's New worktree",
		match:
			/^the (Claude|OpenCode) session's worktree closed with its New worktree (.+)$/,
		run: async ({ world, match }) => {
			await seedSession(world.page, MAIN_FOLDER_REPLY, {
				accountId: match[1] === "Claude" ? "claude" : "opencode",
				worktreeMarkers: [CLOSED_BEFORE_REPLY],
				newWorktree: newWorktreeOf(match[2] ?? ""),
			});
		},
	},
	{
		name: "seed a session a New worktree moved on",
		match:
			/^the session moved into a new worktree on (.+) after its worktree closed$/,
		run: async ({ world, match }) => {
			await seedSession(world.page, MAIN_FOLDER_REPLY, {
				worktreeMarkers: [
					CLOSED_BEFORE_REPLY,
					{
						kind: "new-worktree",
						at: PINNED_CLOCK_MS - 30_000,
						branch: match[1] ?? "",
					},
				],
			});
		},
	},
	{
		// Phones put the New worktree on its own line under the caption.
		name: "assert the closure line's text",
		match: /^the closure line reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(divider(world.page)).toHaveCount(1);
			const parts = await Promise.all([
				divider(world.page).textContent(),
				...(await world.page.getByTestId("transcript-divider-state").all()).map(
					(line) => line.textContent(),
				),
			]);
			expect(parts.map(words).join(" · ")).toBe(match[1]);
			// A truncated caption would clip a button out of sight.
			for (const button of await closureButtons(world.page).all())
				await expect(button).toBeInViewport({ ratio: 1 });
		},
	},
	{
		name: "assert the closure divider has no button",
		match: /^the closure divider has no button$/,
		run: async ({ world }) => {
			await expect(
				world.page.getByTestId("transcript-divider-new-worktree"),
			).toHaveCount(0);
		},
	},
	{
		name: "click a closure divider button",
		match:
			/^I click (New worktree|Try again|Stop and switch) on the closure divider$/,
		run: async ({ world, match }) => {
			await closureButtons(world.page)
				.filter({ hasText: match[1] ?? "" })
				.click();
		},
	},
	{
		name: "assert the RequestNewWorktree or CancelSession RPC",
		match: /^the (RequestNewWorktree|CancelSession) RPC names the session$/,
		run: async ({ world, match }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === match[1],
			);
			expect(request.payload["sessionId"]).toBe(SESSION);
		},
	},
	{
		name: "fail RequestNewWorktree",
		match: /^requesting a New worktree fails$/,
		run: async ({ world }) => {
			const lines: string[] = [];
			world.page.on("console", (message) => lines.push(message.text()));
			consoleLines.set(world.page, lines);
			requireRpcControl(world.page).setStubs({
				RequestNewWorktree: () => {
					throw new WsRpcError({ message: "Please try again." });
				},
			});
		},
	},
	{
		// Waits for the client to handle the failure, so a toast would be up by now.
		name: "assert the failed RequestNewWorktree was logged",
		match: /^the failed New worktree request is logged$/,
		run: async ({ world }) => {
			await expect
				.poll(() =>
					consoleLines
						.get(world.page)
						?.some((line) => line.includes("[worktree-closure]")),
				)
				.toBe(true);
		},
	},
	{
		name: "assert the transcript's dividers in order",
		match: /^the transcript's dividers read (.+) then (.+)$/,
		run: async ({ world, match }) => {
			const lines = await divider(world.page).allTextContents();
			expect(lines.map(words)).toEqual([match[1], match[2]]);
			await expect(
				world.page.getByTestId("transcript-divider-new-worktree"),
			).toHaveCount(0);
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
