import { expect, type Page } from "@playwright/test";
import type { RootTaskRun } from "../../../src/lib/contracts/root-tasks.js";
import { runKey } from "../../../src/lib/root-tasks.js";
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

/** How the Run Ledger ended a run. */
type Ending = Required<Pick<RootTaskRun, "outcome">> &
	Pick<RootTaskRun, "reason">;

/** One launching tool call per row state, named and shaped as the Claude
 *  provider persists them (an Agent call is stored as canonical Task). A launch
 *  with no `end` is one whose run is open. */
const LAUNCHES: readonly {
	readonly description: string;
	readonly tool: "Task" | "Bash";
	readonly background?: true;
	readonly end?: Ending;
	readonly taskId: string;
	readonly openedAt: number;
	/** The progress its launching call holds. */
	readonly metadata?: Readonly<Record<string, unknown>>;
}[] = [
	{
		description: "Map the session store",
		end: { outcome: "completed" },
		tool: "Task",
		taskId: "task-fg",
		openedAt: created + 1000,
	},
	{
		description: "Run the dev server",
		tool: "Bash",
		background: true,
		taskId: "task-shell",
		openedAt: PINNED_CLOCK_MS - 95_000,
	},
	{
		description: "Fix the flaky test",
		tool: "Task",
		background: true,
		taskId: "task-agent",
		openedAt: PINNED_CLOCK_MS - 42_000,
		metadata: {
			currentStep: "Running pnpm test",
			totalTokens: 12_400,
			toolUses: 3,
		},
	},
	{
		description: "Review the router",
		end: { outcome: "completed" },
		tool: "Task",
		background: true,
		taskId: "task-review",
		openedAt: created + 1500,
		metadata: { taskDurationMs: 18_177, totalTokens: 23_551, toolUses: 6 },
	},
	{
		description: "Run the e2e suite",
		end: { outcome: "failed" },
		tool: "Bash",
		background: true,
		taskId: "task-e2e",
		openedAt: created + 2000,
		metadata: { endTime: created + 2000 + 252_000 },
	},
	{
		description: "Profile the build",
		end: { outcome: "stopped" },
		tool: "Task",
		background: true,
		taskId: "task-profile",
		openedAt: created + 2500,
		metadata: { taskDurationMs: 61_000, totalTokens: 8_200, toolUses: 2 },
	},
	{
		description: "Watch the logs",
		end: { outcome: "lost", reason: "off list" },
		tool: "Bash",
		background: true,
		taskId: "task-logs",
		openedAt: created + 3000,
	},
];

const callIdOf = (description: string): string => {
	if (description === "resumed Review the router") return "call-launch-resume";
	if (description === "Tidy the changelog")
		return runKey({ taskId: "task-main", runId: "task-main-1" });
	const index = LAUNCHES.findIndex((row) => row.description === description);
	if (index < 0) throw new Error(`No launching row for ${description}`);
	return `call-launch-${index}`;
};

export const rowOf = (page: Page, description: string) =>
	page.locator(
		`#messages .tool-item[data-tool-id=${JSON.stringify(callIdOf(description))}]`,
	);

/** What a page's server says of its launch turn: the tool calls, and their runs in the root message. */
interface LaunchTurn {
	readonly sessionId: string;
	/** What its calls launch: nothing in a turn that only replies. */
	readonly launches: readonly (typeof LAUNCHES)[number][];
	live: boolean;
	checking: boolean;
	version: number;
	/** The launches whose runs have ended. */
	readonly ends: Map<string, Ending>;
	readonly paused: Set<string>;
	/** Runs beyond one per launch, by key: the nested shell's, a resumed task's, one no call launched. */
	readonly more: Map<string, RootTaskRun>;
}
const launchTurns = new WeakMap<Page, LaunchTurn>();
/** The command each named task runs, which a scenario gives before its turn. */
const commands = new WeakMap<Page, Map<string, string>>();

const launchTurnOf = (page: Page) => {
	const turn = launchTurns.get(page);
	if (!turn) throw new Error("No launch turn was published");
	return turn;
};

/** The server changes its runs, and sends the transcript and the root message again. */
const changeLaunches = (page: Page, change: (turn: LaunchTurn) => void) => {
	change(launchTurnOf(page));
	publishLaunchTurn(page);
};

