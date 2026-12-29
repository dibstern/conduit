import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { DEFAULT_CATEGORY_SET } from "../../../contracts/category-set.js";
import { DEFAULT_MESSAGE_SURFACING_SETTINGS } from "../../../contracts/message-surfacing.js";
import type { RootTaskRun } from "../../../contracts/root-tasks.js";
import { Utf8Bytes } from "../../../contracts/tool-wire.js";
import { sessionViewState } from "../../stores/session-view.svelte.js";
import { connectedSocket, failRpc } from "../../stories/sockets.js";
import { expandTurn, showTurnStop } from "../../stories/turn-controls.js";
import { turnFixtureMessages } from "../../stories/turn-fixtures.js";
import { setupTurnStory } from "../../stories/turn-setup.js";
import type { ChatMessage, ToolMessage } from "../../types.js";
import { turnTasks } from "../../utils/turn-tasks.js";
import {
	type ActivityPart,
	type CompactionPart,
	segmentTurns,
	type Turn,
	turnLog,
} from "../../utils/turns.js";
import TurnActivity from "./TurnActivity.svelte";

const EMPTY_SEGMENT: Turn["segments"][number] = { activity: [], reply: [] };
const EMPTY_TURN: Turn = {
	id: "empty",
	segments: [EMPTY_SEGMENT],
	preface: [],
	notices: [],
	live: false,
};

function fixtureTurn(index: number, processing: boolean): Turn {
	return segmentTurns(turnFixtureMessages, processing)[index] ?? EMPTY_TURN;
}

/** Long finished turn: narration, reads, edits, a failing then passing test run, a subagent. */
const settled = fixtureTurn(1, false);
const [settledSegment = EMPTY_SEGMENT] = settled.segments;
/** Same session mid-flight: an edit still running, no result yet. */
const live = fixtureTurn(2, true);
const [liveSegment = EMPTY_SEGMENT] = live.segments;

const meta = {
	title: "Chat/Turn Activity",
	component: TurnActivity,
	parameters: { layout: "padded" },
	args: { providerId: "claude", sessionId: "turn-activity-story" },
	beforeEach: ({ args }) =>
		setupTurnStory({
			turn: args["turn"],
			sessionId: args["sessionId"],
			surfacing: args["surfacing"],
		}),
} satisfies Meta<typeof TurnActivity>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Counts and duration stay in the head; opening exposes the bill in the footer. */
export const Settled: Story = {
	args: { turn: settled, segment: settledSegment, final: true },
	play: async ({ canvasElement }) => {
		const parts = settledSegment.activity;
		const paints = [
			[
				parts.find((part) => part.type === "tool" && part.name === "Edit"),
				"--color-seg-edit",
			],
			[
				parts.find((part) => part.type === "tool" && part.status === "error"),
				"--color-seg-fail",
			],
			[
				parts.find((part) => part.type === "tool" && part.name === "Read"),
				"--color-act-explore",
			],
			[parts.find((part) => part.type === "thinking"), "--color-act-thinking"],
		] as const;
		for (const [part, token] of paints) {
			if (!part) throw new Error(`Missing fixture for ${token}`);
			const segment = canvasElement.querySelector(
				`[data-step-id="${part.uuid}"]`,
			);
			if (!segment) throw new Error(`Missing segment ${part.uuid}`);
			const style = getComputedStyle(segment);
			const expected = new Option().style;
			expected.backgroundColor = style.getPropertyValue(token);
			await expect(expected.backgroundColor).not.toBe("");
			await expect(style.backgroundColor).toBe(expected.backgroundColor);
			await expect(style.opacity).toBe("1");
			await expect(segment.getBoundingClientRect().height).toBe(4);
		}
	},
};

export const SettledLight: Story = { ...Settled, globals: { theme: "light" } };

export const Expanded: Story = {
	...Settled,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const toggle = canvas.getByRole("button", {
			name: /^(Expand|Collapse) turn$/,
		});
		if (toggle.getAttribute("aria-expanded") !== "true")
			await userEvent.click(toggle);
		// A synthetic click leaves a focus ring and its tooltip; the baseline is the resting state.
		toggle.blur();
		await expect(
			canvasElement.querySelector('[data-testid="turn-show-bar"] .turn-meta'),
		).toBeVisible();
		const colours = new Set<string>();
		for (const part of settledSegment.activity) {
			if (part.type === "system") continue;
			const segment = canvasElement.querySelector(
				`[data-step-id="${part.uuid}"]`,
			);
			const icon = canvasElement.querySelector(
				`[data-part="${part.uuid}"] button > span:first-child`,
			);
			if (!segment || !icon)
				throw new Error(`Missing activity paint for ${part.uuid}`);
			const colour = getComputedStyle(segment).backgroundColor;
			await expect(getComputedStyle(icon).color).toBe(colour);
			colours.add(colour);
		}
		await expect(colours.size).toBeGreaterThanOrEqual(6);
	},
};

