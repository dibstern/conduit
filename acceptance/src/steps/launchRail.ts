import { expect, type Page } from "@playwright/test";
import { Stream } from "effect";
import type {
	LaunchProgress,
	LaunchStep,
} from "../../../src/lib/contracts/launch-progress.js";
import { WorktreeCreationError } from "../../../src/lib/contracts/worktree.js";
import type { HistoryMessageSchema } from "../../../src/lib/contracts/ws-rpc.js";
import { rowActivity } from "../../../test/e2e/helpers/rpc-mock.js";
import { detailRowsOf } from "../../../test/helpers/detail-rows.js";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import { requireRpcControl, sentInput } from "./shared.js";

type History = typeof HistoryMessageSchema.Type;
type Setup = "is running" | "failed" | "is missing" | "succeeded";

const SESSION = "sess-launch";
const PROMPT = "Fix the flaky sidebar test";
const BRANCH = "conduit/fix-flaky-sidebar";
// Anchored to the pinned clock so the live step timers read the same every run.
const STARTED_AT = PINNED_CLOCK_MS - 14_000;
const READY_AT = PINNED_CLOCK_MS - 11_700;
const SETUP_AT = PINNED_CLOCK_MS - 11_600;
const SETUP_END = PINNED_CLOCK_MS - 3_200;
const HANDOFF_AT = PINNED_CLOCK_MS - 1_000;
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

/** The server's launch frames: the latest one, held open as the live subscription is. */
function streamLaunch(
	page: Page,
	phase: LaunchProgress["phase"],
	steps: readonly LaunchStep[],
) {
	requireRpcControl(page).setStubs({
		SubscribeLaunchProgress: ({ launchId }) =>
			Stream.concat(
				Stream.make({ launchId, phase, steps, sequence: 1 }),
				Stream.never,
			),
	});
}

/** A launch that made its worktree, whose session opens with the setup script in the given state. */
function launchWorktree(page: Page, setup: Setup) {
	streamLaunch(page, "done", [
		{ id: "fetch", status: "skipped" },
		{
			id: "branch",
			status: "done",
			detail: BRANCH,
			startedAt: STARTED_AT + 100,
			endedAt: STARTED_AT + 300,
		},
		{
			id: "checkout",
			status: "done",
			percent: 100,
			startedAt: STARTED_AT + 300,
			endedAt: READY_AT - 100,
		},
		{ id: "submodules", status: "skipped", detail: "none" },
	]);
	const rpc = requireRpcControl(page);
	rpc.setStubs({
		CreateSession: async (payload) => {
			rpc.upsertShellRow({
				id: SESSION,
				accountId:
					typeof payload["instanceId"] === "string"
						? payload["instanceId"]
						: null,
				title: PROMPT,
				status: setup === "failed" ? "idle" : "busy",
				activity: rowActivity(setup !== "failed"),
				projectSlug: "myapp",
				updatedAt: PINNED_CLOCK_MS,
				git: { branch: BRANCH, worktree: "fix-flaky-sidebar" },
				launch: {
					kind: "new-worktree",
					phase: "ready",
					startedAt: STARTED_AT,
					readyAt: READY_AT,
					branch: BRANCH,
				},
			});
			rpc.setDetailRows(
				SESSION,
				setup === "is missing" ? [] : detailRowsOf(setupMessage(setup)),
			);
			return { projectSlug: "myapp", sessionId: SESSION };
		},
	});
}

const summary = (page: Page) => page.getByTestId("launch-rail-summary");
const squash = (text: string) => text.replace(/\s+/g, "");

export const launchRailHandlers: StepHandler[] = [
	{
		name: "stream a checkout in progress",
		match: /^the launch is checking out files at (\d+) percent$/,
		run: ({ world, match }) => {
			streamLaunch(world.page, "running", [
				{ id: "fetch", status: "skipped" },
				{
					id: "branch",
					status: "done",
					detail: BRANCH,
					startedAt: PINNED_CLOCK_MS,
					endedAt: PINNED_CLOCK_MS,
				},
				{
					id: "checkout",
					status: "running",
					percent: Number(match[1]),
					startedAt: PINNED_CLOCK_MS,
				},
				{ id: "submodules", status: "pending" },
			]);
		},
	},
	{
		name: "make the worktree and run its setup",
		match:
			/^the launched worktree's setup script (is running|failed|is missing|succeeded)$/,
		run: ({ world, match }) => launchWorktree(world.page, match[1] as Setup),
	},
	{
		name: "hand the launch to the agent",
		match: /^the server hands the launch to the agent$/,
		run: async ({ world }) => {
			const rpc = requireRpcControl(world.page);
			// The launch's CreateSession carries its first message.
			const request = await rpc.waitForRequest(
				(candidate) => sentInput(candidate)?.["text"] === PROMPT,
			);
			// The server places the launching message as the agent takes it; its inputId replaces the browser's copy.
			rpc.setDetailRows(SESSION, [
				...detailRowsOf(setupMessage("succeeded")),
				...detailRowsOf({
					id: "msg-launch-user",
					role: "user",
					inputId: String(sentInput(request)?.["inputId"]),
					time: { created: HANDOFF_AT },
					parts: [{ id: "part-launch-user", type: "text", text: PROMPT }],
				}),
			]);
		},
	},
	{
		name: "assert the rail's line",
		match: /^the launch rail says "([^"]+)"$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.locator(
					'[data-testid="launch-rail-line"] .shimmer, [data-testid="launch-rail-error"]',
				),
			).toHaveText(match[1] ?? "");
		},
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
										`${step.children[1]?.textContent?.trim()}: ${step.getAttribute("data-status")}`,
								)
								.join(" · "),
						),
				)
				.toBe(match[1]);
		},
	},
	{
		name: "assert a step's detail",
		match: /^the launch step "([^"]+)" says "([^"]+)"$/,
		run: async ({ world, match }) => {
			await expect(
				world.page
					.getByTestId("launch-step")
					.filter({ hasText: match[1] ?? "" })
					.locator(":scope > span")
					.nth(2),
			).toHaveText(match[2] ?? "");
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
		name: "open the rail's steps",
		match: /^I open the launch rail's steps$/,
		run: async ({ world }) => {
			const opener = world.page
				.getByTestId("launch-rail-toggle")
				.or(summary(world.page));
			await opener.click();
			await expect(opener).toHaveAttribute("aria-expanded", "true");
			// Park the pointer so the shot shows no hover fill.
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "enable reduced motion for the rail",
		match: /^reduced motion is enabled for the launch rail$/,
		run: async ({ world }) => {
			await world.page.emulateMedia({ reducedMotion: "reduce" });
		},
	},
	{
		name: "assert the rail has no running animation",
		match: /^the launch rail has no running animation$/,
		run: async ({ world }) => {
			expect(
				await world.page
					.getByTestId("launch-rail")
					.evaluate(
						(element) =>
							element
								.getAnimations({ subtree: true })
								.filter((animation) => animation.playState === "running")
								.length,
					),
			).toBe(0);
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
		name: "assert the draft has no rail",
		match: /^the draft shows no launch rail$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("launch-rail")).toHaveCount(0);
		},
	},
	{
		name: "assert the draft's launch error",
		match: /^the draft says it did not start: "(.+)"$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("composer-launch-error")).toHaveText(
				`Not started. ${match[1] ?? ""}`,
			);
		},
	},
	{
		name: "assert the draft has no launch error",
		match: /^the draft shows no launch error$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("composer-launch-error")).toHaveCount(
				0,
			);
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
