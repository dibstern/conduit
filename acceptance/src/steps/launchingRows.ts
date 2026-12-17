import { expect, type Page } from "@playwright/test";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import {
	requireDaemonControl,
	requireRpcControl,
	setSessionRowStatus,
} from "./shared.js";

export const sessionIdOf = (page: Page): string => {
	const sessionId = new URL(page.url()).pathname.split("/")[2];
	if (!sessionId) throw new Error("Launching rows require an open session");
	return sessionId;
};

const created = PINNED_CLOCK_MS - 10 * 60_000;

/** The flaky-test agent's Child Session, named as the Claude provider names them. */
export const FLAKY_TEST_SESSION = "claude-subagent-flaky-test";

/** The flaky-test agent's brief: four paragraphs, long enough to scroll its open row's prompt. */
export const FLAKY_TEST_PROMPT = [
	"The checkout test in test/e2e/specs/checkout.spec.ts fails about one run in five on CI and never locally. Find out why before changing anything.",
	"Run it in a loop with pnpm test --watch and keep every failure's first error. If the failures share a cause, write down the order of events that produces it; if they don't, say so and stop.",
	"Do not raise timeouts, add retries or skip the test. A fix that hides the race is worse than no fix. If the cause is in the app rather than the test, fix the app and say which file.",
	"When you're done, reply with the cause in one sentence, the files you changed and the command that now passes twenty times in a row.",
].join("\n\n");

/** How the server ended a step: its outcome as its status, or what else ended it. */
type Ending = {
	readonly status?: "completed" | "error" | "stopped";
	readonly endedBy?: "delisted" | "lost";
};

/** One launching tool call per row state, named and shaped as the Claude
 *  provider persists them (an Agent call is stored as canonical Task). A step
 *  with no `end` is one the server still holds open. */
const LAUNCHES: readonly {
	readonly description: string;
	readonly tool: "Task" | "Bash";
	readonly background?: true;
	readonly end?: Ending;
	readonly metadata: Readonly<Record<string, unknown>>;
}[] = [
	{
		description: "Map the session store",
		end: { status: "completed" },
		tool: "Task",
		metadata: { providerTaskId: "task-fg", taskStartedAt: created + 1000 },
	},
	{
		description: "Run the dev server",
		tool: "Bash",
		background: true,
		metadata: {
			providerTaskId: "task-shell",
			taskStartedAt: PINNED_CLOCK_MS - 95_000,
		},
	},
	{
		description: "Fix the flaky test",
		tool: "Task",
		background: true,
		metadata: {
			providerTaskId: "task-agent",
			sessionId: FLAKY_TEST_SESSION,
			taskStartedAt: PINNED_CLOCK_MS - 42_000,
			currentStep: "Running pnpm test",
			totalTokens: 12_400,
			toolUses: 3,
		},
	},
	{
		description: "Review the router",
		end: { status: "completed" },
		tool: "Task",
		background: true,
		metadata: {
			providerTaskId: "task-review",
			taskDurationMs: 18_177,
			totalTokens: 23_551,
			toolUses: 6,
		},
	},
	{
		description: "Run the e2e suite",
		end: { status: "error" },
		tool: "Bash",
		background: true,
		metadata: {
			providerTaskId: "task-e2e",
			taskStartedAt: created + 2000,
			endTime: created + 2000 + 252_000,
		},
	},
	{
		description: "Profile the build",
		end: { status: "stopped" },
		tool: "Task",
		background: true,
		metadata: {
			providerTaskId: "task-profile",
			taskDurationMs: 61_000,
			totalTokens: 8_200,
			toolUses: 2,
		},
	},
	{
		description: "Watch the logs",
		end: { endedBy: "delisted" },
		tool: "Bash",
		background: true,
		metadata: {
			providerTaskId: "task-logs",
			taskStartedAt: created + 3000,
		},
	},
];

const callIdOf = (description: string): string => {
	const index = LAUNCHES.findIndex((row) => row.description === description);
	if (index < 0) throw new Error(`No launching row for ${description}`);
	return `call-launch-${index}`;
};

export const rowOf = (page: Page, description: string) =>
	page.locator(`#messages .tool-item[data-tool-id="${callIdOf(description)}"]`);

const STATES: Record<string, string> = {
	running: "running",
	done: "completed",
	failed: "failed",
	stopped: "stopped",
	"no longer listed": "ended",
	lost: "ended",
};

const ENDINGS: Record<string, Ending> = {
	done: { status: "completed" },
	"no longer listed": { endedBy: "delisted" },
	lost: { endedBy: "lost" },
};

/** The launch turn each page published: its session, whether its reply is
 *  still open, and the ends the server has since changed (undefined: open again). */
const launchTurns = new WeakMap<
	Page,
	{
		readonly sessionId: string;
		live: boolean;
		readonly ends: Map<string, Ending | undefined>;
	}
>();

const launchTurnOf = (page: Page) => {
	const turn = launchTurns.get(page);
	if (!turn) throw new Error("No launch turn was published");
	return turn;
};