export const ExpandedLight: Story = {
	...Expanded,
	globals: { theme: "light" },
};

/** Elapsed time counts up and the strip grows. Jev-off turns start collapsed; JevOffLive shows the open ticker. */
export const Live: Story = {
	args: { turn: live, segment: liveSegment, final: true },
	play: async ({ canvasElement }) => {
		await expect(
			within(canvasElement)
				.getByTestId("turn-live-head")
				.querySelector('[data-flow-glyph="running"]'),
		).toBeVisible();
	},
};

export const LiveLight: Story = { ...Live, globals: { theme: "light" } };

/** A long wake label truncates inside a narrow head instead of widening the page. */
export const LiveWokenNarrow: Story = {
	args: {
		...Live.args,
		runLabel: { kind: "woken", task: "Review browser ticket for the composer" },
	},
	play: async ({ canvasElement }) => {
		canvasElement.style.width = "280px";
		const head = within(canvasElement).getByTestId("turn-live-head");
		await expect(head).toHaveTextContent(/woken by Review browser ticket/);
		await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
			canvasElement.clientWidth,
		);
		const elapsed = within(head).getByTestId("turn-live-elapsed");
		await expect(elapsed.getBoundingClientRect().right).toBeLessThanOrEqual(
			head.getBoundingClientRect().right,
		);
	},
};

const liveFourSteps: Turn = {
	...live,
	segments: [{ ...liveSegment, activity: liveSegment.activity.slice(-4) }],
};

/** One hidden step reads in the singular, on the control and the log's name. */
export const LiveOneEarlierStep: Story = {
	args: {
		turn: liveFourSteps,
		segment: liveFourSteps.segments[0] ?? EMPTY_SEGMENT,
		final: true,
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expandTurn(canvasElement);
		await expect(
			canvas.getByRole("button", { name: "+ 1 earlier step" }),
		).toBeVisible();
		await expect(
			canvas.getByRole("region", { name: "Turn log, 4 steps" }),
		).toBeVisible();
	},
};

/** Summary generation is supplied by its owner; the phone row has the agreed copy. */
export const SummaryRow: Story = {
	args: {
		turn: live,
		segment: liveSegment,
		final: true,
		onsummarize: fn(),
	},
	play: async ({ canvasElement, args }) => {
		// Jev-off turns start collapsed (xdyjq.8), and the phone row lives in the open turn.
		await expandTurn(canvasElement);
		const button = within(canvasElement).getByRole("button", {
			name: "✦ Summary",
		});
		await expect(button).toBeVisible();
		await userEvent.click(button);
		await expect(args["onsummarize"]).toHaveBeenCalledOnce();
		button.blur();
	},
};

export const SummaryRowLight: Story = {
	...SummaryRow,
	globals: { theme: "light" },
};

/** A short turn — few steps, so segments stay legible at minimum width. */
export const Short: Story = {
	args: {
		turn: settled,
		segment: {
			...settledSegment,
			activity: settledSegment.activity.slice(0, 3),
		},
		final: true,
	},
};

/** No usage reported, so cost, tokens and the context gauge are absent rather than zeroed. */
const billless: Turn = {
	...settled,
	segments: settled.segments.map((segment) =>
		segment.end?.type === "result"
			? { ...segment, end: { type: "result", uuid: segment.end.uuid } }
			: segment,
	),
};
const [billlessSegment = EMPTY_SEGMENT] = billless.segments;
export const NoBill: Story = {
	args: { turn: billless, segment: billlessSegment, final: true },
};

