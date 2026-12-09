import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { DEFAULT_CATEGORY_SET } from "../../../contracts/category-set.js";
import type { TurnRecap } from "../../../contracts/turn-recap.js";
import { type SurfacePart, surfaceTurn } from "../../utils/surface-turn.js";
import DismissibleSummary from "./__fixtures__/DismissibleSummary.svelte";
import SurfacingSummary from "./SurfacingSummary.svelte";

const START = 1_800_000_000_000;
const parts: SurfacePart[] = [
	["finding", "The unread counter has three consumers."],
	["ask", "Recapture the phone sidebar, or keep the old paint order?"],
	["decision", "I will keep the legacy route for one release."],
	["risk", "One stream per session would exhaust the socket budget."],
	["milestone", "The typed stream is wired into the sidebar."],
	["finding", "The deep link now waits for history."],
].map(([category = "finding", rawText = ""], index) => ({
	type: "assistant",
	uuid: `recap-message-${index + 1}`,
	rawText,
	html: `<p>${rawText}</p>`,
	finalized: true,
	surfacingOrdinal: index + 1,
	surfacingProbabilities: { [category]: 1 },
	surfacingRead: index <= 1,
	createdAt: START + index * 120_000,
}));
const view = surfaceTurn({
	parts,
	positions: parts.map((_, index) => ({ left: index * 16, width: 16 })),
	categorySet: DEFAULT_CATEGORY_SET,
	level: "balanced",
	view: { kind: "show", stop: "balanced" },
	live: false,
	latestTurn: true,
	selection: { kind: "auto" },
	start: START,
});
const whole: TurnRecap = {
	sessionId: "recap-story",
	turnId: "recap-turn",
	version: 1,
	scope: "whole",
	firstOrdinal: 1,
	lastOrdinal: 4,
	text: "The job grew: the unread counter has three consumers [#1]. The phone sidebar needs your decision on a 2px shift [#2]. The agent kept the legacy route for a release [#3] and batched the subscriptions to avoid exhausting sockets [#4].",
	model: "sonnet",
	durationMs: 1600,
	createdAt: START + 600_000,
};
const newer: TurnRecap = {
	...whole,
	version: 2,
	scope: "new",
	firstOrdinal: 5,
	lastOrdinal: 6,
	text: "The sidebar is on the typed stream [#5]. Push deep links now wait for history, fixing the empty flash on iOS [#6].",
	createdAt: START + 900_000,
};
const meta = {
	title: "Chat/Surfacing Summary",
	component: SurfacingSummary,
	parameters: { layout: "padded", docs: { story: { inline: false } } },
	args: {
		versions: [whole, newer],
		selected: newer,
		open: true,
		live: false,
		view,
		start: START,
		settings: { model: "sonnet", when: "on-request" },
		onclose: fn(),
		onversion: fn(),
		ongenerate: fn(),
		onretry: fn(),
		onsettings: fn(),
		oncite: fn(),
		onreply: fn(),
		onquote: fn(),
	},
} satisfies Meta<typeof SurfacingSummary>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Every state is captured at desktop and mobile, in both themes. */
export const NewSinceLast: Story = {
	play: async ({ canvasElement }) => {
		await expect(
			within(canvasElement).getByTestId("surfacing-summary"),
		).toBeVisible();
		await expect(
			within(canvasElement).getByTestId("surfacing-recap-cite-5"),
		).toHaveAttribute("data-unread", "true");
	},
};
export const NewSinceLastLight: Story = {
	...NewSinceLast,
	globals: { theme: "light" },
};
export const WholeTurn: Story = {
	args: {
		versions: [{ ...whole, lastOrdinal: 6 }],
		selected: { ...whole, lastOrdinal: 6 },
	},
};
export const WholeTurnLight: Story = {
	...WholeTurn,
	globals: { theme: "light" },
};
/** A bare URL links like one in the chat; the clause's comma stays prose. */
export const WithLink: Story = {
	args: {
		selected: {
			...newer,
			text: "The page went live at https://studio.example.ts.net/review/chat-restyle/differences/, linked from the main review page [#6].",
		},
	},
	play: async ({ canvasElement }) => {
		const link = within(canvasElement).getByRole("link");
		await expect(link).toHaveAttribute(
			"href",
			"https://studio.example.ts.net/review/chat-restyle/differences/",
		);
		await expect(link).toHaveAttribute("target", "_blank");
	},
};
export const WithLinkLight: Story = {
	...WithLink,
	globals: { theme: "light" },
};