/** The server ends (or reopens) launched steps and sends their rows again. */
export const endLaunches = (
	page: Page,
	ends: Readonly<Record<string, Ending | undefined>>,
): void => {
	const turn = launchTurnOf(page);
	for (const [description, end] of Object.entries(ends))
		turn.ends.set(description, end);
	publishLaunchTurn(page);
};

/** Every task still running finishes, as its task notification ends its step. */
export const finishRunningLaunches = (page: Page): void =>
	endLaunches(
		page,
		Object.fromEntries(
			LAUNCHES.filter((launch) => !launch.end).map((launch) => [
				launch.description,
				{ status: "completed" },
			]),
		),
	);

const breathing = (page: Page) =>
	page
		.locator("#messages .turn-activity")
		.first()
		.locator('[aria-label^="Activity timeline"] [data-step-id]')
		.evaluateAll(
			(steps) =>
				steps.filter((step) => getComputedStyle(step).animationName !== "none")
					.length,
		);

/** The turn that launched one task per row state; a live one has no reply end yet. */
const publishLaunchTurn = (page: Page) => {
	const { sessionId, live, ends } = launchTurnOf(page);
	requireDaemonControl(page).sendMessage({
		type: "mock_transcript_snapshot",
		sessionId,
		history: {
			hasMore: false,
			messages: [
				{
					id: "msg-launch-user",
					role: "user",
					time: { created },
					parts: [
						{
							id: "part-launch-user",
							type: "text",
							text: "Fix the flaky test and keep the dev server up",
						},
					],
				},
				{
					id: "msg-launch-agent",
					role: "assistant",
					parentID: "msg-launch-user",
					time: live
						? { created: created + 1 }
						: { created: created + 1, completed: created + 60_000 },
					parts: [
						...LAUNCHES.map(
							({ description, tool, background, metadata }, index) => {
								const end = ends.has(description)
									? ends.get(description)
									: LAUNCHES[index]?.end;
								return {
									id: `part-launch-${index}`,
									type: "tool",
									tool,
									callID: `call-launch-${index}`,
									state: {
										...(end ?? { status: "running" }),
										input:
											tool === "Bash"
												? { tool, command: description, description }
												: {
														tool,
														description,
														prompt:
															description === "Fix the flaky test"
																? FLAKY_TEST_PROMPT
																: description,
														subagentType: "general-purpose",
													},
										output: "Started in the background.",
										...(background && { background }),
										metadata,
									},
									time: {
										start: created + 1000 * (index + 1),
										...(end && { end: created + 1000 * (index + 1) + 500 }),
									},
								};
							},
						),
						{
							id: "part-launch-reply",
							type: "text",
							text: "The dev server and the flaky-test agent are running in the background.",
						},
					],
				},
			],
		},
	});
};