const handBackMessages = [
	{ type: "user", uuid: "handback-user", text: "Help me choose a target." },
	{
		type: "tool",
		uuid: "handback-context",
		id: "handback-context",
		name: "Read",
		input: { tool: "Read", filePath: "package.json" },
		status: "completed",
	},
	{
		type: "assistant",
		uuid: "handback-question-text",
		rawText: "Which environment should I target?",
		html: "<p>Which environment should I target?</p>",
		finalized: true,
	},
	{
		type: "tool",
		uuid: "handback-question",
		id: "handback-question",
		name: "AskUserQuestion",
		input: {
			questions: [
				{
					header: "Environment",
					question: "Which environment should I target?",
					options: [
						{ label: "Staging", description: "Use the staging project." },
						{ label: "Production", description: "Use the production project." },
					],
				},
			],
		},
		status: "completed",
		result: "Staging",
	},
	{
		type: "tool",
		uuid: "handback-read",
		id: "handback-read",
		name: "Read",
		input: { tool: "Read", filePath: "deploy/staging.json" },
		status: "completed",
	},
	{
		type: "assistant",
		uuid: "handback-reply",
		rawText: "Staging is configured and ready.",
		html: "<p>Staging is configured and ready.</p>",
		finalized: true,
	},
] satisfies ChatMessage[];
const [handBack = EMPTY_TURN] = segmentTurns(handBackMessages, false);
const handBackLog = turnLog(handBack);

/** Both sides of a question share one head, strip and log. */
export const HandBack: Story = {
	args: {
		turn: handBack,
		segment: handBackLog.segment,
		entries: handBackLog.entries,
		final: true,
	},
};

/** A question is answered in the dock, so the Q&A tab only holds plan approvals. */
const planMessages = handBackMessages.map((message) =>
	message.uuid === "handback-question"
		? {
				type: "tool" as const,
				uuid: "handback-plan",
				id: "handback-plan",
				name: "ExitPlanMode",
				input: {
					plan: "1. Point the deploy at staging.\n2. Check the config loads.",
				},
				status: "completed" as const,
				result: "Plan approved",
			}
		: message,
) satisfies ChatMessage[];
const [planTurn = EMPTY_TURN] = segmentTurns(planMessages, false);
const planLog = turnLog(planTurn);
const planArgs = {
	turn: planTurn,
	segment: planLog.segment,
	entries: planLog.entries,
	final: true,
};

export const HandBackExpanded: Story = {
	args: planArgs,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(
			canvas.getByRole("button", { name: "Expand turn", expanded: false }),
		);
		await userEvent.click(canvas.getByTestId("turn-hand-back-row"));
		await expect(
			within(canvas.getByRole("region", { name: "Turn Q&A" })).getByText(
				"Point the deploy at staging.",
			),
		).toBeVisible();
	},
};

export const HandBackQa: Story = {
	args: planArgs,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(
			canvas.getByRole("button", { name: "Expand turn", expanded: false }),
		);
		await showTurnStop(canvasElement, "qa");
		await expect(
			canvas.getByRole("region", { name: "Turn Q&A" }),
		).toHaveTextContent("Plan approved");
	},
};

export const HandBackQaLight: Story = {
	...HandBackQa,
	globals: { theme: "light" },
};

const truncatedMessages = [
	{ type: "user", uuid: "truncated-user", text: "Run the test suite." },
	{
		type: "tool",
		uuid: "truncated-read",
		id: "truncated-read",
		name: "Read",
		input: { tool: "Read", filePath: "package.json" },
		status: "completed",
	},
	{
		type: "tool",
		uuid: "truncated-test",
		id: "truncated-test",
		name: "Bash",
		input: { tool: "Bash", command: "pnpm test:unit" },
		status: "completed",
		result:
			" ✓ test/unit/utils/turns.test.ts (42 tests) 31ms\n ✓ test/unit/stores/chat.test.ts (118 tests) 204ms\n ✓ test/unit/persistence/projectors.test.ts (87 tests) 412ms",
		preview: { resultBytes: Utf8Bytes.make(131_993) },
	},
	{
		type: "assistant",
		uuid: "truncated-reply",
		rawText: "All tests pass.",
		html: "<p>All tests pass.</p>",
		finalized: true,
	},
] satisfies ChatMessage[];
const [truncated = EMPTY_TURN] = segmentTurns(truncatedMessages, false);
const [truncatedSegment = EMPTY_SEGMENT] = truncated.segments;

/**
 * Expanding a previewed output loads the rest at once. The shown session's
 * project now names where to load it from (m379.5), so the read fails here to
 * show the failure and its retry in the log row.
 */