/** Long real content exercises native scrolling as well as sheet dismissal. */
export const DragDismiss: Story = {
	tags: ["viewport-capture"],
	args: {
		versions: [whole],
		selected: {
			...whole,
			text: Array.from({ length: 20 }, () => whole.text).join("\n\n"),
		},
	},
	render: (args) => ({ Component: DismissibleSummary, props: args }),
};
export const Stale: Story = {
	args: { versions: [whole], selected: whole },
	play: async ({ canvasElement }) => {
		await expect(
			within(canvasElement).getByTestId("surfacing-summary-new"),
		).toHaveTextContent("Summarize 2 new");
		await expect(
			canvasElement.querySelector(".summary-prose"),
		).toHaveTextContent("consumers #1. The phone");
		await expect(
			canvasElement.querySelector(".summary-prose"),
		).not.toHaveTextContent(/#\d+\s+[.,]/);
	},
};
export const StaleLight: Story = { ...Stale, globals: { theme: "light" } };
export const Generating: Story = {
	...WholeTurn,
	args: { ...WholeTurn.args, generating: true, live: true },
	play: async ({ canvasElement }) => {
		await expect(
			canvasElement.ownerDocument.querySelector(
				'.summary-busy [data-flow-glyph="running"]',
			),
		).toBeVisible();
	},
};
export const GeneratingLight: Story = {
	...Generating,
	globals: { theme: "light" },
};
export const Failed: Story = {
	...WholeTurn,
	args: {
		...WholeTurn.args,
		error: "Claude is not signed in. Run claude to sign in.",
	},
};
export const FailedLight: Story = { ...Failed, globals: { theme: "light" } };
export const Unwritten: Story = {
	args: { versions: [], selected: undefined, live: true },
};
export const UnwrittenLight: Story = {
	...Unwritten,
	globals: { theme: "light" },
};

/** Beside the transcript a citation opens its turn card, so the summary shows no copy of its own. */
export const CitationOpensCard: Story = {
	...WholeTurn,
	// Pinned: phone defaults to the compact viewport, where the sheet reads it.
	args: { ...WholeTurn.args, phone: false },
	play: async ({ args, canvasElement }) => {
		const cite = within(canvasElement).getByTestId("surfacing-recap-cite-2");
		await userEvent.click(cite);
		await expect(args["oncite"]).toHaveBeenCalledWith(2);
		await expect(cite).toHaveAttribute("data-followed", "true");
		await expect(
			within(document.body).queryByTestId("surfacing-recap-reader"),
		).toBeNull();
	},
};
/** The phone sheet covers the card, so it reads the cited message itself. */
export const CitedMessage: Story = {
	...WholeTurn,
	args: { ...WholeTurn.args, phone: true },
	// The phone sheet renders outside the story root.
	tags: ["viewport-capture"],
	play: async () => {
		const body = within(document.body);
		await body.getByTestId("surfacing-recap-cite-2").click();
		const reader = body.getByTestId("surfacing-recap-reader");
		await expect(reader).toBeVisible();
		await expect(reader).toHaveTextContent(
			"Recapture the phone sidebar, or keep the old paint order?",
		);
	},
};
export const CitedMessageLight: Story = {
	...CitedMessage,
	// Storybook indexes tags statically, so the spread does not carry them.
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};
/** ↩ Reply on a cited message references it whole, and stays pressed while the draft does. */
export const CitedReplied: Story = {
	...WholeTurn,
	args: { ...WholeTurn.args, phone: true, replies: new Map([[2, 0]]) },
	tags: ["viewport-capture"],
	play: async ({ args }) => {
		await within(document.body).getByTestId("surfacing-recap-cite-2").click();
		const reply = within(
			within(document.body).getByTestId("surfacing-recap-reader"),
		).getByRole("button", { name: "Reply" });
		await expect(reply).toHaveAttribute("aria-pressed", "true");
		await userEvent.click(reply);
		await expect(args["onreply"]).toHaveBeenCalledWith(2, undefined);
		// Capture the resting pressed pill, not its focus ring.
		reply.blur();
	},
};
export const CitedRepliedLight: Story = {
	...CitedReplied,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

const QUOTE = "The job grew: the unread counter has three consumers";
const proseNodes = (root: HTMLElement): ChildNode[] => {
	const prose = root.querySelector(".summary-prose");
	return prose ? [...prose.childNodes] : [];
};
const quotesRecap = (child: ChildNode) => child.textContent?.startsWith(QUOTE);
function quoteNode(root: HTMLElement): ChildNode {
	const node = proseNodes(root).find(quotesRecap);
	if (!node) throw new Error("Recap prose moved");
	return node;
}
function selectProse(canvasElement: HTMLElement) {
	const node = quoteNode(canvasElement);
	const range = document.createRange();
	range.setStart(node, 0);
	range.setEnd(node, QUOTE.length);
	const selection = window.getSelection();
	if (!selection) return;
	selection.removeAllRanges();
	selection.addRange(range);
}

/** Selected recap words offer ❝ Reply to this, which quotes exactly the selection. */
export const RecapQuote: Story = {
	...WholeTurn,
	play: async ({ args, canvasElement }) => {
		const canvas = within(canvasElement);
		selectProse(canvasElement);
		await userEvent.click(
			await canvas.findByRole("button", { name: "Reply to this" }),
		);
		await expect(args["onquote"]).toHaveBeenCalledWith(QUOTE);
		await expect(
			canvas.queryByRole("button", { name: "Reply to this" }),
		).toBeNull();
		selectProse(canvasElement);
		await canvas.findByRole("button", { name: "Reply to this" });
	},
};
export const RecapQuoteLight: Story = {
	...RecapQuote,
	globals: { theme: "light" },
};