const openRun = (
	taskId: string,
	{ tool = "Bash", ...more }: Partial<RootTaskRun> & { tool?: "Task" | "Bash" },
): RootTaskRun => ({
	key: { taskId, runId: `${taskId}-1` },
	taskType: tool === "Task" ? "local_agent" : "local_bash",
	kind: tool === "Task" ? "subagent" : "shell",
	class: "work",
	description: taskId,
	state: "open",
	checking: false,
	paused: false,
	pausedMs: 0,
	backgrounded: true,
	ambient: false,
	openedAt: PINNED_CLOCK_MS,
	...more,
});

/** Launched by a call further up the agent's transcript than its Child Session loads. */
const NESTED = openRun("task-nested", {
	parent: { taskId: "task-agent" },
	toolCallId: "call-nested-watch",
	description: "pnpm test --watch",
	openedAt: PINNED_CLOCK_MS - 20_000,
});

/** What the Run Ledger holds for the launch turn: one run per launch, and `more`. */
const launchRuns = (page: Page): RootTaskRun[] => {
	const { launches, ends, paused, checking, more } = launchTurnOf(page);
	const runs = launches.map(
		({ description, tool, background, taskId, openedAt }, index) => {
			const end = ends.get(description);
			return openRun(taskId, {
				tool,
				toolCallId: `call-launch-${index}`,
				description,
				detail:
					tool === "Task"
						? "general-purpose"
						: (commands.get(page)?.get(description) ?? description),
				backgrounded: background === true,
				openedAt,
				...(description === "Fix the flaky test" && {
					childSessionId: FLAKY_TEST_SESSION,
				}),
				...(paused.has(description) && {
					paused: true,
					pausedAt: PINNED_CLOCK_MS - 12_000,
				}),
				...(end && { state: "ended", ...end }),
			});
		},
	);
	return [...runs, ...more.values()].map((run) =>
		run.state === "ended" ? run : { ...run, checking },
	);
};

const publishLaunchRuns = (page: Page) => {
	const turn = launchTurnOf(page);
	const runs = launchRuns(page);
	const open = runs.filter((run) => run.state !== "ended");
	turn.version += 1;
	requireRpcControl(page).setRootTasks({
		rootId: turn.sessionId,
		version: turn.version,
		open,
		ended: runs.filter((run) => run.state === "ended"),
		statuses: { [turn.sessionId]: open.length > 0 ? "working" : "idle" },
	});
};

export const nameTaskCommand = (
	page: Page,
	description: string,
	command: string,
): void => {
	commands.set(page, new Map(commands.get(page)).set(description, command));
};

/** While the server re-checks its tasks, each open run is unconfirmed. */
export const recheckLaunches = (page: Page): void =>
	changeLaunches(page, (turn) => {
		turn.checking = true;
	});