export const PreviewedOutputRetry: Story = {
	args: { turn: truncated, segment: truncatedSegment, final: true },
	beforeEach: () => {
		const restoreSocket = connectedSocket();
		const restoreRpc = failRpc("GetToolDetails");
		return () => {
			restoreRpc();
			restoreSocket();
		};
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const toggle = canvas.getByRole("button", {
			name: "Expand turn",
			expanded: false,
		});
		await userEvent.click(toggle);
		toggle.blur();
		// The strip labels its steps too, but only the log row shows the subject as text.
		const subject = canvas.getByText("pnpm test:unit");
		await userEvent.click(subject);
		subject.closest("button")?.blur();
		await expect(
			await canvas.findByRole("button", { name: "Retry" }),
		).toBeVisible();
	},
};

function compaction(
	uuid: string,
	at: ActivityPart,
	preTokens: number,
	postTokens: number,
): CompactionPart {
	return {
		type: "system",
		uuid,
		text: "Context compacted",
		variant: "info",
		compaction: "completed",
		preTokens,
		postTokens,
		// Stamped where the next step starts, so the step before it ends there.
		...(at.createdAt !== undefined ? { createdAt: at.createdAt } : {}),
	};
}

/** The settled turn with a compaction spliced in before each given step. */
function compacted(...at: number[]): Turn {
	const [segment = EMPTY_SEGMENT] = settled.segments;
	const activity = segment.activity.flatMap((part, i) => {
		const n = at.indexOf(i);
		return n === -1
			? [part]
			: [
					compaction(`compaction-${n}`, part, 182_400 - n * 20_000, 41_800),
					part,
				];
	});
	return {
		...settled,
		segments: [{ ...segment, activity }, ...settled.segments.slice(1)],
	};
}

const once = compacted(5);
const twice = compacted(3, 8);
const [onceSegment = EMPTY_SEGMENT] = once.segments;
const [twiceSegment = EMPTY_SEGMENT] = twice.segments;

/** Clicks the turn head open unless it already is, returning the head. */
async function openTurn(canvasElement: HTMLElement): Promise<HTMLElement> {
	const head = within(canvasElement).getByRole("button", {
		name: /^(Expand|Collapse) turn$/,
	});
	if (head.getAttribute("aria-expanded") !== "true")
		await userEvent.click(head);
	return head;
}

async function expand(canvasElement: HTMLElement) {
	const toggle = await openTurn(canvasElement);
	// A synthetic click leaves a focus ring; the baseline is the resting state.
	toggle.blur();
	await expect(
		within(canvasElement).getAllByText("Compacted context")[0],
	).toBeVisible();
}

/** A fixed-width seam cuts the strip, and the header discloses the compaction. */
export const Compacted: Story = {
	args: { turn: once, segment: onceSegment, final: true },
};

/** Expanded, the seam is a rule across the log carrying the tokens saved. */
export const CompactedExpanded: Story = {
	args: { turn: once, segment: onceSegment, final: true },
	play: ({ canvasElement }) => expand(canvasElement),
};

/** Each compaction keeps its place, in order, and the marker counts them. */
export const CompactedTwice: Story = {
	args: { turn: twice, segment: twiceSegment, final: true },
	play: ({ canvasElement }) => expand(canvasElement),
};

/** A completed Skill call stamped where `next` starts, taking 40ms. */
function skillCall(i: number, name: string, next: ActivityPart): ToolMessage {
	return {
		type: "tool",
		uuid: `skill-${i}`,
		id: `skill-${i}`,
		name: "Skill",
		input: { tool: "Skill", name },
		status: "completed",
		result: `Launching skill: ${name}`,
		...(next.createdAt !== undefined
			? { createdAt: next.createdAt, endedAt: next.createdAt + 40 }
			: {}),
	};
}

/** A turn with a Skill call spliced in before each named step, stamped where that step starts. */
function withSkills(turn: Turn, skills: Record<number, string>): Turn {
	const [segment = EMPTY_SEGMENT] = turn.segments;
	const activity = segment.activity.flatMap((part, i): ActivityPart[] => {
		const name = skills[i];
		return name === undefined ? [part] : [skillCall(i, name, part), part];
	});
	return {
		...turn,
		segments: [{ ...segment, activity }, ...turn.segments.slice(1)],
	};
}

const skilled = withSkills(settled, {
	0: "systematic-debugging",
	7: "test-driven-development",
});
const skilledLive = withSkills(live, {
	0: "brainstorming",
	3: "writing-plans",
});
const [skilledSegment = EMPTY_SEGMENT] = skilled.segments;
const [skilledLiveSegment = EMPTY_SEGMENT] = skilledLive.segments;

