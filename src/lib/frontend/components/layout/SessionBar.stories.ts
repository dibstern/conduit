import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { tick } from "svelte";
import type { SessionGoalChangedPayload } from "../../../contracts/stored-event.js";
import type { GoalDetails, GoalSummary } from "../../../contracts/ws-rpc.js";
import { getOrCreateSessionActivity } from "../../stores/chat.svelte.js";
import {
	applyGetAgentsResponse,
	applyGetModelsResponse,
	clearDiscoveryState,
} from "../../stores/discovery.svelte.js";
import { featureFlags } from "../../stores/feature-flags.svelte.js";
import { goalDetails } from "../../stores/goal.svelte.js";
import { instanceState } from "../../stores/instance.svelte.js";
import { projectState } from "../../stores/project.svelte.js";
import { routerState } from "../../stores/router.svelte.js";
import {
	applyFamilyChange,
	clearSessionState,
	findSession,
	sessionState,
} from "../../stores/session.svelte.js";
import { sessionSkillsState } from "../../stores/session-skills.svelte.js";
import { sessionViewState } from "../../stores/session-view.svelte.js";
import {
	destroyAll,
	handlePtyOutput,
	openPanel,
	terminalState,
} from "../../stores/terminal.svelte.js";
import { dimThemeColor, setThemeMode } from "../../stores/theme.svelte.js";
import { uiState } from "../../stores/ui.svelte.js";
import { wsDebugState } from "../../stores/ws-debug.svelte.js";
import { mockSession, mockSessionLongTitle } from "../../stories/mocks.js";
import {
	openSessionForSetup,
	setSessionGoalForSetup,
	WORKING_ACTIVITY,
} from "../../stories/session-setup.js";
import {
	connectedSocket,
	connectingSocket,
	replyRpc,
} from "../../stories/sockets.js";
import { inspectTouchTarget } from "../../stories/touch-target.js";
import { applySessionChange } from "../../transport/session-subscription.svelte.js";
import type { rpc } from "../../transport/ws-rpc-client.js";
import type {
	BannerConfig,
	OpenCodeInstance,
	SessionInfo,
} from "../../types.js";
import {
	stoppingTasks,
	tasksPanel,
} from "../session/background-tasks.svelte.js";
import { sideThreadsPanel } from "../session/side-threads.svelte.js";
import SessionBarPhoneFrame from "./__fixtures__/SessionBarPhoneFrame.svelte";

let sequence = 0;

// Only stories that open a session sheet answer its auto-settle read: a
// connected socket also turns the bar's connection dot green.
const answerAutoSettle = () => {
	const restoreSocket = connectedSocket();
	const restoreOutlook = replyRpc("GetSessionAutoSettleOutlook", () => ({
		kind: "paused",
		reason: "awaiting-activity",
	}));
	return () => {
		restoreOutlook();
		restoreSocket();
	};
};

let desktopNow = Date.now();
const setDesktopAutoSettle = fn((payload: unknown) => {
	expect(payload).toMatchObject({ sessionId: mockSession.id, disabled: true });
	return { kind: "off" };
});
function answerDesktopAutoSettle() {
	sessionState.now = desktopNow;
	setDesktopAutoSettle.mockClear();
	const restoreSocket = connectedSocket();
	const restoreRead = replyRpc("GetSessionAutoSettleOutlook", desktopOutlook);
	const restoreWrite = replyRpc("SetSessionAutoSettle", setDesktopAutoSettle);
	return () => {
		restoreWrite();
		restoreRead();
		restoreSocket();
	};
}

/** A pinned, snoozed or settled session holds auto-settle, in that order. */
const HELD_OUTLOOKS = [
	["pinnedAt", { kind: "paused", reason: "pinned" }],
	["snoozedAt", { kind: "paused", reason: "snoozed" }],
	["settledAt", { kind: "settled" }],
] as const;

function desktopOutlook() {
	const row = { ...sessionState.sessions.get(mockSession.id) };
	const held = HELD_OUTLOOKS.find(([field]) => row[field] != null);
	return held
		? held[1]
		: { kind: "scheduled", at: desktopNow + 2 * 86_400_000 };
}

async function desktopMenu() {
	const menu = await within(document.body).findByTestId(
		"session-bar-overflow-menu",
	);
	await waitFor(() =>
		expect(menu.querySelector("[data-switch-status]")).toHaveTextContent("·"),
	);
	return menu;
}

/** Drop-down sheets glide in; measure them where they rest. */
async function settleSheets() {
	await new Promise(requestAnimationFrame);
	await Promise.allSettled(
		document
			.getAnimations()
			// Spinners loop forever; only the glide's transitions finish.
			.filter((animation) => animation instanceof CSSTransition)
			.map((animation) => animation.finished),
	);
}

async function sessionSheet(testId: string) {
	const sheet = await within(document.body).findByTestId(testId);
	await settleSheets();
	await waitFor(() =>
		expect(sheet.querySelector("[data-switch-status]")).toHaveTextContent(
			"On · waits for new activity",
		),
	);
	return sheet;
}

type Row = Pick<SessionInfo, "id" | "title"> & Partial<SessionInfo>;

function seedSessions(rows: readonly Row[]): void {
	const sessions: SessionInfo[] = rows.map((row) => ({
		accountId: null,
		status: "idle",
		projectSlug: "conduit",
		...row,
	}));
	applySessionChange({
		_tag: "snapshot",
		rows: sessions,
		sequence: ++sequence,
	});
	applySessionChange({ _tag: "synchronized" });
}

const goalCheckFixtures = [
	{ minutes: 8, reason: "29/38 pass. Three baselines are stale." },
	{ minutes: 19, reason: "33/38. Focus ring regressed." },
	{ minutes: 31, reason: "35/38. jump-to-live fails." },
	{ minutes: 36, reason: "38/38 once. Needs a second run." },
];

const fixtureClock = (at: number) =>
	new Date(at).toLocaleTimeString("en-US", {
		timeZone: "UTC",
		hour: "numeric",
		minute: "2-digit",
	});

const mockSessionGoal = () => findSession(mockSession.id)?.goalState;

const getGoalDetails = fn<
	(input: Parameters<typeof rpc<"GetGoalDetails">>[1]) => Promise<GoalDetails>
>(async ({ sessionId }): Promise<GoalDetails> => {
	const facts = findSession(sessionId)?.goalState;
	const goal = facts?.goal ?? facts?.endedGoal;
	if (!goal)
		return { summaryEnabled: false, checks: [], tokensSinceStart: null };
	const count = facts?.ended === "met" ? 4 : Math.min(goal.iterations, 3);
	return {
		summaryEnabled: false,
		judgeModel: "Sonnet 5",
		turnCount: goal.iterations + 1,
		checks: goalCheckFixtures.slice(0, count).map((check, index) => ({
			iteration: index + 1,
			turnIndex: index + 1,
			at: goal.setAt + check.minutes * 60_000,
			reason: check.reason,
		})),
		tokensSinceStart: goal.iterations === 0 ? 0 : 1_240_000,
	};
});

// The frame pins phone widths and fills the canvas for desktop stories.
const meta = {
	title: "Layout/SessionBar",
	component: SessionBarPhoneFrame,
	tags: ["autodocs"],
	// `a11y.test` is "todo" globally, which only warns. The bar is the entire
	// chrome of a phone session, so an axe regression here has nowhere else to
	// be caught: gate it.
	parameters: { layout: "fullscreen", a11y: { test: "error" } },
	args: { getGoalDetails },
	beforeEach: () => {
		featureFlags.debug = false;
		wsDebugState.panelOpen = false;
		uiState.toasts = [];
		const detailsOpen = goalDetails.open;
		const now = sessionState.now;
		goalDetails.open = false;
		getGoalDetails.mockClear();
		clearDiscoveryState();
		clearSessionState();
		desktopNow = Date.now();
		sessionState.now = desktopNow;
		// Layout/Header seeds this same module-level store, and Storybook shares
		// it across story files. Reset or the badge appears in every story.
		instanceState.instances = [];
		routerState.path = `/s/${mockSession.id}`;
		routerState.search = "";
		projectState.projects = [
			{ slug: "conduit", title: "conduit", folders: ["/src/conduit"] },
		];
		seedSessions([mockSession, mockSessionLongTitle]);
		openSessionForSetup(mockSession.id, "conduit");
		// The bar reads its collapse rule from this store, and Storybook shares
		// module-level state across story files. Pin the expanded state so only
		// the story that wants the collapse gets it.
		sessionViewState.compact = true;
		sessionViewState.composerWidth = 760;
		sessionViewState.composerCheckoutHidden = false;
		sessionViewState.barOpen = true;
		sessionViewState.rightPaneView = "closed";
		sessionSkillsState.sessionId = null;
		sessionSkillsState.loads = [];
		uiState.clientCount = 1;
		destroyAll();
		// The skills chip's read dials the control socket on mount. Keep it
		// connecting, so the sheet stories' connectedSocket() can open the
		// socket the RPC client then keeps for the rest of the file.
		const restoreSocket = connectingSocket();
		// Every dial, retries included, probes the attached project's
		// status. Answer that probe; anything else still reaches the network guard.
		const guardedFetch = globalThis.fetch;
		globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) =>
			String(input instanceof Request ? input.url : input).endsWith(
				"/api/status",
			)
				? Promise.resolve(Response.json({ status: "ready" }))
				: guardedFetch(input, init);
		return () => {
			clearDiscoveryState();
			sessionViewState.composerCheckoutHidden = false;
			globalThis.fetch = guardedFetch;
			restoreSocket();
			goalDetails.open = detailsOpen;
			sessionState.now = now;
			getGoalDetails.mockClear();
		};
	},
} satisfies Meta<typeof SessionBarPhoneFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);

		expect(canvas.getByRole("heading", { level: 1 })).toHaveTextContent(
			"Test Session",
		);
		expect(canvas.queryByRole("button", { name: /^Checkout:/ })).toBeNull();
		expect(canvas.queryByTestId("session-bar-attention")).toBeNull();
		expect(canvas.getByTestId("session-bar-island-overflow")).toBeVisible();
		expect(canvas.queryByTestId("session-bar-overflow")).toBeNull();
		expect(canvas.queryByTestId("session-bar-views")).toBeNull();

		// The back control is the only way off this screen on a phone, so its
		// accessible name and its wiring are both worth pinning. It leaves the
		// session's route, so it runs last, and the session is reopened so the
		// capture still shows the default bar.
		const back = canvas.getByRole("button", { name: /Sessions/ });
		await userEvent.click(back);
		expect(routerState.path).toBe("/");
		routerState.path = `/s/${mockSession.id}`;
		await waitFor(() =>
			expect(canvas.getByRole("heading", { level: 1 })).toHaveTextContent(
				"Test Session",
			),
		);
	},
};

// 30s of slack: each story bumps setAt by 1ms to stay unique, and under the
// pinned visual clock that drift would otherwise floor the age to 40m.
let goalStorySetAt = Date.now() - 41 * 60_000 - 30_000;

type StoryGoal = {
	condition: string;
	iterations: number;
	setAt: number;
	tokensAtStart: number;
};

/** A fresh goal set 41 minutes ago, two checks in. */
function nextStoryGoal(condition: string): StoryGoal {
	goalStorySetAt = Math.max(
		goalStorySetAt + 1,
		Date.now() - 41 * 60_000 - 30_000,
	);
	return { condition, iterations: 2, setAt: goalStorySetAt, tokensAtStart: 0 };
}

function endedGoalFacts(
	goal: StoryGoal,
	ended: "met" | "cleared",
	endedGoal: StoryGoal & { lastReason?: string },
): SessionGoalChangedPayload {
	return {
		sessionId: mockSession.id,
		goal: null,
		ended,
		endedGoal,
		endedAt: goal.setAt + 41 * 60_000,
	};
}

const GOAL_FACTS: Record<
	"checking" | "not_yet" | "paused" | "met" | "cleared",
	(goal: StoryGoal) => SessionGoalChangedPayload
> = {
	checking: (goal) => ({ sessionId: mockSession.id, goal }),
	not_yet: (goal) => ({
		sessionId: mockSession.id,
		goal: { ...goal, lastReason: "35 of 38 scenarios pass" },
	}),
	paused: (goal) => ({
		sessionId: mockSession.id,
		goal,
		pausedReason: "Goal check interrupted",
	}),
	met: (goal) => endedGoalFacts(goal, "met", { ...goal, iterations: 7 }),
	cleared: (goal) =>
		endedGoalFacts(goal, "cleared", { ...goal, iterations: 7 }),
};

function setupGoal(
	state: keyof typeof GOAL_FACTS,
	unread = false,
	condition = "All 38 scenarios pass",
) {
	return seedGoal(GOAL_FACTS[state](nextStoryGoal(condition)), {
		...mockSession,
		status: "idle",
		unread,
	});
}

/** Goals are a Claude feature, so the session needs a Claude model. */
function seedGoalProvider(sessionId: string) {
	applyGetModelsResponse(
		{
			projectSlug: "conduit",
			instanceId: "claude",
			providers: [
				{
					id: "claude",
					name: "Claude",
					configured: true,
					models: [
						{ id: "story-model", name: "Story model", provider: "claude" },
					],
				},
			],
			active: { model: "story-model", provider: "claude" },
			variant: { variant: "", variants: [] },
			contextWindow: { contextWindow: "", options: [] },
			permissionMode: "ask",
		},
		sessionId,
	);
	getOrCreateSessionActivity(sessionId);
}

function seedGoal(facts: SessionGoalChangedPayload, session: Row) {
	const previous = sessionState.sessions.get(session.id)?.goalState;
	seedGoalProvider(session.id);
	seedSessions([{ ...session, goalState: facts }]);
	return () => setSessionGoalForSetup(session.id, previous);
}

async function assertGoalSubtitle(
	canvasElement: HTMLElement,
	text: string,
	token: string,
) {
	const subtitle = within(canvasElement).getByTestId("session-goal-subtitle");
	await expect(subtitle.textContent?.trim()).toBe(text);
	await expect(subtitle.querySelector("svg")).toBeVisible();
	const style = getComputedStyle(subtitle);
	const expected = new Option().style;
	// Tailwind publishes these theme tokens on the component's inherited style.
	expected.color = style.getPropertyValue(token);
	await expect(style.color).toBe(expected.color);
	return subtitle;
}

export const GoalNotYet: Story = {
	beforeEach: () => setupGoal("not_yet"),
	play: async ({ canvasElement }) => {
		await assertGoalSubtitle(
			canvasElement,
			"Pursuing · All 38 scenarios pass",
			"--color-status-goal",
		);
	},
};

export const GoalPaused: Story = {
	beforeEach: () => setupGoal("paused"),
	play: async ({ canvasElement }) => {
		const subtitle = await assertGoalSubtitle(
			canvasElement,
			"Paused · All 38 scenarios pass",
			"--color-status-goal",
		);
		await expect(subtitle).toHaveAttribute(
			"title",
			expect.stringContaining("Goal check interrupted"),
		);
	},
};

export const GoalMet: Story = {
	beforeEach: () => setupGoal("met"),
	play: async ({ canvasElement }) => {
		await assertGoalSubtitle(
			canvasElement,
			"Goal met · All 38 scenarios pass",
			"--color-status-green",
		);
	},
};

export const GoalCleared: Story = {
	beforeEach: () => setupGoal("cleared"),
	play: async ({ canvasElement }) => {
		await expect(
			within(canvasElement).queryByTestId("session-goal-subtitle"),
		).not.toBeInTheDocument();
	},
};

