import { expect, type Page } from "@playwright/test";
import type { LaunchStep } from "../../../src/lib/contracts/session-workspace.js";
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

/** The launch's session row, as the server's shell feed sends it. */
const launchRow = (
	accountId: unknown,
	launch:
		| { readonly phase: "preparing"; readonly steps: readonly LaunchStep[] }
		| { readonly phase: "ready"; readonly setup: Setup },
) => ({
	id: SESSION,
	accountId: typeof accountId === "string" ? accountId : null,
	title: PROMPT,
	status:
		launch.phase === "ready" && launch.setup !== "failed" ? "busy" : "idle",
	activity: rowActivity(launch.phase === "ready" && launch.setup !== "failed"),
	projectSlug: "myapp",
	updatedAt: PINNED_CLOCK_MS,
	...(launch.phase === "preparing"
		? {
				launch: {
					kind: "new-worktree",
					phase: "preparing",
					startedAt: PINNED_CLOCK_MS,
					branch: BRANCH,
				},
				launchSteps: launch.steps,
			}
		: {
				git: { branch: BRANCH, worktree: "fix-flaky-sidebar" },
				launch: {
					kind: "new-worktree",
					phase: "ready",
					startedAt: STARTED_AT,
					readyAt: READY_AT,
					branch: BRANCH,
				},
			}),
});

/** A launch's Git steps partway through checking out its files. */
const checkingOut = (percent: number): readonly LaunchStep[] => [
	{ id: "fetch", status: "skipped" },
	{
		id: "branch",
		status: "done",
		detail: BRANCH,
		startedAt: PINNED_CLOCK_MS,
		endedAt: PINNED_CLOCK_MS,
	},
	{ id: "checkout", status: "running", percent, startedAt: PINNED_CLOCK_MS },
	{ id: "submodules", status: "pending" },
];

/** The send starts the session at once: the server answers with its preparing row. */
function launchPreparing(page: Page, steps: readonly LaunchStep[]) {
	const rpc = requireRpcControl(page);
	rpc.setStubs({
		CreateSession: async (payload) => {
			rpc.upsertShellRow(
				launchRow(payload["instanceId"], { phase: "preparing", steps }),
			);
			return { projectSlug: "myapp", sessionId: SESSION };
		},
	});
}

/** A launch that made its worktree, whose session opens with the setup script in the given state. */
function launchWorktree(page: Page, setup: Setup) {
	const rpc = requireRpcControl(page);
	rpc.setStubs({
		CreateSession: async (payload) => {
			rpc.upsertShellRow(
				launchRow(payload["instanceId"], { phase: "ready", setup }),
			);
			rpc.setDetailRows(
				SESSION,
				setup === "is missing" ? [] : detailRowsOf(setupMessage(setup)),
			);
			return { projectSlug: "myapp", sessionId: SESSION };
		},
	});
}

/** The launch's CreateSession, which carries its first message. */
const launchRequest = (page: Page) =>
	requireRpcControl(page).waitForRequest(
		(candidate) => sentInput(candidate)?.["text"] === PROMPT,
	);

const launchItem = (page: Page) =>
	page.locator(`#session-list [data-session-id="${SESSION}"]`);

/** The launch row's place in the session list while it prepared. */
const preparingPlace = new WeakMap<Page, number>();

const placeOf = (page: Page) =>
	page
		.locator("#session-list [data-session-id]")
		.evaluateAll(
			(rows, id) =>
				rows.findIndex((row) => row.getAttribute("data-session-id") === id),
			SESSION,
		);

const summary = (page: Page) => page.getByTestId("launch-rail-summary");
const squash = (text: string) => text.replace(/\s+/g, "");

export const launchRailHandlers: StepHandler[] = [
	{
		name: "start a launch checking out its files",
		match: /^the launch is checking out files at (\d+) percent$/,
		run: ({ world, match }) =>
			launchPreparing(world.page, checkingOut(Number(match[1]))),
	},
	{
		name: "report the launch's checkout",
		match: /^the launch reports checking out files at (\d+) percent$/,
		run: async ({ world, match }) => {
			const rpc = requireRpcControl(world.page);
			rpc.upsertShellRow(
				launchRow((await launchRequest(world.page)).payload["instanceId"], {
					phase: "preparing",
					steps: checkingOut(Number(match[1])),
				}),
			);
		},
	},
	{
		name: "make the launch's worktree",
		match: /^the launch's worktree is ready$/,
		run: async ({ world }) => {
			const rpc = requireRpcControl(world.page);
			rpc.upsertShellRow({
				...launchRow((await launchRequest(world.page)).payload["instanceId"], {
					phase: "ready",
					setup: "is missing",
				}),
				status: "idle",
				activity: rowActivity(false),
			});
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
			const request = await launchRequest(world.page);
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
		name: "fail the launch",
		match: /^the launch fails with "([^"]+)"$/,
		run: async ({ world, match }) => {
			const rpc = requireRpcControl(world.page);
			const draftId = String(
				(await launchRequest(world.page)).payload["draftId"],
			);
			// One commit hands the first message back to its draft with the error and deletes the session.
			rpc.returnInputDraft(draftId, PROMPT, match[1] ?? "");
			rpc.removeShellRow(SESSION, {
				returnedTo: draftId,
				projectSlug: "myapp",
			});
		},
	},
	{
		name: "assert the preparing sidebar row",
		match: /^the launch's sidebar row says "([^"]+)" while it prepares$/,
		run: async ({ world, match }) => {
			const item = launchItem(world.page);
			await expect(item).toHaveAttribute("data-preparing", "");
			await expect(item.getByTestId("session-launch-line")).toHaveText(
				match[1] ?? "",
			);
			preparingPlace.set(world.page, await placeOf(world.page));
		},
	},
	{
		name: "assert the ready sidebar row kept its place",
		match: /^the launch's sidebar row is ready in the same place$/,
		run: async ({ world }) => {
			const item = launchItem(world.page);
			await expect(item).toHaveCount(1);
			await expect(item).not.toHaveAttribute("data-preparing");
			await expect(item.getByTestId("session-launch-line")).toHaveCount(0);
			expect(await placeOf(world.page)).toBe(preparingPlace.get(world.page));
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