async function showEarlierSteps(canvasElement: HTMLElement) {
	const earlier = within(canvasElement).queryByRole("button", {
		name: /^\+ \d+ earlier steps?$/,
	});
	if (earlier) await userEvent.click(earlier);
}

/** Both skill rows show, each with its 40ms load in the time column. */
async function expectSkillRows(canvasElement: HTMLElement) {
	const rows = within(canvasElement).getAllByRole("button", {
		name: /^Skill /,
	});
	await expect(rows).toHaveLength(2);
	for (const row of rows) {
		await expect(row).toBeVisible();
		await expect(row.querySelector("time")).toHaveTextContent("40ms");
	}
}

async function showSkillEvents(canvasElement: HTMLElement) {
	const canvas = within(canvasElement);
	await expandTurn(canvasElement);
	await showTurnStop(canvasElement, "log");
	await showEarlierSteps(canvasElement);
	(document.activeElement as HTMLElement | null)?.blur();
	await expectSkillRows(canvasElement);
	await expect(
		canvas.queryByRole("button", { name: /^\d+ skills?$/ }),
	).not.toBeInTheDocument();
	await expect(
		canvas.queryByRole("list", { name: "Skills in this turn" }),
	).not.toBeInTheDocument();
}

/** The head counts skills without a separate picker. */
export const Skills: Story = {
	args: { turn: skilled, segment: skilledSegment, final: true },
};

/** Skills sit among the other steps, with their loading time in the time column. */
export const SkillsOpen: Story = {
	args: { turn: skilled, segment: skilledSegment, final: true },
	play: ({ canvasElement }) => showSkillEvents(canvasElement),
};

/** A live turn keeps both skill events in the full log. */
export const SkillsLive: Story = {
	args: { turn: skilledLive, segment: skilledLiveSegment, final: true },
	play: ({ canvasElement }) => showSkillEvents(canvasElement),
};

const skillSurfacing = {
	status: {
		...DEFAULT_MESSAGE_SURFACING_SETTINGS,
		enabled: true,
		active: true,
		summariesEnabled: false,
		key: { source: "stored" as const, rejected: false },
	},
	categorySet: DEFAULT_CATEGORY_SET,
};

export const SkillsJev: Story = {
	...SkillsOpen,
	args: { ...SkillsOpen.args, surfacing: skillSurfacing },
	play: async ({ canvasElement }) => {
		await showSkillEvents(canvasElement);
		// Full log lists every message, unjudged ones included, so it is never empty.
		await expect(
			within(canvasElement).queryByText(/^Nothing at /),
		).not.toBeInTheDocument();
	},
};

export const SkillsLiveJev: Story = {
	...SkillsLive,
	args: { ...SkillsLive.args, surfacing: skillSurfacing },
};

/** Live stays on Full log even when text is streaming after its latest step. */
const interimSegment = {
	...liveSegment,
	reply: [
		{
			type: "assistant" as const,
			uuid: "live-interim",
			rawText: "I am checking the final dependency.",
			html: "<p>I am checking the final dependency.</p>",
			finalized: false,
		},
	],
};
const interimTurn: Turn = { ...live, segments: [interimSegment] };

export const LiveInterim: Story = {
	args: {
		turn: interimTurn,
		segment: interimSegment,
		final: true,
		surfacing: skillSurfacing,
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const stop = canvas.queryByRole("tab", { name: /^Full log$/ });
		if (stop) await expect(stop).toHaveAttribute("aria-selected", "true");
		else
			await expect(
				canvas.getByRole("button", { name: /^Show messages$/ }),
			).toHaveTextContent("Full log");
		await expect(
			canvas.getByText("Following latest", { exact: true }),
		).toBeVisible();
		await expect(
			[
				...canvasElement.querySelectorAll<HTMLElement>(
					".step-log [data-log-part]",
				),
			].filter((node) => node.offsetHeight > 0),
		).toHaveLength(3);
	},
};

export const LiveCollapsed: Story = {
	args: { ...LiveInterim.args },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const head = canvas.getByRole("button", { name: /^Collapse turn$/ });
		await userEvent.click(head);
		// The toggle stays mounted through the collapse, so it keeps focus (o8pak).
		await expect(head).toHaveFocus();
		head.blur();
		await expect(head).toHaveAccessibleName("Expand turn");
		await expect(head).toHaveTextContent("Working");
		await expect(canvas.queryByTestId("turn-show-bar")).not.toBeInTheDocument();
		await expect(
			canvas.queryByTestId("surfacing-msg-card"),
		).not.toBeInTheDocument();
	},
};