/** A child only its family feed carries reads its goal off that row too. */
export const GoalOnFamilyChild: Story = {
	beforeEach: () => {
		const child = {
			...mockSession,
			id: "goal-family-child",
			parentID: mockSession.id,
		};
		seedGoalProvider(child.id);
		seedSessions([mockSession]);
		applyFamilyChange({
			_tag: "snapshot",
			sequence: 0,
			rows: [
				mockSession,
				{
					...child,
					goalState: {
						...GOAL_FACTS.not_yet(nextStoryGoal("All 38 scenarios pass")),
						sessionId: child.id,
					},
				},
			],
		});
		openSessionForSetup(child.id, "conduit");
	},
	play: async ({ canvasElement }) => {
		await waitFor(() =>
			assertGoalSubtitle(
				canvasElement,
				"Pursuing · All 38 scenarios pass",
				"--color-status-goal",
			),
		);
	},
};

export const GoalNotYetLight: Story = {
	...GoalNotYet,
	globals: { theme: "light" },
};
export const GoalPausedLight: Story = {
	...GoalPaused,
	globals: { theme: "light" },
};
export const GoalMetLight: Story = { ...GoalMet, globals: { theme: "light" } };
export const GoalClearedLight: Story = {
	...GoalCleared,
	globals: { theme: "light" },
};

/** The goal details card's goals: three checks in, five when met, none yet
 * while the first check is starting. */
const GOAL_DETAIL_FACTS: Record<
	"not_yet" | "checking" | "paused" | "met" | "starting",
	(goal: StoryGoal) => SessionGoalChangedPayload
> = {
	not_yet: (goal) => ({
		sessionId: mockSession.id,
		goal: { ...goal, iterations: 3, lastReason: "35/38. jump-to-live fails." },
	}),
	checking: (goal) => ({
		sessionId: mockSession.id,
		goal: { ...goal, iterations: 3 },
	}),
	paused: (goal) => ({
		...GOAL_FACTS.paused(goal),
		goal: { ...goal, iterations: 3 },
	}),
	met: (goal) =>
		endedGoalFacts(goal, "met", {
			...goal,
			iterations: 5,
			lastReason: "38/38 on two runs in a row.",
		}),
	starting: (goal) => ({
		sessionId: mockSession.id,
		goal: { ...goal, iterations: 0 },
	}),
};

function setupGoalDetails(state: keyof typeof GOAL_DETAIL_FACTS) {
	const goal = nextStoryGoal("All 38 scenarios pass");
	const cleanup = seedGoal(
		GOAL_DETAIL_FACTS[state](goal),
		state === "starting"
			? { ...mockSession, status: "busy", activity: WORKING_ACTIVITY }
			: { ...mockSession, status: "idle", unread: false },
	);
	sessionState.now = goal.setAt + 41 * 60_000;
	goalDetails.open = true;
	return cleanup;
}

async function assertGoalDetails(
	canvasElement: HTMLElement,
	phase: string,
	checkCount: number,
) {
	const canvas = within(canvasElement);
	const details = await canvas.findByTestId("goal-details");
	await expect(details).toBeVisible();
	await expect(canvas.getByTestId("session-goal-subtitle")).toHaveAttribute(
		"aria-expanded",
		"true",
	);
	await expect(getGoalDetails).toHaveBeenCalledWith({
		sessionId: mockSession.id,
	});
	const panel = within(details);
	await expect(panel.getByTestId("goal-details-condition")).toHaveTextContent(
		"All 38 scenarios pass",
	);
	await expect(details).toHaveTextContent(phase);
	await expect(
		panel.getByTestId("goal-details-history-toggle"),
	).toHaveAttribute("aria-expanded", "false");
	await expect(panel.queryByTestId("goal-details-history")).toBeNull();
	await userEvent.click(panel.getByTestId("goal-details-history-toggle"));
	const history = within(panel.getByTestId("goal-details-history"));
	await waitFor(() =>
		expect(history.queryAllByTestId("goal-details-check")).toHaveLength(
			checkCount,
		),
	);
	const checks = history.queryAllByTestId("goal-details-check");
	const { skip, shown } = GOAL_HISTORY[phase === "Goal met" ? "met" : "open"];
	await assertGoalChecks(
		checks.slice(skip),
		goalCheckFixtures.slice(0, Math.min(checkCount, shown)).reverse(),
	);
	return { panel, checks };
}

/** A met goal's newest row is its verdict, and it shows one more check. */
const GOAL_HISTORY = {
	met: { skip: 1, shown: 4 },
	open: { skip: 0, shown: 3 },
};

type GoalCheckFixture = (typeof goalCheckFixtures)[number];

async function assertGoalChecks(
	checks: readonly HTMLElement[],
	fixtures: readonly GoalCheckFixture[],
) {
	for (const [index, fixture] of fixtures.entries()) {
		await assertGoalCheck(checks[index], fixture);
	}
}

/** Check times count from the goal setupGoalDetails seeded. */
async function assertGoalCheck(
	check: HTMLElement | undefined,
	fixture: GoalCheckFixture,
) {
	await expect(check).toHaveTextContent(fixture.reason);
	await expect(check?.querySelector("time")).toHaveTextContent(
		fixtureClock(goalStorySetAt + fixture.minutes * 60_000),
	);
}

// Timestamps, counts and the card's section labels sit in the quiet tier (text-dimmer),
// below AA by design and held to 3:1 by theme-contrast.test.ts. color-contrast skips
// only those; it and every other rule stay on for the rest of the popover.
/**
 * Vitest runs stories at 1200x900 unless a story names a viewport. Header sheets are
 * placed against the viewport, so the phone sheet stories need the phone viewport the
 * visual runner uses.
 */
const phoneViewport = {
	parameters: {
		viewport: {
			options: {
				phone: {
					name: "Phone",
					styles: { width: "393px", height: "852px" },
					type: "mobile",
				},
			},
		},
	},
	globals: { viewport: { value: "phone", isRotated: false } },
} as const;

const quietTierA11y = {
	a11y: {
		test: "error",
		config: {
			rules: [
				{
					id: "color-contrast",
					selector:
						'*:not([data-testid="goal-details-meta"], [data-testid="goal-details-tokens"], [data-testid="goal-details-summary-label"], [data-testid="goal-details-foot"], [data-testid="goal-details-summary-body"].text-text-dimmer, [data-compact="false"] [data-goal-checks-heading], [data-testid="goal-details-check"] time, [data-testid="goal-details-check"] small, [aria-label="Snooze until"] .hold-menu-detail, [data-testid="session-bar-state-menu"] [data-menu-item-detail])',
				},
			],
		},
	},
};

export const GoalDetailsOpen: Story = {
	args: { island: true, height: 852 },
	tags: ["viewport-capture"],
	parameters: {
		...quietTierA11y,
		docs: { story: { inline: false } },
	},
	beforeEach: () => setupGoalDetails("not_yet"),
	play: async ({ canvasElement }) => {
		const { panel } = await assertGoalDetails(canvasElement, "Pursuing", 3);
		const setAt = mockSessionGoal()?.goal?.setAt;
		expect(setAt).toBeDefined();
		if (setAt != null)
			await expect(panel.getByTestId("goal-details-meta")).toHaveTextContent(
				`Set ${fixtureClock(setAt)} · Sonnet 5 judges · 1.24M tokens`,
			);
		// CONTRACT.md 8.6: Claude has no goal pause.
		await expect(panel.queryByTestId("goal-details-pause")).toBeNull();
		await expect(panel.getByTestId("goal-details-edit")).toBeVisible();
		await expect(panel.getByTestId("goal-details-clear")).toBeVisible();
	},
};

export const GoalDetailsPaused: Story = {
	...GoalDetailsOpen,
	tags: ["viewport-capture"],
	beforeEach: () => setupGoalDetails("paused"),
	play: async ({ canvasElement }) => {
		const { panel } = await assertGoalDetails(canvasElement, "Paused", 3);
		await expect(panel.queryByTestId("goal-details-resume")).toBeNull();
		await expect(panel.queryByTestId("goal-details-pause")).toBeNull();
		await expect(panel.getByTestId("goal-details-edit")).toBeVisible();
		await expect(panel.getByTestId("goal-details-clear")).toBeVisible();
	},
};

export const GoalDetailsMet: Story = {
	...GoalDetailsOpen,
	tags: ["viewport-capture"],
	beforeEach: () => setupGoalDetails("met"),
	play: async ({ canvasElement }) => {
		const { panel, checks } = await assertGoalDetails(
			canvasElement,
			"Goal met",
			5,
		);
		await expect(checks[1]).toHaveTextContent(
			"38/38 once. Needs a second run.",
		);
		await expect(checks[0]).toHaveTextContent("38/38 on two runs in a row.");
		await expect(
			panel.getByTestId("goal-details-summary-body"),
		).toHaveTextContent("38/38 on two runs in a row.");
		const endedAt = mockSessionGoal()?.endedAt;
		expect(endedAt).toBeDefined();
		if (endedAt != null)
			await expect(
				panel.getByTestId("goal-details-summary-label"),
			).toHaveTextContent(fixtureClock(endedAt));
		if (endedAt != null)
			await expect(checks[0]?.querySelector("time")).toHaveTextContent(
				fixtureClock(endedAt),
			);
		const icon = checks[0]?.querySelector("svg");
		await expect(icon).toBeVisible();
		if (!icon) return;
		const expected = new Option().style;
		expected.color = getComputedStyle(icon).getPropertyValue("--color-success");
		await expect(getComputedStyle(icon).color).toBe(expected.color);
		await expect(panel.getByTestId("goal-details-new")).toBeVisible();
		await expect(panel.getByTestId("goal-details-dismiss")).toBeVisible();
		await expect(panel.queryByTestId("goal-details-pause")).toBeNull();
		await expect(panel.queryByTestId("goal-details-edit")).toBeNull();
		await expect(panel.queryByTestId("goal-details-clear")).toBeNull();
	},
};

export const GoalDetailsEmpty: Story = {
	...GoalDetailsOpen,
	tags: ["viewport-capture"],
	beforeEach: () => setupGoalDetails("starting"),
	play: async ({ canvasElement }) => {
		const { panel } = await assertGoalDetails(canvasElement, "Pursuing", 0);
		await expect(panel.getByTestId("goal-details-history")).toHaveTextContent(
			"No checks yet. The first runs when the agent finishes a turn.",
		);
		await expect(panel.getByTestId("goal-details-foot")).toHaveTextContent(
			"0 checks",
		);
	},
};

export const GoalDetailsOpenLight: Story = {
	...GoalDetailsOpen,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const GoalSheetScrollable: Story = {
	...GoalDetailsOpen,
	args: {
		...GoalDetailsOpen.args,
		getGoalDetails: async (input: Parameters<typeof getGoalDetails>[0]) => {
			const details = await getGoalDetails(input);
			return {
				...details,
				checks: details.checks.map((check) => ({
					...check,
					reason: Array.from({ length: 20 }, () => check.reason).join(" "),
				})),
			};
		},
	},
};
export const GoalDetailsPausedLight: Story = {
	...GoalDetailsPaused,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};
export const GoalDetailsMetLight: Story = {
	...GoalDetailsMet,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};
export const GoalDetailsEmptyLight: Story = {
	...GoalDetailsEmpty,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const ViewsSheetOpen: Story = {
	tags: ["viewport-capture"],
	beforeEach: answerAutoSettle,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await waitFor(() =>
			expect(
				getComputedStyle(canvas.getByTestId("session-bar-island-overflow"))
					.pointerEvents,
			).toBe("auto"),
		);
		await userEvent.click(canvas.getByTestId("session-bar-island-overflow"));
		const sheet = await sessionSheet("session-bar-island-menu");
		await expect(sheet).toBeVisible();
		// Accessible names, in order: the shortcut hints are aria-hidden.
		const items = ["Chat", "Terminal", "Diff", "Files"].map((name) =>
			within(sheet).getByRole("menuitemradio", { name }),
		);
		expect(within(sheet).getAllByRole("menuitemradio")).toEqual(items);
		await expect(items[0]).toHaveAttribute("aria-checked", "true");
		expect(
			new Set(items.map((item) => item.getBoundingClientRect().top)).size,
		).toBe(1);
		await expect(
			within(sheet).getByTestId("session-sheet-header"),
		).toBeVisible();
		const glyph = within(sheet)
			.getByTestId("session-sheet-header")
			.querySelector(".session-status-glyph");
		await expect(glyph).toBeVisible();
		await expect(glyph?.getBoundingClientRect().width).toBe(18);
		await expect(glyph?.getBoundingClientRect().height).toBe(18);
		await expect(sheet.querySelector(".shortcut-hint")).toBeNull();
	},
};

export const ViewsSheetOpenLight: Story = {
	...ViewsSheetOpen,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const CloseSheetReturnsFocus: Story = {
	play: async ({ canvasElement }) => {
		const trigger = within(canvasElement).getByTestId(
			"session-bar-island-overflow",
		);
		const body = within(canvasElement.ownerDocument.body);
		await waitFor(() =>
			expect(getComputedStyle(trigger).pointerEvents).toBe("auto"),
		);
		await userEvent.click(trigger);
		await userEvent.click(await body.findByTestId("session-sheet-close"));
		await waitFor(() =>
			expect(
				body.queryByTestId("session-bar-island-menu"),
			).not.toBeInTheDocument(),
		);
		await waitFor(() => expect(trigger).toHaveFocus());
	},
};

function emitOutputFromTwoTerminals() {
	handlePtyOutput({ _tag: "output", ptyId: "pty-1", data: "one" });
	handlePtyOutput({ _tag: "output", ptyId: "pty-1", data: "two" });
	handlePtyOutput({ _tag: "output", ptyId: "pty-2", data: "three" });
}

export const WithViewBadge: Story = {
	beforeEach: emitOutputFromTwoTerminals,
	play: async ({ canvasElement }) => {
		const button = within(canvasElement).getByTestId(
			"session-bar-island-overflow",
		);
		await expect(button).toHaveTextContent("2");
	},
};

export const OpeningTerminalClearsBadge: Story = {
	tags: ["viewport-capture"],
	beforeEach: [answerAutoSettle, emitOutputFromTwoTerminals],
	play: async ({ canvasElement }) => {
		const button = within(canvasElement).getByTestId(
			"session-bar-island-overflow",
		);
		await expect(button).toHaveTextContent("2");
		openPanel();
		await tick();
		await expect(button).not.toHaveTextContent("2");
		await userEvent.click(button);
		const sheet = await sessionSheet("session-bar-island-menu");
		await expect(
			within(sheet).getByTestId("overflow-view-terminal"),
		).toHaveAttribute("aria-checked", "true");
		expect(terminalState.unreadPtyIds.size).toBe(0);
	},
};

function showState(overrides: Partial<typeof mockSession>) {
	const session = { ...mockSession, ...overrides };
	seedSessions([session]);
	openSessionForSetup(session.id, "conduit");
}

export const Settled: Story = {
	beforeEach: () => showState({ settledAt: Date.now() - 3_600_000 }),
	play: ({ canvasElement }) => {
		expectTouchTarget(
			within(canvasElement).getByTestId("session-bar-state-chip"),
		);
	},
};

export const AutoSettled: Story = {
	beforeEach: () =>
		showState({
			settledAt: Date.now() - 3_600_000,
			settledAutomatically: true,
		}),
};

export const Snoozed: Story = {
	beforeEach: () =>
		showState({ snoozedAt: Date.now(), snoozedUntil: Date.now() + 3_600_000 }),
	play: ({ canvasElement }) => {
		expectTouchTarget(
			within(canvasElement).getByTestId("session-bar-state-chip"),
		);
	},
};

export const Woke: Story = {
	beforeEach: () => showState({ wokenAt: Date.now(), wokeBecause: "error" }),
};

export const AutoSettledCollapsed: Story = {
	args: { island: true },
	beforeEach: () => {
		showState({
			settledAt: Date.now() - 3_600_000,
			settledAutomatically: true,
		});
		sessionViewState.compact = true;
		sessionViewState.barOpen = false;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const bar = canvas.getByTestId("session-bar");
		await expect(bar).toHaveAttribute("data-collapsed", "true");
		expect(canvas.queryByTestId("session-bar-state-chip")).toBeNull();
		await userEvent.click(canvas.getByTestId("session-bar-expand"));
		await expect(canvas.getByTestId("session-bar-state-chip")).toHaveAttribute(
			"data-state",
			"auto-settled",
		);
		sessionViewState.barOpen = false;
		await waitFor(() => expect(bar).toHaveAttribute("data-collapsed", "true"));
	},
};

export const NeedsAttention: Story = {
	beforeEach: () => {
		// Attention elsewhere, deliberately not in the open session: the badge
		// counts what the back control would take you to, not what you can see.
		seedSessions([
			mockSession,
			mockSessionLongTitle,
			{ ...mockSession, id: "sess_other_a", pendingQuestionCount: 1 },
			{ ...mockSession, id: "sess_other_b", pendingPermissionCount: 1 },
		]);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		expect(canvas.getByTestId("session-bar-attention")).toHaveTextContent("2");
	},
};

export const LongTitle: Story = {
	beforeEach: () => {
		openSessionForSetup(mockSessionLongTitle.id, "conduit");
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const label = within(canvas.getByTestId("session-bar-title")).getByText(
			/Investigate memory leak/,
		);
		// Asserting the ellipsis actually happens, not just that `truncate` is in
		// the class list: a flex parent without `min-w-0` renders the same classes
		// and still overflows.
		expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
	},
};

/**
 * 320px is the narrowest viewport the bar has to survive. Both of the design's
 * shrink rules are contested here: the title stays above its 110px floor while
 * still ellipsing, and the identity gives way rather than squeezing the back
 * control, which is the only way off the screen.
 */
export const NarrowestPhone: Story = {
	args: { width: 320 },
	beforeEach: () => {
		openSessionForSetup(mockSessionLongTitle.id, "conduit");
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);

		const back = canvas.getByRole("button", { name: /Sessions/ });
		const label = within(canvas.getByTestId("session-bar-title")).getByText(
			/Investigate memory leak/,
		);

		expect(label.clientWidth).toBeGreaterThanOrEqual(110);
		expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
		// The title gives way first: the back circle keeps its size at the narrowest width.
		expect(back.getBoundingClientRect().width).toBe(34);
	},
};

const mockInstances: OpenCodeInstance[] = [
	{
		id: "inst-personal",
		colorSlot: 0,
		driver: "opencode",
		isDefault: true,
		name: "Personal",
		port: 4096,
		managed: true,
		status: "healthy",
		restartCount: 0,
		createdAt: 0,
	},
	{
		id: "inst-work",
		colorSlot: 1,
		driver: "opencode",
		isDefault: false,
		name: "Work",
		port: 4097,
		managed: true,
		status: "unhealthy",
		restartCount: 1,
		createdAt: 0,
	},
];

/**
 * The collapsed bar keeps the same overflow sheet as the expanded bar.
 */
export const OverflowMenuOpen: Story = {
	args: { island: true },
	// The menu portals to <body>, so the capture has to frame the page.
	tags: ["viewport-capture"],
	beforeEach: [
		answerAutoSettle,
		() => {
			sessionViewState.compact = true;
			sessionViewState.barOpen = false;
		},
	],
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(canvas.getByTestId("session-bar-island-overflow"));

		const menu = await sessionSheet("session-bar-island-menu");
		for (const name of ["Chat", "Terminal", "Diff", "Files"]) {
			await expect(
				within(menu).getByRole("menuitemradio", { name }),
			).toBeVisible();
		}
		await expect(within(menu).getByTestId("session-ctx-snooze")).toBeVisible();
		await expect(within(menu).getByTestId("session-ctx-delete")).toBeVisible();
		for (const name of ["Share", "Settings"])
			await expect(within(menu).getByRole("button", { name })).toBeVisible();
		await expect(menu).toHaveAttribute("data-sheet-edge", "top");
		await expect(
			within(menu).getByRole("menuitemradio", { name: "Chat" }),
		).toHaveAttribute("aria-checked", "true");
		// Debug is behind its feature flag.
		expect(within(menu).queryByTestId("overflow-debug")).toBeNull();
	},
};