export const launchingRowsHandlers: StepHandler[] = [
	{
		name: "seed the root session's live background tasks",
		match:
			/^the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell$/,
		run: ({ world }) => {
			const rpc = requireRpcControl(world.page);
			const id = sessionIdOf(world.page);
			const row = rpc.shellRows?.find(
				(candidate) => (candidate as { id?: string }).id === id,
			);
			rpc.setShellRows([
				{
					...(row as object | undefined),
					id,
					status: "idle",
					updatedAt: PINNED_CLOCK_MS,
					backgroundWork: "working",
					// The server rolls working background work into attention.
					attention: "working",
					backgroundTasks: [
						{
							id: "task-shell",
							type: "local_bash",
							description: "Run the dev server",
							firstSeenAt: PINNED_CLOCK_MS - 95_000,
						},
						{
							id: "task-agent",
							type: "local_agent",
							description: "Fix the flaky test",
							firstSeenAt: PINNED_CLOCK_MS - 42_000,
							childSessionId: FLAKY_TEST_SESSION,
						},
						{
							id: "task-nested",
							type: "local_bash",
							description: "pnpm test --watch",
							firstSeenAt: PINNED_CLOCK_MS - 20_000,
							parentTaskId: "task-agent",
						},
					],
				},
			]);
		},
	},
	{
		name: "end every live background task",
		match: /^the session's live background tasks all finish$/,
		run: ({ world }) => {
			const rpc = requireRpcControl(world.page);
			const id = sessionIdOf(world.page);
			const row = rpc.shellRows?.find(
				(candidate) => (candidate as { id?: string }).id === id,
			);
			// undefined drops out of the JSON snapshot, clearing the tasks.
			rpc.setShellRows([
				...(rpc.shellRows ?? []).filter((candidate) => candidate !== row),
				{
					...(row as object | undefined),
					id,
					backgroundWork: undefined,
					attention: undefined,
					backgroundTasks: undefined,
				},
			]);
			finishRunningLaunches(world.page);
		},
	},
	{
		name: "end a launched step on the server",
		match: /^the server ends "(.+)" as (done|no longer listed|lost)$/,
		run: ({ world, match }) =>
			endLaunches(world.page, {
				[match[1] ?? ""]: ENDINGS[match[2] ?? ""],
			}),
	},
	{
		name: "reopen a launched step on the server",
		match: /^the server resumes "(.+)"$/,
		run: ({ world, match }) =>
			endLaunches(world.page, { [match[1] ?? ""]: undefined }),
	},
	{
		name: "advance the launching row clock",
		match: /^the launching row clock advances by ([0-9]+) seconds$/,
		run: async ({ world, match }) => {
			await world.page.clock.setFixedTime(
				new Date(PINNED_CLOCK_MS + Number(match[1]) * 1000),
			);
		},
	},
	{
		name: "assert the Tasks badge",
		match: /^the Tasks badge (?:reads "([0-9]+) running"|is gone)$/,
		run: async ({ world, match }) => {
			const badge = world.page.locator(
				'#messages [data-testid="turn-show-bar"] [data-testid="turn-tasks-badge"]',
			);
			if (match[1] === undefined) await expect(badge).toHaveCount(0);
			else
				await expect(badge).toHaveText(
					new RegExp(`^\\s*${match[1]}\\s+running\\s*$`),
				);
		},
	},
	{
		name: "assert breathing launching steps",
		match: /^(no|[0-9]+) launching steps? breathes? on the activity strip$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() => breathing(world.page))
				.toBe(match[1] === "no" ? 0 : Number(match[1]));
		},
	},
	{
		name: "seed a turn that launched a task in every state",
		match:
			/^the transcript has a (live )?turn that launched a task in every state$/,
		run: async ({ world, match }) => {
			const live = match[1] !== undefined;
			launchTurns.set(world.page, {
				sessionId: sessionIdOf(world.page),
				live,
				ends: new Map(),
			});
			publishLaunchTurn(world.page);
			if (live)
				setSessionRowStatus(world.page, sessionIdOf(world.page), "busy");
			await expect(
				world.page.locator("#messages .turn-activity-toggle").first(),
			).toBeVisible();
		},
	},
	{
		name: "settle the launching turn",
		match: /^the launching turn settles$/,
		run: async ({ world }) => {
			launchTurnOf(world.page).live = false;
			publishLaunchTurn(world.page);
			setSessionRowStatus(world.page, sessionIdOf(world.page), "idle");
			await expect(
				world.page.locator("#messages .turn-activity-toggle").first(),
			).toContainText("Worked");
		},
	},
	{
		name: "open the turn's steps",
		match: /^I open the turn's steps$/,
		run: async ({ world }) => {
			const toggle = world.page
				.locator("#messages .turn-activity-toggle")
				.first();
			if ((await toggle.getAttribute("aria-expanded")) === "false")
				await toggle.click();
			await expect(toggle).toHaveAttribute("aria-expanded", "true");
		},
	},
	{
		name: "assert a foreground task stays an ordinary step",
		match: /^the "(.+)" step is an ordinary foreground step$/,
		run: async ({ world, match }) => {
			const row = rowOf(world.page, match[1] ?? "");
			await expect(row).toBeVisible();
			await expect(row).not.toHaveAttribute("data-launch-state");
			await expect(row.locator(".launch-meta")).toHaveCount(0);
		},
	},
	{
		name: "assert a launching row's state and meta",
		match:
			/^the "(.+)" launching row is (running|done|failed|stopped|no longer listed|lost) and reads "(.+)"$/,
		run: async ({ world, match }) => {
			const row = rowOf(world.page, match[1] ?? "");
			await expect(row).toHaveAttribute(
				"data-launch-state",
				STATES[match[2] ?? ""] ?? "",
			);
			await expect(row.locator(".launch-meta")).toHaveText(match[3] ?? "");
		},
	},
	{
		name: "assert a launching row's current step and nested count",
		match: /^the "(.+)" launching row is doing "(.+)" with (\+[0-9]+ tasks?)$/,
		run: async ({ world, match }) => {
			const row = rowOf(world.page, match[1] ?? "");
			await expect(row.locator(".launch-step")).toHaveText(`· ${match[2]}`);
			await expect(row.locator(".launch-nested")).toHaveText(match[3] ?? "");
		},
	},
	{
		name: "assert a launching row has no step or nested count",
		match: /^the "(.+)" launching row shows no step and no nested tasks$/,
		run: async ({ world, match }) => {
			const row = rowOf(world.page, match[1] ?? "");
			await expect(row.locator(".launch-step")).toHaveCount(0);
			await expect(row.locator(".launch-nested")).toHaveCount(0);
		},
	},
	{
		name: "assert a launching row's accessible label",
		match: /^the "(.+)" launching row announces "(.+)"$/,
		run: async ({ world, match }) => {
			const button = rowOf(world.page, match[1] ?? "")
				.locator("button")
				.first();
			await expect(button).toHaveAttribute(
				"aria-label",
				new RegExp(
					`, ${(match[2] ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
				),
			);
		},
	},
];