const usageTurn = withSkills(once, { 0: "systematic-debugging", 7: "tdd" });
const [usageSegment = EMPTY_SEGMENT] = usageTurn.segments;

async function openUsage(canvasElement: HTMLElement) {
	const canvas = within(canvasElement);
	await openTurn(canvasElement);
	const usage = canvas.getByRole("tab", { name: /^Usage$/ });
	await userEvent.click(usage);
	await expect(usage).toHaveAttribute("aria-selected", "true");
	const content = within(canvas.getByRole("region", { name: "Turn usage" }));
	for (const label of [
		"Cost",
		"Tokens",
		"Context at end",
		"Skills loaded",
		"Worth a look",
	])
		await expect(content.getByText(label, { exact: true })).toBeVisible();
	await expect(content.getAllByRole("listitem").length).toBeGreaterThanOrEqual(
		2,
	);
	await expect(
		canvas.queryByTestId("surfacing-msg-card"),
	).not.toBeInTheDocument();
	usage.blur();
}

/** Usage collects the bill, skill loads, failed command and compaction. */
export const Usage: Story = {
	args: {
		turn: usageTurn,
		segment: usageSegment,
		final: true,
		surfacing: skillSurfacing,
	},
	play: ({ canvasElement }) => openUsage(canvasElement),
};

export const UsageLight: Story = { ...Usage, globals: { theme: "light" } };

export const UsageJevOff: Story = {
	...Usage,
	args: {
		...Usage.args,
		surfacing: {
			...skillSurfacing,
			status: { ...skillSurfacing.status, enabled: false, active: false },
		},
	},
};

export const UsageLive: Story = {
	...Usage,
	args: { ...Usage.args, turn: skilledLive, segment: skilledLiveSegment },
};

/** Jev-off keeps the plain head and strip at both viewport sizes. */
export const JevOffCollapsed: Story = {
	tags: ["viewport-capture"],
	args: {
		sessionId: "turn-activity-jev-off-collapsed",
		turn: settled,
		segment: settledSegment,
		final: true,
		surfacing: {
			...skillSurfacing,
			status: {
				...skillSurfacing.status,
				enabled: false,
				active: false,
				summariesEnabled: false,
			},
		},
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.getByRole("button", { name: "Expand turn" }),
		).toHaveTextContent(/reads/);
		await expect(
			canvas.getByRole("slider", { name: /Activity timeline/ }),
		).toBeVisible();
		await expect(canvas.queryByTestId("turn-show-bar")).not.toBeInTheDocument();
		await expect(
			canvas.queryByRole("region", { name: /^Turn log/ }),
		).not.toBeInTheDocument();
	},
};

export const JevOffOpen: Story = {
	...JevOffCollapsed,
	tags: ["viewport-capture"],
	args: { ...JevOffCollapsed.args, sessionId: "turn-activity-jev-off-open" },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const head = canvas.getByRole("button", { name: "Expand turn" });
		await userEvent.click(head);
		head.blur();
		await expect(
			canvas.getByRole("tab", { name: "Log", selected: true }),
		).toBeVisible();
		await expect(canvas.getByRole("tab", { name: "Usage" })).toBeVisible();
		await expect(
			canvas.getByRole("region", { name: /^Turn log/ }),
		).toBeVisible();
		await expect(
			canvas.queryByRole("button", { name: "Show messages" }),
		).not.toBeInTheDocument();
		await expect(
			canvas.queryByTestId("surfacing-msg-card"),
		).not.toBeInTheDocument();
	},
};

export const JevOffLive: Story = {
	...JevOffOpen,
	tags: ["viewport-capture"],
	args: {
		...JevOffCollapsed.args,
		sessionId: "turn-activity-jev-off-live",
		turn: live,
		segment: liveSegment,
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const head = canvas.getByRole("button", { name: "Expand turn" });
		await userEvent.click(head);
		head.blur();
		await expect(head).toHaveTextContent("Working");
		await expect(
			canvas.getByRole("tab", { name: "Log", selected: true }),
		).toBeVisible();
		await expect(
			canvas.getByRole("button", { name: /^\+ \d+ earlier steps?$/ }),
		).toBeVisible();
		await expect(
			[
				...canvasElement.querySelectorAll<HTMLElement>(
					".step-log [data-log-part]",
				),
			].filter((node) => node.offsetHeight > 0),
		).toHaveLength(3);
	},
};