export const OverflowMenuDebug: Story = {
	...OverflowMenuOpen,
	// The indexer reads tags statically, so a spread does not carry them.
	tags: ["viewport-capture"],
	beforeEach: [
		answerAutoSettle,
		() => {
			sessionViewState.compact = true;
			sessionViewState.barOpen = false;
			featureFlags.debug = true;
		},
	],
	play: async ({ canvasElement }) => {
		await userEvent.click(
			within(canvasElement).getByTestId("session-bar-island-overflow"),
		);
		const menu = await sessionSheet("session-bar-island-menu");
		const debug = within(menu).getByRole("switch", { name: "Debug panel" });
		await expect(debug.tagName).toBe("BUTTON");
		await expect(debug).toHaveAttribute("aria-checked", "false");
		await expect(debug).toHaveTextContent(/^Debug$/);
		await expect(debug.getBoundingClientRect().height).toBeGreaterThanOrEqual(
			44,
		);
		await expect(
			debug.querySelectorAll("button, input, [role='switch']"),
		).toHaveLength(0);
		const label = within(debug).getByText("Debug", { exact: true });
		const icon = debug.querySelector("svg");
		const visualSwitch = debug.querySelector("[data-switch]");
		if (!icon || !visualSwitch)
			throw new Error("Debug icon or switch is missing");
		await expect(visualSwitch).toHaveAttribute("aria-hidden", "true");
		await expect(visualSwitch.getBoundingClientRect().width).toBe(30);
		await expect(visualSwitch.getBoundingClientRect().height).toBe(18);
		let checked = false;
		for (const point of [label, icon, visualSwitch]) {
			const box = point.getBoundingClientRect();
			const coords = {
				clientX: box.x + box.width / 2,
				clientY: box.y + box.height / 2,
			};
			const target = document.elementFromPoint(coords.clientX, coords.clientY);
			if (!target || !debug.contains(target))
				throw new Error("Debug tap point is obscured");
			await userEvent.pointer([
				{ keys: "[TouchA>]", target, coords },
				{ keys: "[/TouchA]", target, coords },
			]);
			checked = !checked;
			await expect(debug).toHaveAttribute("aria-checked", String(checked));
			await waitFor(() =>
				expect(!!document.querySelector(".debug-panel")).toBe(checked),
			);
			if (checked)
				await expect(document.querySelector(".debug-panel")).toBeVisible();
			await expect(menu).toBeVisible();
		}
		// A keyboard activation uses the same single control and keeps the sheet open.
		debug.focus();
		await userEvent.keyboard(" ");
		await expect(debug).toHaveAttribute("aria-checked", "false");
		await waitFor(() =>
			expect(document.querySelector(".debug-panel")).toBeNull(),
		);
		await expect(menu).toBeVisible();
	},
};
export const OverflowMenuDebugLight: Story = {
	...OverflowMenuDebug,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

/**
 * The bar at the bottom of the transcript: one 46px row carrying back, the
 * name, the way to get the bar back, and the overflow. Mode glyphs are exactly
 * what you should not have to decode at the moment the bar is smallest, so the
 * view switcher is not duplicated here.
 */
export const Collapsed: Story = {
	args: { island: true },
	beforeEach: () => {
		sessionViewState.compact = true;
		sessionViewState.barOpen = false;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const bar = canvas.getByTestId("session-bar");

		// The collapsed row's height and its touch targets are literal geometry
		// from the design, so they are measured rather than inferred from class
		// names: `min-h-[44px]` and a 46px row are both claims about pixels.
		expect(bar.getBoundingClientRect().height).toBe(46);
		for (const id of ["session-bar-expand", "session-bar-island-overflow"]) {
			const box = canvas.getByTestId(id).getBoundingClientRect();
			expect(box.height).toBeGreaterThanOrEqual(44);
			expect(box.width).toBeGreaterThanOrEqual(44);
		}

		// The title moved up into the row rather than being replaced: same
		// heading element, so there is still exactly one h1 across the collapse.
		const heading = canvas.getByRole("heading", { level: 1 });
		expect(heading).toHaveTextContent("Test Session");
		expect(heading.getBoundingClientRect().top).toBeLessThan(
			bar.getBoundingClientRect().bottom,
		);

		expect(canvas.queryByRole("button", { name: /^Checkout:/ })).toBeNull();

		// The word goes but the accessible name does not — this is the only way
		// off the screen.
		const back = canvas.getByRole("button", { name: /Sessions/ });
		expect(back.getBoundingClientRect().width).toBe(34);
		expectTouchTarget(back);
	},
};

function setupSideThread() {
	seedSessions([
		{
			...mockSession,
			title: "Batch A polish",
			status: "busy",
			attention: "working",
		},
		{
			...mockSession,
			id: "phone-side-thread",
			title: "Why 12px root?",
			parentID: mockSession.id,
			sideThread: true,
			status: "idle",
		},
	]);
	openSessionForSetup("phone-side-thread", "conduit");
}

export const SideThread: Story = {
	args: { width: 390, island: true },
	tags: ["viewport-capture"],
	beforeEach: setupSideThread,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const crumb = canvas.getByTestId("side-thread-parent-crumb");
		await expect(crumb).toHaveTextContent("Batch A polish");
		await expect(crumb).toHaveAccessibleName(
			"Back to Batch A polish, parent working",
		);
		await expect(canvas.getByTestId("parent-session-status")).toHaveTextContent(
			"Working",
		);
		const parentGlyph = canvas
			.getByTestId("parent-session-status")
			.querySelector('[data-flow-glyph="running"]');
		await expect(parentGlyph).toBeVisible();
		await expect(parentGlyph?.getBoundingClientRect().width).toBe(12);
		const title = canvas.getByRole("heading", { level: 1 });
		await expect(title).toHaveTextContent("Why 12px root?");
		expect(title.getBoundingClientRect().width).toBeGreaterThan(
			crumb.getBoundingClientRect().width,
		);
		const bar = canvas.getByTestId("session-bar");
		expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
		expect(bar.getBoundingClientRect().right).toBeLessThanOrEqual(390);
	},
};

export const SideThreadCollapsed: Story = {
	...SideThread,
	tags: ["viewport-capture"],
	beforeEach: () => {
		setupSideThread();
		sessionViewState.barOpen = false;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("session-bar")).toHaveAttribute(
			"data-collapsed",
			"true",
		);
		expect(canvas.queryByTestId("side-thread-parent-crumb")).toBeNull();
		const title = canvas.getByRole("heading", { level: 1 });
		await expect(title).toHaveTextContent("Why 12px root?");
		await userEvent.click(canvas.getByTestId("session-bar-expand"));
		await expect(canvas.getByTestId("side-thread-parent-crumb")).toBeVisible();
		expect(canvas.getByRole("heading", { level: 1 })).toBe(title);
		sessionViewState.barOpen = false;
	},
};

function setupPhoneHeader() {
	seedSkills();
	instanceState.instances = mockInstances.slice(0, 1).map((instance) => ({
		...instance,
		id: "claude",
		driver: "claude",
		capabilities: {
			supportsMultiFolder: false,
			supportsWorktree: false,
			supportsTaskStop: true,
		},
	}));
	const cleanup = setupGoal("checking", true);
	seedSessions([
		{
			...mockSession,
			goalState: mockSessionGoal(),
			title: "Typed session list",
			accountId: "claude",
			unread: true,
			backgroundTasks: [
				{
					id: "phone-task-1",
					type: "local_bash",
					description: "pnpm test:e2e",
					firstSeenAt: Date.now(),
				},
				{
					id: "phone-task-2",
					type: "local_bash",
					description: "pnpm check",
					firstSeenAt: Date.now(),
				},
			],
		},
		{ ...mockSession, id: "phone-needs-reply", pendingQuestionCount: 1 },
		{
			...mockSession,
			id: "phone-side-1",
			parentID: mockSession.id,
			sideThread: true,
		},
		{
			...mockSession,
			id: "phone-side-2",
			parentID: mockSession.id,
			sideThread: true,
		},
		{ ...mockSession, id: "phone-needs-approval", pendingPermissionCount: 1 },
	]);
	return cleanup;
}

// Verify actual ownership, including edges, rather than nominal CSS dimensions.
function expectTouchTarget(control: HTMLElement, minimum = 44) {
	const target = inspectTouchTarget(control, minimum);
	expect(target.width, control.dataset["testid"]).toBeGreaterThanOrEqual(
		minimum,
	);
	expect(target.height, control.dataset["testid"]).toBeGreaterThanOrEqual(
		minimum,
	);
	expect(target.missing, JSON.stringify(target.failures)).toBe(0);
}

export const PhoneTop: Story = {
	beforeEach: setupPhoneHeader,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const bar = canvas.getByTestId("session-bar");
		const back = canvas.getByTestId("session-bar-back").getBoundingClientRect();
		const title = canvas.getByTestId("session-bar-title");
		const goal = canvas.getByTestId("session-goal-subtitle");
		const tasks = canvas.getByTestId("background-tasks-row");
		const pill = canvas.getByTestId("session-controls-pill");
		expect(pill.getBoundingClientRect().left).toBeGreaterThanOrEqual(
			back.right,
		);
		expect(pill.getBoundingClientRect().right).toBeLessThanOrEqual(
			canvas.getByTestId("session-bar-island-overflow").getBoundingClientRect()
				.left,
		);
		await expect(bar).toHaveAttribute("data-collapsed", "false");
		expect(getComputedStyle(title).fontSize).toBe("17px");
		expect(title.getBoundingClientRect().top).toBeGreaterThanOrEqual(
			back.bottom,
		);
		expect(goal.getBoundingClientRect().top).toBeGreaterThanOrEqual(
			title.getBoundingClientRect().bottom,
		);
		expect(tasks.getBoundingClientRect().top).toBeGreaterThanOrEqual(
			goal.getBoundingClientRect().bottom,
		);
		await expect(
			canvas.getByTestId("background-tasks-toggle"),
		).toHaveAccessibleName(/^2 background tasks: /);
		expect(goal.getBoundingClientRect().width).toBe(
			bar.getBoundingClientRect().width - 20,
		);
		for (const id of [
			"session-bar-back",
			"session-skills-chip",
			"side-threads-control",
			"session-bar-settle",
			"session-bar-unread-chip",
			"session-bar-island-overflow",
			"session-goal-subtitle",
			"background-tasks-toggle",
		]) {
			expectTouchTarget(
				canvas.getByTestId(id),
				[
					"session-skills-chip",
					"side-threads-control",
					"session-bar-settle",
					"session-bar-unread-chip",
					"session-goal-subtitle",
				].includes(id)
					? 24
					: 44,
			);
		}
	},
};

export const PhoneTopLight: Story = {
	...PhoneTop,
	globals: { theme: "light" },
};

export const PhoneTopNarrowest: Story = { ...PhoneTop, args: { width: 320 } };
export const PhoneTopNarrowestLight: Story = {
	...PhoneTopNarrowest,
	globals: { theme: "light" },
};