/** Every run still open completes. */
export const finishRunningLaunches = (page: Page): void =>
	changeLaunches(page, (turn) => {
		turn.paused.clear();
		for (const { description } of turn.launches)
			if (!turn.ends.has(description))
				turn.ends.set(description, { outcome: "completed" });
		for (const [id, run] of turn.more)
			turn.more.set(id, { ...run, state: "ended", outcome: "completed" });
	});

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
	publishLaunchRuns(page);
	const { sessionId, launches, live, ends, more } = launchTurnOf(page);
	const resumed = more.get("task-review");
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
						...launches.map(
							({ description, tool, background, metadata }, index) => {
								const end = ends.get(description);
								return {
									id: `part-launch-${index}`,
									type: "tool",
									tool,
									callID: `call-launch-${index}`,
									state: {
										status:
											end === undefined || end.outcome === "lost"
												? "running"
												: {
														completed: "completed",
														failed: "error",
														stopped: "stopped",
													}[end.outcome],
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
										...(metadata && { metadata }),
									},
									time: {
										start: created + 1000 * (index + 1),
										...(end && { end: created + 1000 * (index + 1) + 500 }),
									},
								};
							},
						),
						...(resumed
							? [
									{
										id: "part-launch-resume",
										type: "tool",
										tool: "SendMessage",
										callID: resumed.toolCallId,
										state: {
											status: "completed",
											input: {
												to: "task-review",
												message: "Check the guards too",
											},
											output: "Message queued for delivery.",
										},
										time: { start: created + 20_000, end: created + 20_500 },
									},
								]
							: []),
						...(live && launches.length === 0
							? []
							: [
									{
										id: "part-launch-reply",
										type: "text",
										text:
											launches.length > 0
												? "The dev server and the flaky-test agent are running in the background."
												: "I'll tidy the changelog.",
									},
								]),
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
		name: "end a launched run on the server",
		match:
			/^the server ends "(.+)" as (completed|failed|stopped|lost)(?: because "(.+)")?$/,
		run: ({ world, match }) =>
			changeLaunches(world.page, (turn) => {
				turn.ends.set(match[1] ?? "", {
					outcome: match[2] as Ending["outcome"],
					...(match[3] !== undefined && { reason: match[3] }),
				});
			}),
	},
	{
		name: "reopen a launched run on the server",
		match: /^the server finds "(.+)" still running$/,
		run: ({ world, match }) =>
			changeLaunches(world.page, (turn) => {
				turn.ends.delete(match[1] ?? "");
			}),
	},
	{
		name: "pause a launched run",
		match: /^the server pauses "(.+)" for the last 12 seconds$/,
		run: ({ world, match }) =>
			changeLaunches(world.page, (turn) => {
				turn.paused.add(match[1] ?? "");
			}),
	},
	{
		name: "resume a finished agent with a message",
		match: /^the finished "Review the router" agent is resumed by a message$/,
		run: ({ world }) =>
			changeLaunches(world.page, (turn) => {
				turn.more.set(
					"task-review",
					openRun("task-review", {
						tool: "Task",
						key: { taskId: "task-review", runId: "task-review-2" },
						toolCallId: "call-launch-resume",
						description: "Review the router",
						detail: "general-purpose",
						openedAt: PINNED_CLOCK_MS - 30_000,
					}),
				);
			}),
	},
	{
		name: "background the main session",
		match: /^the main session is sent to the background$/,
		run: ({ world }) =>
			changeLaunches(world.page, (turn) => {
				turn.more.set(
					"task-main",
					openRun("task-main", {
						tool: "Task",
						description: "Tidy the changelog",
						openedAt: PINNED_CLOCK_MS - 15_000,
					}),
				);
			}),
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
				launches: LAUNCHES,
				live,
				checking: false,
				version: 0,
				ends: new Map(
					LAUNCHES.flatMap(({ description, end }) =>
						end ? [[description, end] as const] : [],
					),
				),
				paused: new Set(),
				more: new Map([["task-nested", NESTED]]),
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
		name: "seed a turn that only replied",
		match:
			/^the transcript has a (turn that only replied|live turn that has said nothing yet)$/,
		run: async ({ world, match }) => {
			const live = match[1] !== "turn that only replied";
			launchTurns.set(world.page, {
				sessionId: sessionIdOf(world.page),
				launches: [],
				live,
				checking: false,
				version: 0,
				ends: new Map(),
				paused: new Set(),
				more: new Map(),
			});
			publishLaunchTurn(world.page);
			if (live)
				setSessionRowStatus(world.page, sessionIdOf(world.page), "busy");
			await expect(
				live
					? world.page.getByTestId("turn-opening")
					: world.page.getByText("I'll tidy the changelog."),
			).toBeVisible();
			await expect(
				world.page.locator("#messages .turn-activity-toggle"),
			).toHaveCount(0);
		},
	},
	{
		name: "assert the turn has one working header",
		match: /^the panel's head replaces the turn's opening line$/,
		run: async ({ world }) => {
			await expect(
				world.page.locator("#messages .turn-activity-toggle"),
			).toHaveCount(1);
			await expect(world.page.getByTestId("turn-opening")).toHaveCount(0);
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
		name: "assert a launching row's state and meta",
		match:
			/^the "(.+)" launching row is (running|paused|completed|failed|interrupted) and reads "(.+)"$/,
		run: async ({ world, match }) => {
			const row = rowOf(world.page, match[1] ?? "");
			await expect(row).toHaveAttribute("data-launch-state", match[2] ?? "");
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