/** A narrow collapsed head truncates its phrase and keeps the whole label and elapsed time. */
export const JevOffLiveNarrow: Story = {
	args: { ...JevOffLive.args, sessionId: "turn-activity-jev-off-live-narrow" },
	play: async ({ canvasElement }) => {
		// 320px left the phrase within a pixel of fitting, so Linux fonts never truncated it.
		canvasElement.style.width = "280px";
		const elapsed = within(canvasElement).getByTestId("turn-live-elapsed");
		await expect(elapsed.scrollWidth).toBeLessThanOrEqual(elapsed.clientWidth);
		const phrase = elapsed.nextElementSibling;
		const label = elapsed.previousElementSibling;
		await expect(label?.scrollWidth).toBeLessThanOrEqual(
			label?.clientWidth ?? 0,
		);
		await expect(phrase).toHaveClass("truncate");
		await expect(phrase?.scrollWidth).toBeGreaterThan(phrase?.clientWidth ?? 0);
	},
};

const runningTasks: Turn = {
	...skilled,
	segments: skilled.segments.map((segment) => ({
		...segment,
		activity: segment.activity.map((part) =>
			part.type === "tool" && part.name === "Task"
				? {
						...part,
						id: "story-agent-call",
						status: "running" as const,
						background: true as const,
					}
				: part,
		),
	})),
};

/** The run of the turn's one Task call. */
const agentRun: RootTaskRun = {
	key: { taskId: "story-agent", runId: "story-run" },
	toolCallId: "story-agent-call",
	taskType: "local_agent",
	kind: "subagent",
	class: "work",
	description: "Review the changes",
	detail: "general",
	state: "open",
	checking: false,
	paused: false,
	pausedMs: 0,
	backgrounded: true,
	ambient: false,
	openedAt: 10_000,
};
const shellRun: RootTaskRun = {
	...agentRun,
	key: { taskId: "story-shell", runId: "story-shell-run" },
	taskType: "local_bash",
	kind: "shell",
	description: "Run the checks",
	detail: "pnpm test:unit --run",
	toolCallId: "story-shell",
	openedAt: 10_001,
};

const runningTaskList = turnTasks(
	runningTasks,
	[agentRun, { ...shellRun, parent: agentRun.key }],
	Number.POSITIVE_INFINITY,
);

/** The launched agent and its nested shell keep running after their turn ends. */
export const RunningTasks: Story = {
	args: {
		turn: runningTasks,
		segment: runningTasks.segments[0] ?? EMPTY_SEGMENT,
		final: true,
		tasks: runningTaskList,
	},
	play: async ({ canvasElement }) => {
		await expandTurn(canvasElement);
		const canvas = within(canvasElement);
		// The badge counts the turn's own tasks; the nested shell runs under the agent's row.
		const badge = canvas.getByTestId("turn-tasks-badge");
		await expect(badge).toBeVisible();
		await expect(badge).toHaveTextContent("1 running");
		const dot = badge.querySelector(".task-pulse");
		await expect(dot).toBeVisible();
		if (!dot) throw new Error("Tasks badge dot is missing");
		await expect(dot.getBoundingClientRect().width).toBe(6);
		await expect(dot.getBoundingClientRect().height).toBe(6);
		const expectedAccent = new Option().style;
		expectedAccent.color =
			getComputedStyle(dot).getPropertyValue("--color-accent");
		await expect(getComputedStyle(dot).color).toBe(expectedAccent.color);
		await showTurnStop(canvasElement, "tasks");
		const row = canvas.getByTestId("turn-task");
		await expect(row).toHaveTextContent("Review the changes");
		await expect(within(row).getByTestId("turn-task-detail")).toHaveTextContent(
			"general agent",
		);
		await expect(
			within(row).getByRole("img", { name: "running" }),
		).toBeVisible();
	},
};

export const RunningTasksLight: Story = {
	...RunningTasks,
	globals: { theme: "light" },
};

/** The agent's row opens in place from the keyboard: its prompt, and the shell it started. */
export const RunningTaskOpen: Story = {
	...RunningTasks,
	play: async ({ canvasElement }) => {
		await expandTurn(canvasElement);
		const canvas = within(canvasElement);
		await showTurnStop(canvasElement, "tasks");
		const row = canvas.getByTestId("turn-task");
		within(row).getByTestId("turn-task-toggle").focus();
		await userEvent.keyboard("{Enter}");
		await expect(row).toHaveAttribute("data-open", "true");
		await expect(within(row).getByTestId("task-prompt")).toHaveTextContent(
			"Build the component...",
		);
		await expect(
			within(row).getByTestId("turn-task-nested-title"),
		).toHaveTextContent("Run the checks");
	},
};