export const PhoneIslandBadge: Story = {
	args: { island: true },
	beforeEach: () => {
		const cleanup = setupPhoneHeader();
		sessionViewState.barOpen = false;
		return cleanup;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const bar = canvas.getByTestId("session-bar");
		await expect(bar).toHaveAttribute("data-collapsed", "true");
		expect(bar.getBoundingClientRect().height).toBeGreaterThan(46);
		expect(bar.getBoundingClientRect().width).toBe(369);
		expect(getComputedStyle(bar).borderRadius).toBe("23px");
		const badge = canvas.getByTestId("session-bar-attention");
		await expect(badge).toHaveTextContent("2");
		const back = canvas.getByTestId("session-bar-back").getBoundingClientRect();
		expect(back.width).toBe(34);
		expect(back.height).toBe(34);
		expect(badge.getBoundingClientRect().right).toBeGreaterThan(back.right);
		expect(badge.getBoundingClientRect().top).toBeLessThan(back.top);
		await expect(canvas.getByTestId("session-island-goal")).toBeVisible();
		await expect(canvas.getByTestId("session-island-tasks")).toHaveTextContent(
			"2",
		);
		await expect(canvas.queryByTestId("session-goal-subtitle")).toBeNull();
		await expect(canvas.queryByTestId("background-tasks-row")).toBeNull();
		const heading = canvas.getByRole("heading", { level: 1 });
		expect(getComputedStyle(heading).fontSize).toBe("15px");
		await userEvent.click(canvas.getByTestId("session-bar-expand"));
		expect(canvas.getByRole("heading", { level: 1 })).toBe(heading);
		await expect(canvas.getByTestId("session-goal-subtitle")).toBeVisible();
		await expect(bar).toHaveFocus();
		sessionViewState.barOpen = false;
	},
};

export const PhoneIslandBadgeLight: Story = {
	...PhoneIslandBadge,
	globals: { theme: "light" },
};

export const PhoneGoalSheet: Story = {
	args: { island: true, height: 852 },
	parameters: { ...quietTierA11y, ...phoneViewport.parameters },
	globals: phoneViewport.globals,
	tags: ["viewport-capture"],
	beforeEach: () => setupGoal("checking"),
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const goal = canvas.getByTestId("session-goal-subtitle");
		await waitFor(() =>
			expect(getComputedStyle(goal).pointerEvents).toBe("auto"),
		);
		await userEvent.click(goal);
		const sheet = await canvas.findByTestId("goal-details");
		await waitFor(() => expect(sheet).toHaveTextContent("Sonnet 5 judges"));
		await expect(sheet).toHaveAttribute("role", "dialog");
		await expect(sheet).toHaveAttribute("aria-modal", "true");
		await expect(sheet).toHaveFocus();
		await userEvent.tab();
		await expect(
			canvas.getByTestId("goal-details-history-toggle"),
		).toHaveFocus();
		await userEvent.tab();
		await expect(canvas.getByTestId("goal-details-edit")).toHaveFocus();
		await userEvent.tab();
		await expect(canvas.getByTestId("goal-details-clear")).toHaveFocus();
		await userEvent.tab();
		await expect(
			canvas.getByTestId("goal-details-history-toggle"),
		).toHaveFocus();
		const theme = document.documentElement.classList.contains("light-theme")
			? "light"
			: "dark";
		document.querySelector('meta[name="theme-color"]')?.remove();
		const release = dimThemeColor();
		try {
			for (const mode of ["dark", "light"] as const) {
				setThemeMode(mode);
				expect(
					document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
						?.content,
				).toBe(mode === "dark" ? "#0b0c0e" : "#b0b1b3");
			}
		} finally {
			release();
			release();
			setThemeMode(theme);
		}
		expect(
			document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
				?.content,
		).toBe(theme === "dark" ? "#0b0c0e" : "#b0b1b3");
		// A drop-down: it hangs from the bar with its rounded corners at the bottom.
		await settleSheets();
		const box = sheet.getBoundingClientRect();
		expect(box.x).toBe(0);
		expect(box.width).toBe(393);
		expect(box.top).toBeCloseTo(
			canvas.getByTestId("session-bar").getBoundingClientRect().bottom,
			0,
		);
		expect(
			getComputedStyle(sheet.querySelector("[data-sheet-chrome]") ?? sheet)
				.borderBottomLeftRadius,
		).toBe("22px");
		for (const id of ["goal-details-edit", "goal-details-clear"]) {
			expectTouchTarget(canvas.getByTestId(id));
		}
		await userEvent.keyboard("{Escape}");
		await waitFor(() => {
			expect(canvas.queryByTestId("goal-details")).toBeNull();
			expect(goal).toHaveFocus();
			expect(getComputedStyle(goal).pointerEvents).toBe("auto");
			const restoredColour = new Option().style;
			restoredColour.color =
				document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
					?.content ?? "";
			expect(restoredColour.color).toBe(
				theme === "dark" ? "rgb(17, 17, 19)" : "rgb(255, 255, 255)",
			);
		});
		await userEvent.click(goal);
		await userEvent.click(canvas.getByTestId("goal-details-scrim"));
		await waitFor(() => {
			expect(canvas.queryByTestId("goal-details")).toBeNull();
			expect(goal).toHaveFocus();
			expect(getComputedStyle(goal).pointerEvents).toBe("auto");
		});
		await userEvent.click(goal);
	},
};

export const PhoneGoalSheetLight: Story = {
	...PhoneGoalSheet,
	globals: { ...phoneViewport.globals, theme: "light" },
};

export const PhoneLongTitleLight: Story = {
	...LongTitle,
	globals: { theme: "light" },
};

export const PhoneIslandLongTitle: Story = {
	...LongTitle,
	args: { island: true },
	beforeEach: () => {
		openSessionForSetup(mockSessionLongTitle.id, "conduit");
		sessionViewState.barOpen = false;
	},
};
export const PhoneIslandLongTitleLight: Story = {
	...PhoneIslandLongTitle,
	globals: { theme: "light" },
};

/**
 * Pressing the chevron expands the bar. It also unmounts the chevron, so this
 * pins where focus lands: on the named region, which announces as a state
 * change rather than as the control the user just pressed disappearing.
 */
export const ExpandedByChevron: Story = {
	args: { island: true },
	beforeEach: () => {
		sessionViewState.compact = true;
		sessionViewState.barOpen = false;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(canvas.getByTestId("session-bar-expand"));

		expect(canvas.queryByTestId("session-bar-expand")).toBeNull();
		expect(canvasElement.querySelector("#session-bar-meta")).toBeVisible();
		expect(canvas.queryByRole("button", { name: /^Checkout:/ })).toBeNull();
		expect(canvas.getByTestId("session-bar")).toHaveFocus();
		expect(sessionViewState.barOpen).toBe(true);
	},
};

export const DesktopNoCheckout: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		uiState.clientCount = 2;
		projectState.projects = [
			{
				slug: "conduit",
				title: "conduit",
				folders: ["/src/conduit"],
				git: { branch: "feature/17xt", worktree: "linked-15", dirty: true },
			},
		];
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const bar = canvas.getByTestId("session-bar");
		await expect(bar).toHaveAttribute("data-compact", "false");
		expect(bar.getBoundingClientRect().height).toBe(52);
		expect(
			canvas.getByTestId("session-bar-overflow").getBoundingClientRect().height,
		).toBe(30);
		expectTouchTarget(canvas.getByTestId("session-bar-overflow"));
		expect(canvas.queryByRole("button", { name: /^Checkout:/ })).toBeNull();
		expect(canvas.queryByTitle("Uncommitted changes")).toBeNull();
		await expect(canvas.getByTestId("session-bar-settle")).toBeVisible();
		await expect(canvas.getByTestId("session-bar-overflow")).toBeVisible();
		const count = canvasElement.querySelector("#client-count-badge");
		expect(count?.textContent).toBe("2");
		expect(count?.tagName).toBe("SPAN");
	},
};

// The chip fetches on mount; seeding the answer for the open session first means
// the failed story-time fetch keeps it, as a failed refetch does in the app.
function seedSkills(): void {
	// The chip measures age against sessionState.now, which other stories pin.
	const at = sessionState.now - 5 * 60_000;
	sessionSkillsState.sessionId = mockSession.id;
	sessionSkillsState.loads = [
		{
			name: "release-notes",
			invokedBy: "user",
			turnOrdinal: 1,
			at,
			anchor: { messageId: "m1" },
			running: false,
		},
		{
			name: "changelog-style",
			invokedBy: "agent",
			turnOrdinal: 1,
			at,
			anchor: { messageId: "m2", partId: "p1" },
			running: false,
		},
		{
			name: "changelog-style",
			invokedBy: "agent",
			turnOrdinal: 2,
			at,
			anchor: { messageId: "m3", partId: "p2" },
			running: false,
		},
	];
}

export const WithSkills: Story = {
	tags: ["viewport-capture"],
	beforeEach: seedSkills,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const chip = canvas.getByRole("button", { name: "2 skills used" });
		await expect(chip).toHaveTextContent("2");
		await userEvent.click(chip);
		const rows = await within(document.body).findAllByTestId(
			"session-skills-row",
		);
		expect(rows.map((row) => row.dataset["skill"])).toEqual([
			"release-notes",
			"changelog-style",
		]);
		await expect(rows[1]).toHaveTextContent(/agent · turns 1, 2 · 5m ago.*×2/);
	},
};

export const DesktopWithSkills: Story = {
	tags: ["viewport-capture"],
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		seedSkills();
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		expect(
			canvas.getByTestId("session-skills-chip").querySelector("svg"),
		).toHaveClass("lucide-sparkles");
		await userEvent.click(
			canvas.getByRole("button", { name: "2 skills used" }),
		);
		await expect(
			within(document.body).getByRole("menu", { name: "Skills used" }),
		).toBeVisible();
	},
};

function seedHeaderGit(): void {
	projectState.projects = [
		{
			slug: "conduit",
			title: "conduit",
			folders: ["/src/conduit"],
			git: { branch: "main", dirty: true },
		},
	];
}

export const PhoneNoCheckout: Story = {
	beforeEach: seedHeaderGit,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const back = canvas.getByTestId("session-bar-back").getBoundingClientRect();
		const more = canvas
			.getByTestId("session-bar-island-overflow")
			.getBoundingClientRect();
		expect(canvas.queryByRole("button", { name: /^Checkout:/ })).toBeNull();
		expect(back.right).toBeLessThanOrEqual(more.left);
		expect(canvas.queryByTestId("session-skills-chip")).toBeNull();
		expect(canvas.queryByTestId("session-bar-views-button")).toBeNull();
	},
};

export const PhoneHeaderCheckout: Story = {
	args: { width: 360 },
	beforeEach: () => {
		seedHeaderGit();
		sessionViewState.composerCheckoutHidden = true;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const checkout = canvas.getByTestId("session-bar-checkout");
		const settle = canvas.getByTestId("session-bar-settle");
		await expect(checkout).toBeVisible();
		expect(checkout).toHaveTextContent("main");
		expect(canvas.getByTestId("session-controls-pill")).toContainElement(
			checkout,
		);
		expect(
			checkout.compareDocumentPosition(settle) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(checkout.getBoundingClientRect().right).toBeLessThanOrEqual(
			settle.getBoundingClientRect().left,
		);
		await expect(
			checkout.querySelector('[data-testid="workspace-notice-indicator"]'),
		).toBeNull();
	},
};

export const PhoneIslandCheckoutGoalAndAgents: Story = {
	args: { island: true, width: 360 },
	beforeEach: () => {
		const cleanup = setupPhoneHeader();
		seedHeaderGit();
		sessionViewState.composerCheckoutHidden = true;
		sessionViewState.barOpen = false;
		return cleanup;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const line = canvas.getByTestId("session-island-subline");
		const checkout = canvas.getByTestId("session-bar-checkout");
		const goal = canvas.getByTestId("session-island-goal");
		const tasks = canvas.getByTestId("session-island-tasks");
		await expect(line).toBeVisible();
		for (const item of [checkout, goal, tasks])
			await expect(item).toBeVisible();
		expect(line).toContainElement(checkout);
		expect(checkout).toHaveTextContent("main");
		expect(tasks).toHaveTextContent("2");
		expect(
			checkout.compareDocumentPosition(goal) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(
			goal.compareDocumentPosition(tasks) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(
			canvas.getByTestId("session-bar").getBoundingClientRect().height,
		).toBeGreaterThan(46);
	},
};

export const PhoneControlsWithSkills: Story = {
	beforeEach: () => {
		seedHeaderGit();
		seedSkills();
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const chip = canvas.getByTestId("session-skills-chip");
		await expect(chip).toBeVisible();
		expect(chip.parentElement).toHaveClass("session-bar-segments");
		expect(canvas.queryByRole("button", { name: /^Checkout:/ })).toBeNull();
		expect(
			canvas.getByTestId("session-bar-back").getBoundingClientRect().right,
		).toBeLessThanOrEqual(chip.getBoundingClientRect().left);
		expect(chip.getBoundingClientRect().right).toBeLessThanOrEqual(
			canvas.getByTestId("session-bar-island-overflow").getBoundingClientRect()
				.left,
		);
	},
};

// Long checkout and account names leave the header controls unchanged.
function seedClaudeHeader(): void {
	projectState.projects = [
		{
			slug: "conduit",
			title: "conduit",
			folders: ["/src/conduit"],
			git: { branch: "feature/session-header-overlap-fix", dirty: true },
		},
	];
	const accounts = [
		{ id: "claude-work", name: "Work Claude Max" },
		{ id: "claude-personal", name: "Personal" },
	];
	instanceState.instances = mockInstances.map((instance, index) => ({
		...instance,
		...accounts[index],
		driver: "claude",
		isDefault: index === 0,
	}));
	seedSessions([
		{ ...mockSession, accountId: "claude-work" },
		mockSessionLongTitle,
	]);
	applyGetAgentsResponse(
		{
			projectSlug: "conduit",
			providerScope: { id: "claude", name: "Claude" },
			agents: [],
			instanceId: "claude-work",
		},
		mockSession.id,
	);
}

export const PhoneBusySession: Story = {
	beforeEach: setupPhoneHeader,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		expect(canvas.queryByRole("button", { name: /^Checkout:/ })).toBeNull();
		expect(
			canvas.queryByRole("button", { name: /^Session account:/ }),
		).toBeNull();
		expect(canvas.queryByTestId("account-dot")).toBeNull();
		const bar = canvas.getByTestId("session-bar");
		expect(bar.scrollWidth).toBe(bar.clientWidth);
	},
};

export const PhoneBusySessionNarrowest: Story = {
	...PhoneBusySession,
	args: { width: 320 },
};

export const DesktopBusySession: Story = {
	...PhoneBusySession,
	args: { width: "full" },
	beforeEach: () => {
		const cleanup = setupPhoneHeader();
		sessionViewState.compact = false;
		return cleanup;
	},
};

export const DesktopLongTitleNarrow: Story = {
	args: { width: 480 },
	beforeEach: () => {
		sessionViewState.compact = false;
		openSessionForSetup(mockSessionLongTitle.id, "conduit");
	},
	play: async ({ canvasElement }) => {
		const bar = within(canvasElement).getByTestId("session-bar");
		const title = within(bar).getByTestId("session-bar-title");
		const label = title.querySelector("span");
		expect(title.clientWidth).toBeGreaterThanOrEqual(110);
		expect(label?.scrollWidth).toBeGreaterThan(label?.clientWidth ?? 0);
		expect(bar.scrollWidth).toBe(bar.clientWidth);
	},
};

export const DesktopSettled: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		showState({ settledAt: Date.now() - 3_600_000 });
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("session-bar-state-chip")).toHaveAttribute(
			"data-state",
			"settled",
		);
		await expect(canvas.getByTestId("session-bar-settle")).toHaveTextContent(
			"Un-settle",
		);
	},
};

