import { expect, type Page } from "@playwright/test";
import { WorktreeCreationError } from "../../../src/lib/contracts/worktree.js";
import type { HistoryMessageSchema } from "../../../src/lib/contracts/ws-rpc.js";
import { detailRowsOf } from "../../../test/helpers/detail-rows.js";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import { openSessionRoute, requireRpcControl } from "./shared.js";

type History = typeof HistoryMessageSchema.Type;
type Setup = "is running" | "failed" | "is missing" | "succeeded";

const SESSION = "sess-launch";
const BRANCH = "conduit/fix-flaky-sidebar";
// Anchored to the pinned clock so the live step timers read the same every run.
const STARTED_AT = PINNED_CLOCK_MS - 14_000;
const READY_AT = PINNED_CLOCK_MS - 11_700;
const SETUP_AT = PINNED_CLOCK_MS - 11_600;
const SETUP_END = PINNED_CLOCK_MS - 3_200;
const REPLY_AT = PINNED_CLOCK_MS - 1_000;
const SETUP_OUTPUT = [
	"$ pnpm install --frozen-lockfile",
	"Lockfile is up to date, resolution step is skipped",
	"Progress: resolved 1342, reused 1342, downloaded 0, added 1342, done",
	"dependencies:",
	"+ effect 3.19.2",
	"Done in 6.1s",
].join("\n");

const setupMessage = (setup: Exclude<Setup, "is missing">): History => {
	const running = setup === "is running";
	return {
		id: `setup-${SESSION}`,
		role: "assistant",
		time: { created: SETUP_AT },
		parts: [
			{
				id: "part-launch-setup",
				type: "setup",
				text: SETUP_OUTPUT,
				setup: running
					? { source: "file", status: "running" }
					: setup === "failed"
						? { source: "file", status: "failed", exitCode: 1 }
						: { source: "file", status: "succeeded", exitCode: 0 },
				time: running
					? { start: SETUP_AT }
					: { start: SETUP_AT, end: SETUP_END },
			},
		],
	};
};

/** A session the server launched in a new worktree, opened at its transcript. */
async function openLaunchedSession(page: Page, setup: Setup) {
	const answered = setup === "succeeded";
	const rpc = requireRpcControl(page);
	rpc.upsertShellRow({
		id: SESSION,
		accountId: "claude",
		title: "Fix the flaky sidebar test",
		status: answered ? "idle" : "busy",
		updatedAt: PINNED_CLOCK_MS,
		git: { branch: BRANCH, worktree: "fix-flaky-sidebar" },
		launch: { startedAt: STARTED_AT, readyAt: READY_AT, branch: BRANCH },
	});
	const messages: History[] = [
		...(setup === "is missing" ? [] : [setupMessage(setup)]),
		{
			id: "msg-launch-user",
			role: "user",
			time: { created: READY_AT },
			parts: [
				{
					id: "part-launch-user",
					type: "text",
					text: "Fix the flaky sidebar test",
				},
			],
		},
		...(answered
			? [
					{
						id: "msg-launch-reply",
						role: "assistant" as const,
						time: { created: REPLY_AT, completed: REPLY_AT + 500 },
						parts: [
							{
								id: "part-launch-reply",
								type: "text",
								text: "The sidebar test waits on a timer the pinned clock never fires.",
								time: { start: REPLY_AT, end: REPLY_AT + 500 },
							},
						],
					},
				]
			: []),
	];
	rpc.setDetailRows(SESSION, messages.flatMap(detailRowsOf));
	await openSessionRoute(page, SESSION);
}

const summary = (page: Page) => page.getByTestId("launch-rail-summary");
const squash = (text: string) => text.replace(/\s+/g, "");

export const launchRailHandlers: StepHandler[] = [
	{
		name: "open a session mid-launch",
		match:
			/^I open a new-worktree session whose setup script (is running|failed|is missing)$/,
		run: ({ world, match }) =>
			openLaunchedSession(world.page, match[1] as Setup),
	},
	{
		name: "open an answered launch",
		match: /^I open a new-worktree session the agent has answered$/,
		run: ({ world }) => openLaunchedSession(world.page, "succeeded"),
	},
	{
		name: "assert the rail's steps",
		match: /^the launch rail reads "([^"]+)"$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					world.page
						.getByTestId("launch-step")
						.evaluateAll((steps) =>
							steps
								.map(
									(step) =>
										`${step.querySelector(".title")?.textContent?.trim()}: ${step.getAttribute("data-status")}`,
								)
								.join(" · "),
						),
				)
				.toBe(match[1]);
		},
	},
	{
		name: "assert the setup tail",
		match: /^the launch rail shows (\d+) lines of setup output$/,
		run: async ({ world, match }) => {
			const lines = Number(match[1]);
			const tail = world.page.getByTestId("launch-rail-tail");
			if (lines === 0) {
				await expect(tail).toHaveCount(0);
				return;
			}
			await expect
				.poll(async () => (await tail.textContent())?.split("\n").length)
				.toBe(lines);
		},
	},
	{
		name: "assert the folded rail",
		match: /^the launch rail is folded to "([^"]+)" with "([^"]+)"$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await expect(summary(page)).toHaveAttribute("aria-expanded", "false");
			await expect(page.getByTestId("launch-step")).toHaveCount(0);
			// Inline spans join with or without a space, so compare the letters.
			const text = squash(await summary(page).innerText());
			for (const part of [match[1] ?? "", match[2] ?? ""])
				if (!text.includes(squash(part)))
					throw new Error(`Folded rail reads "${text}", missing "${part}"`);
		},
	},
	{
		name: "open the folded rail",
		match: /^I open the launch rail's steps$/,
		run: async ({ world }) => {
			await summary(world.page).click();
			await expect(summary(world.page)).toHaveAttribute(
				"aria-expanded",
				"true",
			);
		},
	},
	{
		name: "fail the worktree",
		match: /^worktree creation fails with "([^"]+)"$/,
		run: ({ world, match }) => {
			requireRpcControl(world.page).setStubs({
				CreateSession: () => {
					throw new WorktreeCreationError({
						reason: "git-failed",
						path: "/src/personal/conduit",
						message: match[1] ?? "",
					});
				},
			});
		},
	},
	{
		name: "assert the failed step's error",
		match: /^the launch rail's failed step says "([^"]+)"$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.locator(
					'[data-testid="launch-step"][data-status="failed"] .caption',
				),
			).toHaveText(match[1] ?? "");
		},
	},
	{
		name: "assert the draft has no rail",
		match: /^the draft shows no launch rail$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("launch-rail")).toHaveCount(0);
		},
	},
	{
		name: "assert no rail on a main-checkout send",
		match: /^the sent message shows without a launch rail$/,
		run: async ({ world }) => {
			const page = world.page;
			await expect(page.locator("#messages .msg-user").first()).toBeVisible();
			await expect(page.getByTestId("launch-rail")).toHaveCount(0);
		},
	},
];