const agentTasks = runningTaskList.groups[0]?.tasks ?? [];

/** On a phone with Jev on, the task chips wrap below the head rather than overflow Jev's chips. */
export const RunningTasksJevPhone: Story = {
	args: {
		...RunningTasks.args,
		// The ✦ summary chip needs a stored turn.
		turn: { ...runningTasks, storeId: "running-tasks-jev-phone-turn" },
		sessionId: "turn-activity-running-tasks-jev-phone",
		surfacing: {
			...skillSurfacing,
			status: { ...skillSurfacing.status, summariesEnabled: true },
		},
		// Three kinds running and three done: more than a phone head holds on one line.
		tasks: {
			...runningTaskList,
			groups: (["subagent", "shell", "workflow"] as const).map((kind) => ({
				kind,
				tasks: agentTasks,
				running: agentTasks.length,
			})),
			finished: [...agentTasks, ...agentTasks, ...agentTasks],
		},
	},
	parameters: {
		viewport: {
			options: {
				phone: {
					name: "Phone",
					styles: { width: "320px", height: "700px" },
					type: "mobile",
				},
			},
		},
	},
	globals: { viewport: { value: "phone", isRotated: false } },
	beforeEach: () => {
		sessionViewState.compact = true;
		return () => {
			sessionViewState.compact = false;
		};
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const toggle = canvas.getByTestId("surfacing-minimise-toggle");
		if (toggle.getAttribute("aria-expanded") === "true")
			await userEvent.click(toggle);
		// The pointer leaves the head, so its tooltip does not cover the chips.
		await userEvent.unhover(toggle);
		await expect(
			canvas.getByTestId("surfacing-summary-generate"),
		).toBeVisible();
		const head = (await canvas.findAllByTestId("turn-task-chip"))[0]
			?.parentElement;
		if (!head) throw new Error("Head chips are missing");
		await expect(head.scrollWidth).toBeLessThanOrEqual(head.clientWidth);
	},
};

const finishedShell: ToolMessage = {
	type: "tool",
	uuid: "story-shell",
	id: "story-shell",
	name: "Bash",
	input: { tool: "Bash", command: "pnpm test:unit --run" },
	status: "completed",
	background: true,
};

const finishedTask = {
	...skilled,
	segments: skilled.segments.map((segment, index) => ({
		...segment,
		activity: [
			...segment.activity.map((part) =>
				part.type === "tool" && part.name === "Task"
					? {
							...part,
							id: "story-agent-call",
							status: "completed" as const,
							background: true as const,
							metadata: {
								providerTaskId: "story-agent",
								sessionId: "story-child",
							},
						}
					: part,
			),
			...(index === 0 ? [finishedShell] : []),
		],
	})),
};

/** A finished subagent still opens its child session from Finished; a finished shell's row shows its command. */
export const FinishedTaskOpens: Story = {
	args: {
		// Its own session, so RunningTaskOpen's open row stays out of this turn's panel.
		sessionId: "turn-activity-finished-tasks",
		turn: finishedTask,
		segment: finishedTask.segments[0] ?? EMPTY_SEGMENT,
		final: true,
		tasks: turnTasks(
			finishedTask,
			[{ ...agentRun, childSessionId: "story-child" }, shellRun].map((run) => ({
				...run,
				state: "ended" as const,
				outcome: "completed" as const,
			})),
			Number.POSITIVE_INFINITY,
		),
	},
	play: async ({ canvasElement }) => {
		await expandTurn(canvasElement);
		const canvas = within(canvasElement);
		await showTurnStop(canvasElement, "tasks");
		await userEvent.click(canvas.getByTestId("turn-tasks-finished"));
		await expect(
			canvas.getByRole("button", { name: /^Open .+, done$/ }),
		).toBeVisible();
		// The shell launched last, so it lists last.
		const shell = canvas.getAllByTestId("turn-task").at(-1);
		if (!shell) throw new Error("no finished rows");
		await userEvent.click(within(shell).getByTestId("turn-task-toggle"));
		await expect(
			within(shell).getByTestId("turn-task-command"),
		).toHaveTextContent("pnpm test:unit --run");
	},
};