export const DesktopNoSession: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		openSessionForSetup(null);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		expect(canvas.queryByRole("button", { name: /^Checkout:/ })).toBeNull();
		await expect(canvas.getByTestId("session-bar-overflow")).toBeVisible();
		expect(canvas.queryByTestId("session-bar-title")).toBeNull();
		expect(canvas.queryByTestId("session-bar-settle")).toBeNull();
	},
};

export const DesktopUnread: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		const session = { ...mockSession, unread: true };
		showState(session);
	},
	play: async ({ canvasElement }) => {
		const chip = within(canvasElement)
			.getByTestId("session-bar-unread-chip")
			.querySelector("span");
		const primary = within(canvasElement).getByTestId("session-bar-settle");
		expect(chip).not.toBeNull();
		const expected = document.createElement("span");
		canvasElement.append(expected);
		expect(getComputedStyle(chip ?? primary).backgroundColor).toMatch(
			/\/ 0\.16\)/,
		);
		expect(getComputedStyle(primary).backgroundColor).toMatch(/\/ 0\.18\)/);
		expected.style.borderBottomColor = "var(--color-border-subtle)";
		expect(
			getComputedStyle(within(canvasElement).getByTestId("session-bar"))
				.borderBottomColor,
		).toBe(getComputedStyle(expected).borderBottomColor);
		expected.remove();
		const connection =
			canvasElement.querySelector<HTMLElement>("#session-bar-connection") ??
			canvasElement;
		expect(connection.id).toBe("session-bar-connection");
		// Geist Mono's font face applies the design's .92 scale once.
		expect(getComputedStyle(connection).fontSize).toBe("12px");
		expect(
			connection.querySelector("#status")?.getBoundingClientRect().width,
		).toBe(7);
		expect(getComputedStyle(connection).gap).toBe("5px");
		expect(
			canvasElement
				.querySelector("#session-bar-more svg")
				?.getBoundingClientRect().width,
		).toBe(16);
		await expect(
			within(canvasElement).getByTestId("session-bar-unread-chip"),
		).toBeVisible();
	},
};

export const DesktopUnreadAndSettled: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		const session = {
			...mockSession,
			unread: true,
			settledAt: Date.now() - 3_600_000,
		};
		showState(session);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("session-bar-unread-chip")).toBeVisible();
		await expect(canvas.getByTestId("session-bar-state-chip")).toBeVisible();
	},
};

const islandBanners: BannerConfig[] = [
	{
		id: "build-mismatch",
		variant: "warning",
		icon: "refresh-cw",
		text: "This page and the server have different builds. Restart the server, then reload this tab. Your draft is still here.",
		summary: "Restart the server",
		dismissible: false,
	},
	{
		id: "skip-perms-1",
		variant: "skip-permissions",
		icon: "shield-off",
		text: "Permissions are disabled. Tools will run without approval.",
		dismissible: false,
	},
];

function showIslandBanners(): () => void {
	uiState.banners = islandBanners;
	return () => {
		uiState.banners = [];
	};
}

/**
 * Phone chrome floats over the transcript, so banner tints (all translucent)
 * need an opaque backing or the messages show through them.
 */
export const IslandWithBanners: Story = {
	args: { island: true },
	beforeEach: showIslandBanners,
	play: async ({ canvasElement }) => {
		const ctx = document.createElement("canvas").getContext("2d");
		const alphaOf = (color: string): number => {
			if (!ctx) return 0;
			ctx.clearRect(0, 0, 1, 1);
			ctx.fillStyle = color;
			ctx.fillRect(0, 0, 1, 1);
			return ctx.getImageData(0, 0, 1, 1).data[3] ?? 0;
		};
		const chrome = canvasElement.querySelector("#session-chrome");
		const banners = canvasElement.querySelectorAll("[data-banner-id]");
		expect(banners).toHaveLength(2);
		for (const banner of banners) {
			let backed = false;
			for (
				let el: Element | null = banner;
				el && !backed && el !== chrome?.parentElement;
				el = el.parentElement
			) {
				backed = alphaOf(getComputedStyle(el).backgroundColor) === 255;
			}
			expect(backed, banner.getAttribute("data-banner-id") ?? "").toBe(true);
		}
		expect(
			canvasElement.querySelector("[data-testid=session-bar-banners-row]"),
		).toBeNull();
	},
};

/**
 * Collapsed, banners become one line in the island like the goal and task
 * rows; tapping it opens the full header and its full banners.
 */
export const CollapsedWithBanners: Story = {
	args: { island: true },
	beforeEach: () => {
		sessionViewState.compact = true;
		sessionViewState.barOpen = false;
		return showIslandBanners();
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const row = canvas.getByTestId("session-bar-banners-row");
		expectTouchTarget(row);
		await expect(row).toHaveTextContent("Restart the server");
		await expect(row).toHaveClass(/text-warning/);
		await expect(
			canvas.getByTestId("session-bar-banners-more"),
		).toHaveTextContent("+1");
		// The row sits inside the island rather than under it.
		const bar = canvas.getByTestId("session-bar").getBoundingClientRect();
		expect(row.getBoundingClientRect().bottom).toBeLessThanOrEqual(bar.bottom);
		for (const banner of canvasElement.querySelectorAll("[data-banner-id]"))
			await expect(banner).not.toBeVisible();
	},
};

export const BannersRowExpands: Story = {
	...CollapsedWithBanners,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(canvas.getByTestId("session-bar-banners-row"));
		await expect(canvas.getByTestId("session-bar")).toHaveAttribute(
			"data-collapsed",
			"false",
		);
		for (const banner of canvasElement.querySelectorAll("[data-banner-id]"))
			await expect(banner).toBeVisible();
		expect(canvas.queryByTestId("session-bar-banners-row")).toBeNull();
	},
};

// Desktop task chips stay within the title column at narrow widths.
export const DesktopBackgroundTasks: Story = {
	args: { width: 700 },
	// The chip ages fail contrast (conduit-test-srt8); every other rule stays on.
	parameters: {
		a11y: {
			test: "error",
			config: { rules: [{ id: "color-contrast", enabled: false }] },
		},
	},
	beforeEach: () => {
		sessionViewState.compact = false;
		seedSkills();
		const firstSeenAt = Date.now() - 6 * 60_000;
		seedSessions([
			{
				...mockSession,
				backgroundTasks: [
					{
						id: "t1",
						type: "local_bash",
						description: "Run full gate with baseline orphan check",
						firstSeenAt,
					},
					{
						id: "t2",
						type: "local_bash",
						description: "Codex review of fix commit",
						firstSeenAt,
					},
					{
						id: "t3",
						type: "local_bash",
						description: "Wait for review or gate",
						firstSeenAt,
					},
				],
			},
		]);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const tasks = canvas.getByTestId("background-tasks-row");
		const box = (el: Element) => el.getBoundingClientRect();
		// The pills share the title's subline, under the title.
		expect(box(tasks).top).toBeGreaterThanOrEqual(
			box(canvas.getByTestId("session-bar-title")).bottom,
		);
		expect(box(tasks).bottom).toBeLessThanOrEqual(
			box(canvas.getByTestId("session-bar")).bottom,
		);
		const overlaps = (a: DOMRect, b: DOMRect) =>
			a.left < b.right &&
			b.left < a.right &&
			a.top < b.bottom &&
			b.top < a.bottom;
		for (const el of ["session-skills-chip", "session-bar-overflow"].map((id) =>
			canvas.getByTestId(id),
		))
			expect(overlaps(box(tasks), box(el)), el.outerHTML.slice(0, 60)).toBe(
				false,
			);
		// Newest first, named for their purpose, as many as fit, then "+N".
		const chips = canvas.getAllByTestId("background-task-chip");
		expect(chips[0]).toHaveTextContent(/^Wait for review or gate/);
		expect(chips[0]).toHaveAttribute("title", "Wait for review or gate");
		for (const chip of chips) expect(box(chip).height).toBe(20);
		await expect(canvas.getByTestId("background-tasks-more")).toHaveTextContent(
			`+${3 - chips.length}`,
		);
		await expect(
			canvas.getByTestId("background-tasks-toggle"),
		).toHaveAccessibleName(/^3 background tasks: Wait for review or gate, /);
		expect(canvas.queryByRole("button", { name: /^Stop / })).toBeNull();
		await waitFor(() =>
			expect(
				getComputedStyle(canvas.getByTestId("background-tasks-toggle"))
					.pointerEvents,
			).toBe("auto"),
		);
		await userEvent.click(canvas.getByTestId("background-tasks-more"));
		await expect(canvas.getByTestId("background-tasks-panel")).toBeVisible();
		await userEvent.keyboard("{Escape}");
	},
};

export const BackgroundTasks: Story = {
	args: { island: true, height: 852 },
	...phoneViewport,
	tags: ["viewport-capture"],
	beforeEach: () => {
		seedSessions([
			{
				...mockSession,
				backgroundTasks: [
					{
						id: "t1",
						type: "local_bash",
						description: "Run full gate with baseline orphan check",
						firstSeenAt: Date.now() - 6 * 60_000,
					},
				],
			},
		]);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const tasks = canvas.getByTestId("background-tasks-row");
		await expect(tasks).toHaveTextContent(
			/^\s*Run full gate with baseline orphan check/,
		);
		await expect(
			canvas.getByTestId("background-tasks-toggle"),
		).toHaveAccessibleName(
			"1 background task: Run full gate with baseline orphan check",
		);
		expect(tasks.getBoundingClientRect().top).toBeGreaterThanOrEqual(
			canvas.getByTestId("session-bar-title").getBoundingClientRect().bottom,
		);
		await waitFor(() =>
			expect(
				getComputedStyle(canvas.getByTestId("background-tasks-toggle"))
					.pointerEvents,
			).toBe("auto"),
		);
		await userEvent.click(canvas.getByTestId("background-tasks-toggle"));
		await expect(canvas.getByTestId("background-tasks-panel")).toBeVisible();
		const taskGlyph = canvas
			.getByTestId("background-tasks-panel")
			.querySelector('[data-flow-glyph="running"]');
		await expect(taskGlyph).toBeVisible();
		if (!taskGlyph) throw new Error("Task Flow glyph is missing");
		await expect(taskGlyph.getBoundingClientRect().width).toBe(12);
		const expectedTool = new Option().style;
		expectedTool.color =
			getComputedStyle(taskGlyph).getPropertyValue("--color-tool");
		await expect(getComputedStyle(taskGlyph).color).toBe(expectedTool.color);
		const theme = document.documentElement.classList.contains("light-theme")
			? "light"
			: "dark";
		for (const mode of ["dark", "light"] as const) {
			setThemeMode(mode);
			await waitFor(() =>
				expect(
					getComputedStyle(canvas.getByTestId("background-tasks-scrim"))
						.backgroundColor,
				).toBe(
					mode === "dark" ? "rgba(6, 7, 9, 0.55)" : "rgba(22, 26, 33, 0.34)",
				),
			);
			expect(
				document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
					?.content,
			).toBe(mode === "dark" ? "#0b0c0e" : "#b0b1b3");
		}
		setThemeMode(theme);
		sessionViewState.barOpen = false;
		await tick();
		await expect(canvas.getByTestId("session-bar")).toHaveAttribute(
			"data-collapsed",
			"false",
		);
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(canvas.getByTestId("background-tasks-toggle")).toHaveFocus(),
		);
		await waitFor(() =>
			expect(
				getComputedStyle(canvas.getByTestId("background-tasks-toggle"))
					.pointerEvents,
			).toBe("auto"),
		);
		await waitFor(() =>
			expect(
				document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
					?.content,
			).toBe(theme === "dark" ? "#111113" : "#ffffff"),
		);
		await userEvent.click(canvas.getByTestId("background-tasks-toggle"));
		await expect(canvas.getByTestId("background-tasks-panel")).toBeVisible();
		const toggle = canvas.getByTestId("background-tasks-toggle");
		for (const reopened of [false, true]) {
			// Back from a Child Session reopens the sheet without clicking its row.
			if (reopened) {
				toggle.blur();
				tasksPanel.open = true;
			}
			await settleSheets();
			await expect(toggle).toHaveAttribute("aria-expanded", "true");
			const box = toggle.getBoundingClientRect();
			expect(
				toggle.contains(
					document.elementFromPoint(
						box.x + box.width / 2,
						box.y + box.height / 2,
					),
				),
			).toBe(true);
			await userEvent.click(toggle, { delay: 20 });
			await expect(toggle).toHaveAttribute("aria-expanded", "false");
			await waitFor(() =>
				expect(canvas.queryByTestId("background-tasks-panel")).toBeNull(),
			);
			await expect(toggle).toHaveFocus();
		}
		await userEvent.click(toggle);
		await expect(canvas.getByTestId("background-tasks-panel")).toBeVisible();
		await userEvent.click(canvas.getByTestId("background-tasks-scrim"));
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await waitFor(() =>
			expect(canvas.queryByTestId("background-tasks-panel")).toBeNull(),
		);
		await expect(toggle).toHaveFocus();
		await userEvent.click(toggle);
		await expect(canvas.getByTestId("background-tasks-panel")).toBeVisible();
	},
};

// Side Threads: the segment control and the list it opens (conduit-test-8sq4.7).
const sideThreadsNow = Date.parse("2026-02-24T12:00:00Z");
const sideThreadRows: Row[] = [
	{
		id: "sess_side_reply",
		title: "Why does the gate skip the Linux baselines on this branch?",
		parentID: mockSession.id,
		sideThread: true,
		attention: "needs-reply",
		pendingQuestionCount: 1,
		updatedAt: sideThreadsNow - 2 * 60_000,
	},
	{
		id: "sess_side_unread",
		title: "Which story owns the composer focus ring?",
		parentID: mockSession.id,
		sideThread: true,
		attention: "done-unread",
		unread: true,
		updatedAt: sideThreadsNow - 14 * 60_000,
	},
	{
		id: "sess_side_idle",
		title: "Is the island chevron still 44px?",
		parentID: mockSession.id,
		sideThread: true,
		updatedAt: sideThreadsNow - 3 * 60 * 60_000,
	},
];

function setupSideThreads(rows: readonly Row[]) {
	seedSessions([mockSession, ...rows]);
	sessionState.now = sideThreadsNow;
	sideThreadsPanel.open = true;
	return () => {
		sideThreadsPanel.open = false;
	};
}

/** The list hangs under the bar: a full-width drop-down on phones, a card on desktop. */
async function assertSideThreadsPanel(canvasElement: HTMLElement) {
	const canvas = within(canvasElement);
	const panel = await canvas.findByTestId("side-threads-panel");
	await expect(panel).toBeVisible();
	await settleSheets();
	const box = panel.getBoundingClientRect();
	const bar = canvas.getByTestId("session-bar").getBoundingClientRect();
	const bounds = panel.closest("[data-sheet-edge]")
		? { left: 0, right: window.innerWidth }
		: bar;
	expect(box.top).toBeGreaterThanOrEqual(bar.bottom - 1);
	expect(box.left).toBeGreaterThanOrEqual(bounds.left);
	expect(box.right).toBeLessThanOrEqual(bounds.right);
	return within(panel);
}

async function assertSideThreadRows(canvasElement: HTMLElement) {
	const canvas = within(canvasElement);
	const control = canvas.getByTestId("side-threads-control");
	await expect(control).toHaveAccessibleName("3 Side Threads");
	await expect(control).toHaveAttribute("aria-expanded", "true");
	expect(within(control).getByTestId("side-threads-waiting")).toBeVisible();
	expect(within(control).getByTestId("side-threads-unread-dot")).toBeVisible();
	const panel = await assertSideThreadsPanel(canvasElement);
	await expect(panel.getAllByTestId("side-thread-title")).toHaveLength(3);
	expect(
		panel.getAllByTestId("side-thread-title").map((row) => row.textContent),
	).toEqual(sideThreadRows.map((row) => row.title));
	expect(
		panel.getAllByTestId("side-thread-time").map((row) => row.textContent),
	).toEqual(["2m ago", "14m ago", "3h ago"]);
	const marks = panel.getAllByTestId("side-thread").map((row) => ({
		waiting: within(row).queryByTestId("side-thread-waiting") !== null,
		unread: within(row).queryByTestId("side-thread-unread-dot") !== null,
	}));
	// The rows are the waiting reply, the unread thread and the idle one.
	expect(marks).toMatchObject([
		{ waiting: true },
		{ unread: true },
		{ waiting: false, unread: false },
	]);
}

export const SideThreadsOpen: Story = {
	tags: ["viewport-capture"],
	parameters: {
		docs: { story: { inline: false } },
		...phoneViewport.parameters,
	},
	globals: phoneViewport.globals,
	beforeEach: () => setupSideThreads(sideThreadRows),
	play: async ({ canvasElement }) => {
		await assertSideThreadRows(canvasElement);
		const theme = document.documentElement.classList.contains("light-theme")
			? "light"
			: "dark";
		expect(
			getComputedStyle(within(canvasElement).getByTestId("side-threads-scrim"))
				.backgroundColor,
		).toBe(theme === "dark" ? "rgba(6, 7, 9, 0.55)" : "rgba(22, 26, 33, 0.34)");
		expect(
			document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
				?.content,
		).toBe(theme === "dark" ? "#0b0c0e" : "#b0b1b3");
		const panel = within(canvasElement).getByTestId("side-threads-panel");
		// The phone sheet spans the header's column, which on a phone is the viewport (tw49i.8).
		expect(panel.getBoundingClientRect().width).toBe(
			within(canvasElement).getByTestId("session-bar").getBoundingClientRect()
				.width,
		);
	},
};

export const SideThreadsScrollable: Story = {
	tags: ["viewport-capture"],
	beforeEach: () =>
		setupSideThreads(
			Array.from({ length: 30 }, (_, index) => ({
				id: `scrollable-side-thread-${index}`,
				title: `Side thread ${index + 1}`,
				parentID: mockSession.id,
				sideThread: true,
				createdAt: sideThreadsNow - (index + 1) * 60_000,
				updatedAt: sideThreadsNow - (index + 1) * 60_000,
			})),
		),
};

export const DesktopSideThreadsOpen: Story = {
	tags: ["viewport-capture"],
	args: { width: "full" },
	parameters: { docs: { story: { inline: false } } },
	beforeEach: () => {
		sessionViewState.compact = false;
		return setupSideThreads(sideThreadRows);
	},
	play: async ({ canvasElement }) => {
		await assertSideThreadRows(canvasElement);
		// The popover hangs from the control's side of the bar.
		const panel = within(canvasElement)
			.getByTestId("side-threads-panel")
			.getBoundingClientRect();
		const bar = within(canvasElement)
			.getByTestId("session-bar")
			.getBoundingClientRect();
		expect(panel.width).toBeLessThanOrEqual(440);
		expect(bar.right - panel.right).toBeLessThan(panel.left - bar.left);
	},
};

export const SideThreadsEmpty: Story = {
	tags: ["viewport-capture"],
	parameters: { docs: { story: { inline: false } } },
	beforeEach: () => setupSideThreads([]),
	play: async ({ canvasElement }) => {
		const panel = await assertSideThreadsPanel(canvasElement);
		await expect(panel.getByTestId("side-threads-empty")).toHaveTextContent(
			"No Side Threads yet. Type $btw and a question to ask one.",
		);
		expect(
			within(canvasElement).queryByTestId("side-threads-control"),
		).toBeNull();
	},
};

export const SideThreadsClosed: Story = {
	beforeEach: () => {
		const cleanup = setupSideThreads(sideThreadRows);
		sideThreadsPanel.open = false;
		return cleanup;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const control = canvas.getByTestId("side-threads-control");
		await expect(control).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(control);
		await assertSideThreadsPanel(canvasElement);
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(canvas.queryByTestId("side-threads-panel")).toBeNull(),
		);
		expect(document.activeElement).toBe(control);
	},
};

export const DesktopAutoSettled: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		showState({
			settledAt: Date.now() - 3_600_000,
			settledAutomatically: true,
		});
	},
	play: async ({ canvasElement }) => {
		const chip = within(canvasElement).getByTestId("session-bar-state-chip");
		await expect(chip).toHaveTextContent("Settled");
		await expect(chip.querySelector("svg")).toHaveClass(/lucide-zap/);
	},
};

export const DesktopSnoozed: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		const now = sessionState.now;
		showState({ snoozedAt: now, snoozedUntil: now + 3_600_000 });
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.getByTestId("session-bar-state-chip"),
		).toHaveTextContent("Snoozed");
		await expect(canvas.getByTestId("session-bar-settle")).toHaveTextContent(
			/^Until /,
		);
		expect(canvas.getByTestId("session-bar-settle").textContent).not.toMatch(
			/\b[AP]M\b/,
		);
	},
};

export const DesktopWoke: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		showState({ unread: true, wokenAt: sessionState.now, wokeBecause: "turn" });
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.getByTestId("session-bar-unread-chip"),
		).toHaveTextContent("Unread");
		await expect(canvas.getByTestId("session-bar-woke")).toHaveTextContent(
			"Woke · done",
		);
		expect(canvas.queryByTestId("session-bar-state-chip")).toBeNull();
	},
};

export const DesktopWokeRead: Story = {
	...DesktopWoke,
	beforeEach: () => {
		sessionViewState.compact = false;
		showState({
			unread: false,
			wokenAt: sessionState.now,
			wokeBecause: "turn",
		});
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("session-bar-woke")).toHaveTextContent(
			"Woke · done",
		);
		expect(canvas.queryByTestId("session-bar-unread-chip")).toBeNull();
		expect(canvas.queryByTestId("session-bar-unread-mark-read")).toBeNull();
	},
};

export const DesktopPinned: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		showState({ pinnedAt: sessionState.now });
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.getByTestId("session-bar-state-chip"),
		).toHaveTextContent("Pinned");
		await expect(canvas.getByTestId("session-bar-settle")).toHaveTextContent(
			"Unpin",
		);
	},
};

export const DesktopGoalPursuing: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		return setupGoal("not_yet");
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.getByTestId("session-goal-subtitle").textContent?.trim(),
		).toBe("Pursuing · All 38 scenarios pass");
		await expect(canvas.getByTestId("session-bar-settle")).toHaveTextContent(
			"Pin to top",
		);
		expect(
			getComputedStyle(canvas.getByTestId("session-bar-title")).lineHeight,
		).toBe("21.75px");
		expect(
			getComputedStyle(canvas.getByTestId("session-goal-subtitle")).lineHeight,
		).toBe("18.75px");
		expect(
			canvas.getByTestId("session-bar").getBoundingClientRect().height,
		).toBeCloseTo(55.5, 1);
	},
};

export const DesktopGoalLongCondition: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		return setupGoal(
			"not_yet",
			false,
			"Implement every open child of the redesign epics, in ready order, in parallel worktrees where tickets don't share files, integrating on a local branch.\n\nRules, so you never need to ask me:\n1. The design doc is the spec.",
		);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const goal = canvas
			.getByTestId("session-goal-subtitle")
			.getBoundingClientRect();
		const row = canvasElement
			.querySelector("#session-bar-title-row")
			?.getBoundingClientRect();
		const meta = canvasElement
			.querySelector("#session-bar-meta")
			?.getBoundingClientRect();
		// The goal line truncates inside the title track, clear of the controls.
		await expect(goal.right).toBeLessThanOrEqual(row?.right ?? 0);
		await expect(goal.right).toBeLessThanOrEqual(meta?.left ?? 0);
	},
};

export const DesktopGoalMet: Story = {
	...DesktopGoalPursuing,
	beforeEach: () => {
		sessionViewState.compact = false;
		return setupGoal("met", true);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.getByTestId("session-goal-subtitle").textContent?.trim(),
		).toBe("Goal met · All 38 scenarios pass");
		await expect(canvas.getByTestId("session-bar-unread-chip")).toBeVisible();
		expect(
			canvas.getByTestId("session-goal-subtitle").querySelector("svg"),
		).toHaveClass("lucide-circle-check");
		await expect(canvas.getByTestId("session-bar-settle")).toHaveTextContent(
			"Settle",
		);
	},
};

export const DesktopGoalMetRead: Story = {
	...DesktopGoalMet,
	beforeEach: () => {
		sessionViewState.compact = false;
		return setupGoal("met");
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.getByTestId("session-goal-subtitle").textContent?.trim(),
		).toBe("Goal met · All 38 scenarios pass");
		expect(canvas.queryByTestId("session-bar-unread-chip")).toBeNull();
		expect(canvas.queryByTestId("session-bar-unread-mark-read")).toBeNull();
		await expect(canvas.getByTestId("session-bar-settle")).toHaveTextContent(
			"Settle",
		);
	},
};

export const DesktopSidebarCollapsed: Story = {
	args: { width: "full" },
	beforeEach: () => {
		sessionViewState.compact = false;
		const previous = uiState.sidebarCollapsed;
		uiState.sidebarCollapsed = true;
		seedSessions([
			mockSession,
			{
				...mockSessionLongTitle,
				attention: "needs-reply",
				pendingQuestionCount: 1,
			},
		]);
		return () => {
			uiState.sidebarCollapsed = previous;
		};
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("session-bar-back")).toHaveTextContent(
			"Sessions",
		);
		await expect(canvas.getByTestId("session-bar-attention")).toHaveTextContent(
			"1",
		);
		const badgeStyle = getComputedStyle(
			canvas.getByTestId("session-bar-attention"),
		);
		expect(
			canvas.getByTestId("session-bar-back").getBoundingClientRect().height,
		).toBe(28);
		expect(
			canvas.getByTestId("session-bar-attention").getBoundingClientRect()
				.height,
		).toBe(17);
		expect(badgeStyle.fontSize).toBe("10.5px");
		expectTouchTarget(canvas.getByTestId("session-bar-back"));
		const expected = new Option().style;
		expected.backgroundColor = badgeStyle.getPropertyValue("--color-fill-ask");
		expect(badgeStyle.backgroundColor).toBe(expected.backgroundColor);
	},
};

export const DesktopBanners: Story = {
	args: {
		width: "full",
		banners: islandBanners.map((banner, index) => ({
			...banner,
			action: { label: index === 0 ? "Reload" : "Change", run: fn() },
		})),
	},
	beforeEach: () => {
		sessionViewState.compact = false;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const banners = canvas.getAllByTestId("banner-action");
		await expect(banners).toHaveLength(2);
		const lead = canvasElement.querySelector(".banner-text b");
		expect(lead).not.toBeNull();
		expect(getComputedStyle(lead ?? canvasElement).fontWeight).toBe("600");
		expect(
			canvasElement.querySelector(
				'[data-banner-variant="skip-permissions"] svg',
			),
		).toHaveClass("lucide-lock");
		expect(banners[1]?.getBoundingClientRect().bottom).toBeLessThanOrEqual(
			canvas.getByTestId("session-bar").getBoundingClientRect().top,
		);
	},
};

export const DesktopGoalMetLight: Story = {
	...DesktopGoalMet,
	globals: { theme: "light" },
};
export const DesktopGoalMetReadLight: Story = {
	...DesktopGoalMetRead,
	globals: { theme: "light" },
};
export const DesktopWokeReadLight: Story = {
	...DesktopWokeRead,
	globals: { theme: "light" },
};
export const DesktopSidebarCollapsedLight: Story = {
	...DesktopSidebarCollapsed,
	globals: { theme: "light" },
};
export const DesktopBannersLight: Story = {
	...DesktopBanners,
	globals: { theme: "light" },
};

export const DesktopGoalDetails: Story = {
	parameters: quietTierA11y,
	args: { width: "full" },
	tags: ["viewport-capture"],
	beforeEach: () => {
		sessionViewState.compact = false;
		const cleanup = setupGoalDetails("checking");
		const facts = mockSessionGoal();
		if (facts?.goal)
			setSessionGoalForSetup(mockSession.id, {
				...facts,
				goal: { ...facts.goal, setAt: desktopNow - 27 * 60_000 },
			});
		return cleanup;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const card = await canvas.findByTestId("goal-details");
		await waitFor(() =>
			expect(within(card).getByTestId("goal-details-meta")).toHaveTextContent(
				"Sonnet 5 judges",
			),
		);
		await expect(
			within(card).getByTestId("goal-details-foot"),
		).toHaveTextContent("3 checks");
		expect(card.getBoundingClientRect().width).toBeLessThan(450);
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(canvas.queryByTestId("goal-details")).toBeNull(),
		);
		await expect(canvas.getByTestId("session-goal-subtitle")).toHaveFocus();
		await userEvent.click(canvas.getByTestId("session-goal-subtitle"));
	},
};

export const DesktopMenu: Story = {
	args: { width: "full" },
	tags: ["viewport-capture"],
	beforeEach: [
		answerDesktopAutoSettle,
		() => {
			sessionViewState.compact = false;
		},
	],
	play: async ({ canvasElement }) => {
		await userEvent.click(
			within(canvasElement).getByTestId("session-bar-overflow"),
		);
		const menu = await desktopMenu();
		const items = within(menu);
		await expect(items.getByTestId("session-ctx-settle")).toHaveTextContent(
			"⌘⇧S",
		);
		expect(items.queryByTestId("session-sheet-header")).toBeNull();
		expect(items.queryByRole("menuitemradio")).toBeNull();
		await expect(items.getByTestId("session-ctx-delete")).toBeVisible();
		await expect(items.getByTestId("session-ctx-snooze")).not.toHaveTextContent(
			"hold",
		);
	},
};

export const DesktopDebugMenu: Story = {
	...DesktopMenu,
	tags: ["viewport-capture"],
	beforeEach: [
		answerDesktopAutoSettle,
		() => {
			sessionViewState.compact = false;
			featureFlags.debug = true;
		},
	],
	play: async ({ canvasElement }) => {
		await userEvent.click(
			within(canvasElement).getByTestId("session-bar-overflow"),
		);
		const menu = await desktopMenu();
		const debug = within(menu).getByRole("menuitemcheckbox", {
			name: "Debug panel",
		});
		await expect(debug).toHaveAttribute("aria-checked", "false");
		await userEvent.click(within(debug).getByText("Debug", { exact: true }));
		await expect(debug).toHaveAttribute("aria-checked", "true");
		await expect(menu).toBeVisible();
		await userEvent.click(within(debug).getByText("Debug", { exact: true }));
		await expect(debug).toHaveAttribute("aria-checked", "false");
		await expect(menu).toBeVisible();
	},
};
export const DesktopDebugMenuLight: Story = {
	...DesktopDebugMenu,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const DesktopSnoozeList: Story = {
	...DesktopMenu,
	parameters: quietTierA11y,
	tags: ["viewport-capture"],
	play: async (context) => {
		await DesktopMenu.play?.(context);
		const menu = await within(document.body).findByTestId(
			"session-bar-overflow-menu",
		);
		await userEvent.click(within(menu).getByTestId("session-ctx-snooze"));
		const list = await within(document.body).findByRole("menu", {
			name: /^Snooze until$/,
		});
		await expect(
			within(list).getByRole("menuitem", { name: /Pick a date & time/ }),
		).toBeVisible();
		await expect(
			within(list).getByRole("menuitem", { name: "Until something happens" }),
		).toBeVisible();
		expect(list).not.toHaveTextContent("slide to a time");
		for (const detail of list.querySelectorAll(".hold-menu-detail")) {
			expect(detail.textContent).not.toMatch(/\b[AP]M\b/);
		}
	},
};

export const DesktopSnoozedMenu: Story = {
	...DesktopSnoozed,
	parameters: quietTierA11y,
	tags: ["viewport-capture"],
	beforeEach: [
		answerDesktopAutoSettle,
		() => {
			sessionViewState.compact = false;
			const now = sessionState.now;
			showState({ snoozedAt: now, snoozedUntil: now + 3_600_000 });
		},
	],
	play: async ({ canvasElement }) => {
		await userEvent.click(
			within(canvasElement).getByTestId("session-bar-state-chip"),
		);
		const menu = await within(document.body).findByTestId(
			"session-bar-state-menu",
		);
		await expect(
			within(menu).getByTestId("session-bar-wake"),
		).toHaveTextContent("Unsnooze");
		await expect(menu).toHaveTextContent("Change time");
		await waitFor(() =>
			expect(menu.querySelector("[data-switch-status]")).toHaveTextContent(
				"On · paused while snoozed",
			),
		);
		await expect(
			within(menu).getByTestId("session-state-snooze-1h"),
		).toHaveAttribute("aria-current", "true");
		await expect(
			within(menu).getByRole("menuitem", { name: "Until something happens" }),
		).toBeVisible();
	},
};

// Storybook reads `tags` statically, so a spread copy loses viewport-capture:
// each popover story names it itself.
export const DesktopMenuPinned: Story = {
	...DesktopMenu,
	tags: ["viewport-capture"],
	beforeEach: [
		answerDesktopAutoSettle,
		() => {
			sessionViewState.compact = false;
			showState({ pinnedAt: desktopNow });
		},
	],
	play: async ({ canvasElement }) => {
		await userEvent.click(
			within(canvasElement).getByTestId("session-bar-overflow"),
		);
		const menu = await desktopMenu();
		await expect(menu).toHaveTextContent("On · paused while pinned");
		await expect(
			within(menu).getByTestId("session-ctx-settle"),
		).toHaveAttribute("aria-disabled", "true");
		await expect(
			within(menu).getByTestId("session-ctx-snooze"),
		).toHaveTextContent("Unpin to snooze");
		await expect(within(menu).getByTestId("session-ctx-unpin")).toBeVisible();
	},
};

// A running server once put "Settle · stops 1 server" in a 72px tile, which
// wrapped to three lines and spilled out. The count belongs on the sub-line.
export const DesktopMenuWithServer: Story = {
	...DesktopMenu,
	tags: ["viewport-capture"],
	beforeEach: [
		answerDesktopAutoSettle,
		() => {
			sessionViewState.compact = false;
			showState({
				servers: [
					{
						port: 5173,
						pid: 4242,
						startedAt: desktopNow,
						command: "vite",
						cwd: "/repo",
						source: "detected",
						role: "serving",
					},
				],
			});
		},
	],
	play: async ({ canvasElement }) => {
		await userEvent.click(
			within(canvasElement).getByTestId("session-bar-overflow"),
		);
		const menu = await desktopMenu();
		for (const [testId, verb] of [
			["session-ctx-settle", "Settle"],
			["session-ctx-archive", "Archive"],
		] as const) {
			const tile = within(menu).getByTestId(testId);
			await expect(tile).toHaveAccessibleName(`${verb} · stops 1 server`);
			await expect(tile).toHaveTextContent(
				new RegExp(`^${verb}\\s*Stops 1 server`),
			);
			await expect(tile.scrollHeight).toBeLessThanOrEqual(tile.clientHeight);
		}
	},
};

export const DesktopMenuSnoozed: Story = {
	...DesktopMenu,
	parameters: quietTierA11y,
	tags: ["viewport-capture"],
	beforeEach: [
		answerDesktopAutoSettle,
		() => {
			sessionViewState.compact = false;
			showState({
				snoozedAt: desktopNow,
				snoozedUntil: desktopNow + 3_600_000,
			});
		},
	],
	play: async ({ canvasElement }) => {
		await userEvent.click(
			within(canvasElement).getByTestId("session-bar-overflow"),
		);
		const menu = await desktopMenu();
		await expect(menu).toHaveTextContent("On · paused while snoozed");
		await expect(
			within(menu).getByTestId("session-ctx-unsnooze"),
		).toBeVisible();
	},
};

export const DesktopMenuSettled: Story = {
	...DesktopMenu,
	tags: ["viewport-capture"],
	beforeEach: [
		answerDesktopAutoSettle,
		() => {
			sessionViewState.compact = false;
			showState({ settledAt: desktopNow });
		},
	],
	play: async ({ canvasElement }) => {
		await userEvent.click(
			within(canvasElement).getByTestId("session-bar-overflow"),
		);
		const menu = await desktopMenu();
		await expect(
			within(menu).getByTestId("session-ctx-unsettle"),
		).toBeVisible();
		expect(within(menu).queryByTestId("session-ctx-snooze")).toBeNull();
	},
};

export const DesktopAutoSettleSave: Story = {
	...DesktopMenu,
	tags: ["viewport-capture"],
	play: async (context) => {
		await DesktopMenu.play?.(context);
		const menu = await desktopMenu();
		await userEvent.click(within(menu).getByTestId("session-ctx-auto-settle"));
		await waitFor(() =>
			expect(menu.querySelector("[data-switch-status]")).toHaveTextContent(
				"Off · stays until you settle it",
			),
		);
		await expect(setDesktopAutoSettle).toHaveBeenCalledTimes(1);
		await expect(menu).toBeVisible();
	},
};

const stopDesktopTask = fn((_payload: unknown) => ({ ok: true }));
export const DesktopTaskControls: Story = {
	args: { width: "full" },
	beforeEach: () => {
		// The Dark run's Stops leave its task ids pending for the Light run.
		stoppingTasks.clear();
		sessionViewState.compact = false;
		seedClaudeHeader();
		instanceState.instances = instanceState.instances.map((instance) => ({
			...instance,
			capabilities: {
				supportsMultiFolder: false,
				supportsWorktree: false,
				supportsTaskStop: true,
			},
		}));
		seedSessions([
			{
				...mockSession,
				accountId: "claude-work",
				backgroundTasks: [
					{
						id: "t1",
						type: "local_bash",
						description: "Run tests",
						detail: "pnpm test:e2e",
						firstSeenAt: desktopNow,
					},
					{
						id: "t2",
						type: "local_bash",
						description: "Watch build",
						detail: "vite build --watch",
						firstSeenAt: desktopNow,
					},
				],
			},
		]);
		stopDesktopTask.mockClear();
		const restoreSocket = connectedSocket();
		const restoreStop = replyRpc("StopTasks", stopDesktopTask);
		return () => {
			restoreStop();
			restoreSocket();
		};
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const row = canvas.getByTestId("background-tasks-row");
		// The header pills only open the pull-down, which owns every stop.
		expect(within(row).queryByRole("button", { name: /^Stop / })).toBeNull();
		await userEvent.click(canvas.getByTestId("background-tasks-toggle"));
		const panel = within(canvas.getByTestId("background-tasks-panel"));
		await userEvent.click(
			panel.getByRole("button", { name: "Stop background task Run tests" }),
		);
		await waitFor(() =>
			expect(stopDesktopTask).toHaveBeenCalledWith({
				_tag: "StopTasks",
				sessionId: mockSession.id,
				tasks: ["t1"],
			}),
		);
		// Requests leave both chips in place until the SDK confirms a stop.
		await expect(canvas.getAllByTestId("background-task-chip")).toHaveLength(2);
		stopDesktopTask.mockClear();
		await userEvent.click(panel.getByTestId("background-tasks-stop-all"));
		// Stop all is one request; the server reads which tasks are live.
		await waitFor(() =>
			expect(stopDesktopTask).toHaveBeenCalledWith({
				_tag: "StopTasks",
				sessionId: mockSession.id,
				tasks: "all",
			}),
		);
		await expect(stopDesktopTask).toHaveBeenCalledTimes(1);
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(canvas.queryByTestId("background-tasks-panel")).toBeNull(),
		);
	},
};
export const DesktopTaskControlsLight: Story = {
	...DesktopTaskControls,
	globals: { theme: "light" },
};

export const DesktopMenuPinnedLight: Story = {
	...DesktopMenuPinned,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};
export const DesktopMenuSnoozedLight: Story = {
	...DesktopMenuSnoozed,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};
export const DesktopMenuSettledLight: Story = {
	...DesktopMenuSettled,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};
export const DesktopAutoSettleSaveLight: Story = {
	...DesktopAutoSettleSave,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const DesktopAutoSettledLight: Story = {
	...DesktopAutoSettled,
	globals: { theme: "light" },
};
export const DesktopSnoozedLight: Story = {
	...DesktopSnoozed,
	globals: { theme: "light" },
};
export const DesktopWokeLight: Story = {
	...DesktopWoke,
	globals: { theme: "light" },
};
export const DesktopPinnedLight: Story = {
	...DesktopPinned,
	globals: { theme: "light" },
};
export const DesktopGoalPursuingLight: Story = {
	...DesktopGoalPursuing,
	globals: { theme: "light" },
};
export const DesktopGoalDetailsLight: Story = {
	...DesktopGoalDetails,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};
export const DesktopMenuLight: Story = {
	...DesktopMenu,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};
export const DesktopSnoozeListLight: Story = {
	...DesktopSnoozeList,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};
export const DesktopSnoozedMenuLight: Story = {
	...DesktopSnoozedMenu,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

type GoalSummaryState =
	| "Pursuing"
	| "StuckSummarising"
	| "StuckReady"
	| "StuckStillCurrent"
	| "StuckUpdating"
	| "StuckNewCheckWhileOpen"
	| "PausedWhileStuck"
	| "Paused"
	| "GoalMet"
	| "SummaryFailed"
	| "SummariesOff"
	| "NoChecksYet";

// Section 10 of the approved goal mock, with its emphasis rendered as plain text.
const summaryCondition =
	"Complete conduit-test-16c8 and merge it to main, then clean up the worktree";
const summaryCopy = {
	pursuing:
		"Tests pass and the branch is rebased on main. Still to do: merge to main, close the beads, then remove the two worktrees.",
	stuck:
		"Merged to main at 03dc05f8 and closed the beads. Blocked on cleanup: worktrees effect4 and mainbase remain because killing their processes (pids 99950, 11588) was denied. Stop them or allow the kill, and the goal can finish.",
	met: "Merged to main at 03dc05f8, closed conduit-test-16c8 and its 8 children, and removed both worktrees once their processes were stopped.",
};
const summaryLatestReason =
	"The merge and bead closure are done (main at 03dc05f8, conduit-test-16c8 and .10-.17 closed, wt/16c8-* branches deleted), but the worktree cleanup is not. /src/conduit-16c8-effect4 and conduit-16c8-mainbase still exist, with pids 99950 and 11588 still running in them. The permission check denied killing those processes.";
const summarySetAt = Date.UTC(2026, 9, 20, 10, 55);
const summaryAt = (minutes: number) => summarySetAt + minutes * 60_000;

function goalSummaryStory(state: GoalSummaryState, desktop = false): Story {
	let details: GoalDetails = { checks: [], tokensSinceStart: null };
	let generated: GoalSummary = {
		text: summaryCopy.stuck,
		generatedAt: summaryAt(26),
		stale: false,
	};
	const read = fn<
		(input: Parameters<typeof rpc<"GetGoalDetails">>[1]) => Promise<GoalDetails>
	>(async () => details);
	const generate = fn<
		(
			input: Parameters<typeof rpc<"GenerateGoalSummary">>[1],
		) => Promise<GoalSummary>
	>(async () => generated);
	const paused = state === "Paused" || state === "PausedWhileStuck";
	const stuck = state.startsWith("Stuck") || state === "PausedWhileStuck";
	const met = state === "GoalMet";
	const count =
		state === "NoChecksYet"
			? 0
			: state === "StuckStillCurrent" || state === "PausedWhileStuck"
				? 208
				: state === "StuckUpdating"
					? 199
					: state === "SummaryFailed"
						? 197
						: met
							? 211
							: stuck || state === "SummariesOff"
								? 196
								: 3;
	const missing = state === "StuckSummarising" || state === "StuckReady";
	const stale = state === "StuckUpdating" || state === "SummaryFailed";
	const currentAt =
		state === "Pursuing" || state === "NoChecksYet"
			? 3
			: state === "Paused" || state === "PausedWhileStuck"
				? 28
				: met
					? 46
					: 26;
	const text =
		state === "Pursuing" || state === "NoChecksYet" || state === "Paused"
			? summaryCopy.pursuing
			: met
				? summaryCopy.met
				: summaryCopy.stuck;

	function publishChecks(next: GoalDetails) {
		details = next;
		const facts = mockSessionGoal();
		expect(facts?.goal).toBeDefined();
		if (!facts?.goal) return;
		setSessionGoalForSetup(mockSession.id, {
			...facts,
			goal: {
				...facts.goal,
				iterations: next.checks.length,
				lastReason: next.checks.at(-1)?.reason ?? undefined,
			},
		});
	}

	return {
		args: {
			width: desktop ? "full" : 393,
			island: !desktop,
			height: 852,
			getGoalDetails: read,
			generateGoalSummary: generate,
		},
		tags: ["viewport-capture"],
		parameters: {
			...quietTierA11y,
			docs: { story: { inline: false } },
		},
		beforeEach: () => {
			const cleanup = setupGoal(met ? "met" : paused ? "paused" : "not_yet");
			read.mockClear();
			generate.mockReset();
			sessionViewState.compact = !desktop;
			const lastAt =
				state === "StuckStillCurrent" ||
				state === "PausedWhileStuck" ||
				state === "StuckUpdating"
					? 28
					: currentAt;
			details = {
				setAt: summarySetAt,
				judgeModel: "Sonnet 5",
				turnCount: count + 1,
				metAt: met ? summaryAt(46) : null,
				summaryEnabled: state !== "SummariesOff",
				summary:
					missing || !count
						? null
						: {
								text,
								generatedAt: summaryAt(currentAt),
								stale,
							},
				checks: Array.from({ length: count }, (_, index) => ({
					iteration: index + 1,
					turnIndex: index + 1,
					at: summaryAt(
						index < 196
							? (lastAt * (index + 1)) / Math.min(count, 196)
							: 26 + ((lastAt - 26) * (index - 195)) / (count - 196),
					),
					reason:
						state === "Pursuing" || state === "Paused"
							? summaryCopy.pursuing
							: summaryLatestReason,
				})),
				tokensSinceStart:
					state === "Pursuing" || state === "Paused"
						? 61_000
						: met
							? 1_380_000
							: count >= 208
								? 1_310_000
								: count
									? 1_240_000
									: 0,
			};
			if (
				state === "StuckUpdating" ||
				state === "SummaryFailed" ||
				state === "StuckStillCurrent"
			) {
				details = {
					...details,
					summary: {
						text: summaryCopy.stuck,
						generatedAt: summaryAt(26),
						stale,
					},
					checks: details.checks.map((check, index) => ({
						...check,
						at:
							index < 196
								? summaryAt((26 * (index + 1)) / 196)
								: summaryAt(27 + (index - 196) / Math.max(1, count - 197)),
					})),
				};
			}
			generated = { text, generatedAt: summaryAt(currentAt), stale: false };
			generate.mockImplementation(
				state === "StuckSummarising" || state === "StuckUpdating"
					? () => new Promise<GoalSummary>(() => {})
					: state === "SummaryFailed"
						? () => Promise.reject(new Error("Summary service unavailable"))
						: async () => generated,
			);
			const facts: SessionGoalChangedPayload = {
				sessionId: mockSession.id,
				...(met
					? {
							goal: null,
							ended: "met" as const,
							endedAt: summaryAt(46),
							endedGoal: {
								condition: summaryCondition,
								iterations: count,
								setAt: summarySetAt,
								tokensAtStart: 0,
								lastReason: summaryCopy.met,
							},
						}
					: {
							goal: {
								condition: summaryCondition,
								iterations: count,
								setAt: summarySetAt,
								tokensAtStart: 0,
								...(state === "NoChecksYet"
									? {}
									: { lastReason: details.checks.at(-1)?.reason ?? undefined }),
							},
							...(paused
								? { pausedReason: "Waiting for the blocker to be fixed" }
								: {}),
						}),
			};
			seedSessions([
				{
					...mockSession,
					goalState: facts,
					title: "Finish 16c8 and tidy up",
					...(state === "Pursuing" || state === "NoChecksYet"
						? { status: "busy", activity: WORKING_ACTIVITY }
						: { status: "idle" }),
					...(stuck
						? {
								goalStuck: {
									since: summaryAt(2),
									lastAt: summaryAt(lastAt),
									count: count - 3,
								},
							}
						: {}),
				},
			]);
			sessionState.now = summaryAt(
				state === "StuckStillCurrent" ? 27 : stuck && !paused ? 25 : currentAt,
			);
			goalDetails.open = true;
			return cleanup;
		},
		play: async ({ canvasElement }) => {
			const canvas = within(canvasElement);
			const card = await canvas.findByTestId("goal-details");
			const panel = within(card);
			await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
			await waitFor(() =>
				expect(panel.getByTestId("goal-details-meta")).toHaveTextContent(
					"Sonnet 5 judges",
				),
			);
			const label = met
				? "Goal met"
				: paused
					? "Paused"
					: stuck
						? "Stuck"
						: "Pursuing";
			await expect(
				canvas.getByTestId("session-goal-subtitle"),
			).toHaveTextContent(`${label} · ${summaryCondition}`);
			await expect(panel.getByTestId("goal-details-summary")).toHaveAttribute(
				"aria-live",
				"polite",
			);
			await expect(
				panel.getByTestId("goal-details-history-toggle"),
			).toHaveAttribute("aria-expanded", "false");
			await expect(panel.queryByTestId("goal-details-history")).toBeNull();
			if (stuck) {
				await expect(panel.getByTestId("goal-details-stuck")).toHaveTextContent(
					paused
						? "Paused after 26 minutes stuck"
						: `Stuck for ${state === "StuckStillCurrent" || state === "StuckUpdating" ? 26 : 24} minutes`,
				);
				await expect(panel.getByTestId("goal-details-stuck")).toHaveTextContent(
					paused
						? "Checks stopped after 205 found the same blocker. Resume once it is fixed."
						: `${count - 3} checks in a row found the same blocker.`,
				);
			} else await expect(panel.queryByTestId("goal-details-stuck")).toBeNull();
			if (state === "StuckSummarising") {
				await expect(
					panel.getByTestId("goal-details-summary-label"),
				).toHaveTextContent("Summarising 196 checks");
				await expect(
					panel.getByTestId("goal-details-summary-skeleton").children,
				).toHaveLength(3);
			} else if (state === "StuckUpdating") {
				await expect(
					panel.getByTestId("goal-details-summary-label"),
				).toHaveTextContent("Updating · 3 new checks");
				await expect(
					panel.getByTestId("goal-details-summary-body"),
				).toHaveTextContent(summaryCopy.stuck);
			} else if (state === "SummaryFailed") {
				await waitFor(() =>
					expect(
						panel.getByTestId("goal-details-summary-label"),
					).toHaveTextContent("Couldn't summarise · Retry"),
				);
				await expect(
					panel.getByTestId("goal-details-summary-body"),
				).toHaveTextContent(summaryCopy.stuck);
				await userEvent.click(panel.getByRole("button", { name: "Retry" }));
				await waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
				await waitFor(() =>
					expect(panel.getByTestId("goal-details-retry")).toBeVisible(),
				);
				await expect(
					panel.getByTestId("goal-details-summary-body"),
				).toHaveTextContent(summaryCopy.stuck);
			} else if (state === "NoChecksYet") {
				await expect(panel.queryByRole("heading", { level: 3 })).toBeNull();
				await expect(generate).not.toHaveBeenCalled();
				const empty = details;
				publishChecks({
					...details,
					checks: [
						{
							iteration: 1,
							turnIndex: 1,
							at: summaryAt(3),
							reason: summaryCopy.pursuing,
						},
					],
				});
				await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
				await waitFor(() =>
					expect(panel.getByTestId("goal-details-update")).toHaveTextContent(
						"New check · Update",
					),
				);
				await expect(generate).not.toHaveBeenCalled();
				await userEvent.click(panel.getByTestId("goal-details-update"));
				await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
				await expect(
					panel.getByTestId("goal-details-summary-body"),
				).toHaveTextContent(summaryCopy.pursuing);
				publishChecks(empty);
				await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
				await waitFor(() =>
					expect(panel.queryByRole("heading", { level: 3 })).toBeNull(),
				);
			} else {
				await expect(
					panel.getByRole("heading", { level: 3 }),
				).toHaveTextContent(
					state === "SummariesOff"
						? "Latest check"
						: met
							? "How it ended"
							: "Where it stands",
				);
				await expect(
					panel.getByTestId("goal-details-summary-body"),
				).toHaveTextContent(
					state === "SummariesOff" ? summaryLatestReason : text,
				);
				if (state === "StuckStillCurrent")
					await expect(
						panel.getByTestId("goal-details-summary-label"),
					).toHaveTextContent("Summary · 11:21 AM · still current");
			}
			if (state === "StuckNewCheckWhileOpen") {
				await expect(generate).not.toHaveBeenCalled();
				let finishRead: ((value: GoalDetails) => void) | undefined;
				read.mockImplementationOnce(
					() =>
						new Promise<GoalDetails>((resolve) => {
							finishRead = resolve;
						}),
				);
				const next = {
					...details,
					summary: {
						text: summaryCopy.stuck,
						generatedAt: summaryAt(26),
						stale: true,
					},
					checks: [
						...details.checks,
						{
							iteration: 197,
							turnIndex: 197,
							at: summaryAt(27),
							reason: "Both processes have stopped; cleanup can proceed.",
						},
					],
				};
				publishChecks(next);
				await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
				await expect(
					panel.getByTestId("goal-details-summary-body"),
				).toHaveTextContent(summaryCopy.stuck);
				await expect(panel.queryByText("Loading goal details…")).toBeNull();
				finishRead?.(next);
				await waitFor(() =>
					expect(panel.getByTestId("goal-details-update")).toHaveTextContent(
						"New check · Update",
					),
				);
				await expect(generate).not.toHaveBeenCalled();
				generated = {
					text: summaryCopy.stuck,
					generatedAt: summaryAt(27),
					stale: false,
				};
				let finishGeneration: ((value: GoalSummary) => void) | undefined;
				generate.mockImplementationOnce(
					() =>
						new Promise<GoalSummary>((resolve) => {
							finishGeneration = resolve;
						}),
				);
				await userEvent.click(
					panel.getByRole("button", { name: "New check · Update" }),
				);
				await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
				const newer = {
					...next,
					summary: {
						text: summaryCopy.stuck,
						generatedAt: generated.generatedAt,
						stale: true,
					},
					checks: [
						...next.checks,
						{
							iteration: 198,
							turnIndex: 198,
							at: summaryAt(28),
							reason: "effect4 is removed; mainbase cleanup is next.",
						},
					],
				};
				publishChecks(newer);
				await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
				await tick();
				finishGeneration?.(generated);
				// A refetch can invalidate this same generation before its response arrives.
				await waitFor(() =>
					expect(panel.getByTestId("goal-details-update")).toHaveTextContent(
						"New check · Update",
					),
				);
				// Leave a new, unrequested update visible in the baseline.
				publishChecks({
					...newer,
					summary: { ...newer.summary, generatedAt: summaryAt(28) },
					checks: [
						...newer.checks,
						{
							iteration: 199,
							turnIndex: 199,
							at: summaryAt(29),
							reason: "mainbase is ready for removal.",
						},
					],
				});
				await waitFor(() =>
					expect(panel.getByTestId("goal-details-update")).toHaveTextContent(
						"New check · Update",
					),
				);
				await expect(generate).toHaveBeenCalledTimes(1);
			} else if (state !== "NoChecksYet" && state !== "SummaryFailed") {
				await expect(generate).toHaveBeenCalledTimes(missing || stale ? 1 : 0);
				if (missing || stale)
					await expect(generate).toHaveBeenCalledWith({
						sessionId: mockSession.id,
					});
			}
			if (state === "Pursuing" || state === "StuckStillCurrent") {
				await userEvent.keyboard("{Escape}");
				await waitFor(() =>
					expect(canvas.queryByTestId("goal-details")).toBeNull(),
				);
				await expect(canvas.getByTestId("session-goal-subtitle")).toHaveFocus();
				await waitFor(() =>
					expect(
						getComputedStyle(canvas.getByTestId("session-goal-subtitle"))
							.pointerEvents,
					).toBe("auto"),
				);
				await userEvent.click(canvas.getByTestId("session-goal-subtitle"));
				await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
				await expect(generate).not.toHaveBeenCalled();
			}
		},
	};
}

export const PhoneGoalSummaryPursuing = goalSummaryStory("Pursuing");
export const PhoneGoalSummaryStuckSummarising =
	goalSummaryStory("StuckSummarising");
export const PhoneGoalSummaryStuckReady = goalSummaryStory("StuckReady");
export const PhoneGoalSummaryStuckStillCurrent =
	goalSummaryStory("StuckStillCurrent");
export const PhoneGoalSummaryStuckUpdating = goalSummaryStory("StuckUpdating");
export const PhoneGoalSummaryStuckNewCheckWhileOpen = goalSummaryStory(
	"StuckNewCheckWhileOpen",
);
export const PhoneGoalSummaryPausedWhileStuck =
	goalSummaryStory("PausedWhileStuck");
export const PhoneGoalSummaryPaused = goalSummaryStory("Paused");
export const PhoneGoalSummaryGoalMet = goalSummaryStory("GoalMet");
export const PhoneGoalSummaryFailed = goalSummaryStory("SummaryFailed");
export const PhoneGoalSummarySummariesOff = goalSummaryStory("SummariesOff");
export const PhoneGoalSummaryNoChecksYet = goalSummaryStory("NoChecksYet");

export const DesktopGoalSummaryPursuing = goalSummaryStory("Pursuing", true);
export const DesktopGoalSummaryStuckSummarising = goalSummaryStory(
	"StuckSummarising",
	true,
);
export const DesktopGoalSummaryStuckReady = goalSummaryStory(
	"StuckReady",
	true,
);
export const DesktopGoalSummaryStuckStillCurrent = goalSummaryStory(
	"StuckStillCurrent",
	true,
);
export const DesktopGoalSummaryStuckUpdating = goalSummaryStory(
	"StuckUpdating",
	true,
);
export const DesktopGoalSummaryStuckNewCheckWhileOpen = goalSummaryStory(
	"StuckNewCheckWhileOpen",
	true,
);
export const DesktopGoalSummaryPausedWhileStuck = goalSummaryStory(
	"PausedWhileStuck",
	true,
);
export const DesktopGoalSummaryPaused = goalSummaryStory("Paused", true);
export const DesktopGoalSummaryGoalMet = goalSummaryStory("GoalMet", true);
export const DesktopGoalSummaryFailed = goalSummaryStory("SummaryFailed", true);
export const DesktopGoalSummarySummariesOff = goalSummaryStory(
	"SummariesOff",
	true,
);
export const DesktopGoalSummaryNoChecksYet = goalSummaryStory(
	"NoChecksYet",
	true,
);

export const PhoneGoalSummaryPursuingLight: Story = {
	...PhoneGoalSummaryPursuing,
	globals: { theme: "light" },
};
export const PhoneGoalSummaryStuckSummarisingLight: Story = {
	...PhoneGoalSummaryStuckSummarising,
	globals: { theme: "light" },
};
export const PhoneGoalSummaryStuckReadyLight: Story = {
	...PhoneGoalSummaryStuckReady,
	globals: { theme: "light" },
};
export const PhoneGoalSummaryStuckStillCurrentLight: Story = {
	...PhoneGoalSummaryStuckStillCurrent,
	globals: { theme: "light" },
};
export const PhoneGoalSummaryStuckUpdatingLight: Story = {
	...PhoneGoalSummaryStuckUpdating,
	globals: { theme: "light" },
};
export const PhoneGoalSummaryStuckNewCheckWhileOpenLight: Story = {
	...PhoneGoalSummaryStuckNewCheckWhileOpen,
	globals: { theme: "light" },
};
export const PhoneGoalSummaryPausedWhileStuckLight: Story = {
	...PhoneGoalSummaryPausedWhileStuck,
	globals: { theme: "light" },
};
export const PhoneGoalSummaryPausedLight: Story = {
	...PhoneGoalSummaryPaused,
	globals: { theme: "light" },
};
export const PhoneGoalSummaryGoalMetLight: Story = {
	...PhoneGoalSummaryGoalMet,
	globals: { theme: "light" },
};
export const PhoneGoalSummaryFailedLight: Story = {
	...PhoneGoalSummaryFailed,
	globals: { theme: "light" },
};
export const PhoneGoalSummarySummariesOffLight: Story = {
	...PhoneGoalSummarySummariesOff,
	globals: { theme: "light" },
};
export const PhoneGoalSummaryNoChecksYetLight: Story = {
	...PhoneGoalSummaryNoChecksYet,
	globals: { theme: "light" },
};

export const DesktopGoalSummaryPursuingLight: Story = {
	...DesktopGoalSummaryPursuing,
	globals: { theme: "light" },
};
export const DesktopGoalSummaryStuckSummarisingLight: Story = {
	...DesktopGoalSummaryStuckSummarising,
	globals: { theme: "light" },
};
export const DesktopGoalSummaryStuckReadyLight: Story = {
	...DesktopGoalSummaryStuckReady,
	globals: { theme: "light" },
};
export const DesktopGoalSummaryStuckStillCurrentLight: Story = {
	...DesktopGoalSummaryStuckStillCurrent,
	globals: { theme: "light" },
};
export const DesktopGoalSummaryStuckUpdatingLight: Story = {
	...DesktopGoalSummaryStuckUpdating,
	globals: { theme: "light" },
};
export const DesktopGoalSummaryStuckNewCheckWhileOpenLight: Story = {
	...DesktopGoalSummaryStuckNewCheckWhileOpen,
	globals: { theme: "light" },
};
export const DesktopGoalSummaryPausedWhileStuckLight: Story = {
	...DesktopGoalSummaryPausedWhileStuck,
	globals: { theme: "light" },
};
export const DesktopGoalSummaryPausedLight: Story = {
	...DesktopGoalSummaryPaused,
	globals: { theme: "light" },
};
export const DesktopGoalSummaryGoalMetLight: Story = {
	...DesktopGoalSummaryGoalMet,
	globals: { theme: "light" },
};
export const DesktopGoalSummaryFailedLight: Story = {
	...DesktopGoalSummaryFailed,
	globals: { theme: "light" },
};
export const DesktopGoalSummarySummariesOffLight: Story = {
	...DesktopGoalSummarySummariesOff,
	globals: { theme: "light" },
};
export const DesktopGoalSummaryNoChecksYetLight: Story = {
	...DesktopGoalSummaryNoChecksYet,
	globals: { theme: "light" },
};
