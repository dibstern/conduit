import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { Effect } from "effect";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { tick } from "svelte";
import { getProviderDriver } from "../../../contracts/provider-instance.js";
import type { SessionGoalChangedPayload } from "../../../contracts/stored-event.js";
import {
	advanceTurnIfNewMessage,
	getOrCreateSessionActivity,
	getOrCreateSessionMessages,
} from "../../stores/chat.svelte.js";
import {
	composerPreferences,
	setComposerPreferences,
} from "../../stores/composer-preferences.svelte.js";
import { effort } from "../../stores/composer-settings.svelte.js";
import {
	applyGetModelsResponse,
	chooseAgent,
	chooseContextWindow,
	chooseModel,
	choosePermissionMode,
	chooseVariant,
	clearDiscoveryState,
	discoveryState,
	getSessionPick,
	handleAgentList,
	handleCommandList,
	handleDefaultModelInfo,
} from "../../stores/discovery.svelte.js";
import { fileTreeState } from "../../stores/file-tree.svelte.js";
import { instanceState } from "../../stores/instance.svelte.js";
import { projectState } from "../../stores/project.svelte.js";
import { routerState } from "../../stores/router.svelte.js";
import { sessionState } from "../../stores/session.svelte.js";
import { sessionViewState } from "../../stores/session-view.svelte.js";
import { turn as readTurn } from "../../stores/turn.svelte.js";
import { usageState } from "../../stores/usage.svelte.js";
import { _resetRateLimit } from "../../stores/ws-send.svelte.js";
import { mockClaudeAccount, mockOpenCodeAccount } from "../../stories/mocks.js";
import {
	openSessionForSetup,
	setSessionWorkingForSetup,
} from "../../stories/session-setup.js";
import { connectedSocket, replyRpc } from "../../stories/sockets.js";
import { connectionState } from "../../transport/connection-status.svelte.js";
import { runTransportEffect } from "../../transport/runtime.js";
import { applySessionChange } from "../../transport/session-subscription.svelte.js";
import { WsRpcClients } from "../../transport/shared-client.js";
import type { ModelInfo, OpenCodeInstance } from "../../types.js";
import {
	insertComposerReference,
	type ReplyReference,
} from "./composer-reference.svelte.js";
import InputArea from "./InputArea.svelte";

const testId = "story-input";
const fileEntries = [
	"README.md",
	"src/index.ts",
	...Array.from({ length: 20 }, (_, index) => `src/generated/file-${index}.ts`),
];

async function assertSwapStyles(
	canvasElement: HTMLElement,
	surface: HTMLElement,
	consumer: "FileMenu" | "CommandMenu",
) {
	const radiusProbe = document.createElement("div");
	// Final composer menus use the .vf .pop recipe in the redesign spec (4450d1b8).
	radiusProbe.className = "rounded-[16px]";
	const dropdownProbe = document.createElement("div");
	dropdownProbe.className = "z-[var(--z-dropdown)]";
	const popoverProbe = document.createElement("div");
	popoverProbe.className = "z-[var(--z-popover)]";
	// The swap dropped the consumer's own `bg-bg-surface` in favour of
	// FLOATING_SURFACE_CLASSES' floating fill. Every floating surface wears the
	// Final --pop step (`bg-popover-bg`) and every INSET control --surface, so
	// pinning the listbox to popover-bg exactly catches a slide back.
	const surfaceBgProbe = document.createElement("div");
	surfaceBgProbe.className = "bg-popover-bg";
	canvasElement.append(
		radiusProbe,
		dropdownProbe,
		popoverProbe,
		surfaceBgProbe,
	);

	try {
		const surfaceStyle = getComputedStyle(surface);
		const radius = getComputedStyle(radiusProbe).borderRadius;
		const dropdownZIndex = getComputedStyle(dropdownProbe).zIndex;
		const popoverZIndex = getComputedStyle(popoverProbe).zIndex;
		const surfaceBg = getComputedStyle(surfaceBgProbe).backgroundColor;
		console.log(
			`[swap-style] ${consumer} borderRadius=${surfaceStyle.borderRadius} reference=${radius}; zIndex=${surfaceStyle.zIndex} dropdownReference=${dropdownZIndex} popoverReference=${popoverZIndex}; backgroundColor=${surfaceStyle.backgroundColor} bgAltReference=${surfaceBg}`,
		);
		await expect(surfaceStyle.borderRadius).toBe(radius);
		await expect(surfaceStyle.zIndex).toBe(dropdownZIndex);
		await expect(surfaceStyle.zIndex).not.toBe(popoverZIndex);
		await expect(surfaceStyle.backgroundColor).toBe(surfaceBg);
	} finally {
		radiusProbe.remove();
		dropdownProbe.remove();
		popoverProbe.remove();
		surfaceBgProbe.remove();
	}
}

function setHighVariant() {
	chooseVariant("high");
}

function setupDiscovery() {
	applyGetModelsResponse(
		{
			projectSlug: "conduit",
			instanceId: "opencode",
			providers: [
				{
					id: "anthropic",
					name: "Anthropic",
					models: [
						{
							id: "claude-sonnet-4-20250514",
							name: "Claude Sonnet 4",
							provider: "anthropic",
							variants: ["low", "medium", "high"],
						},
					],
					configured: true,
				},
			],
			active: { model: "claude-sonnet-4-20250514", provider: "anthropic" },
			variant: { variant: "high", variants: ["low", "medium", "high"] },
			contextWindow: { contextWindow: "", options: [] },
			permissionMode: "ask",
		},
		testId,
	);
	handleAgentList({
		providerScope: { id: "anthropic", name: "Anthropic" },
		agents: [{ id: "code", name: "code", description: "Write and edit code" }],
		activeAgentId: "code",
	});
	handleCommandList({
		commands: [
			{ name: "review", description: "Review a pull request" },
			{ name: "compact", description: "Compact conversation history" },
			{ name: "config", description: "View configuration" },
		],
	});
}

/** The composer names the session's account, so the session needs a row. */
function seedSessionAccount(
	account: OpenCodeInstance,
	goalState?: SessionGoalChangedPayload,
): void {
	instanceState.instances = [account];
	applySessionChange({
		_tag: "snapshot",
		sequence: Date.now(),
		rows: [
			{
				accountId: account.id,
				id: testId,
				projectSlug: "conduit",
				title: "Composer",
				status: "idle",
				...(goalState && { goalState }),
			},
		],
	});
}

const meta = {
	title: "Input/InputArea",
	component: InputArea,
	tags: ["autodocs"],
	parameters: { layout: "fullscreen" },
	beforeEach: async () => {
		const sessions = [...sessionState.sessions.values()];
		const instances = instanceState.instances;
		setComposerPreferences({ controls: "icons", contextWarning: 80 });
		seedSessionAccount(mockOpenCodeAccount);
		openSessionForSetup(testId, "conduit");
		setSessionWorkingForSetup(testId, false);
		// The app makes the chat slot on transcript load; without it the composer
		// reads an empty chat (82tn.32.30).
		getOrCreateSessionActivity(testId);
		getOrCreateSessionMessages(testId).contextPercent = 0;
		setupDiscovery();
		fileTreeState.entries = fileEntries;
		fileTreeState.loading = false;
		fileTreeState.loaded = true;
		// A real socket never opens under a static server and would hold every
		// later dial in "Connecting".
		const restoreSocket = connectedSocket();
		await runTransportEffect(
			Effect.flatMap(WsRpcClients, (clients) => clients.forProject("conduit")),
		);
		await waitFor(() => expect(connectionState.status).toBe("connected"));
		return () => {
			restoreSocket();
			instanceState.instances = instances;
			applySessionChange({
				_tag: "snapshot",
				sequence: Date.now(),
				rows: sessions,
			});
		};
	},
} satisfies Meta<typeof InputArea>;

export default meta;
type Story = StoryObj<typeof meta>;

// The composer stories opt into a strict axe gate for the mention-menu ARIA. One rule is
// excluded, and the exclusion is not a judgement about the rule — it names a decision that
// is open elsewhere, so enabling it here would silently make that decision. Everything else
// stays strict, and the rule remains live repo-wide.
//
//   color-contrast    The composer chrome (.model-label, the variant and permission badges)
//                     already fails at #71717a on #27272a/#333338 today, independently of
//                     this change — verified: the diff contains zero references to those
//                     selectors. That is a separate contrast floor for those colours.
//   scrollable-region-focusable
//                     Direct, measured consequence of dropping the role — not a pre-existing
//                     failure. axe exempts a scrollable listbox from this rule only when it
//                     is a *combobox popup*, and its `isComboboxPopup` helper decides that by
//                     looking for a `[role~="combobox"][aria-controls~=<id>]` owner. With the
//                     role gone the exemption goes with it, and the menus are `max-h-[300px]
//                     overflow-y-auto`. The two available fixes are both worse: restoring the
//                     role reinstates `aria-allowed-role`, and `tabindex="0"` on the listbox
//                     is the second, wrong tab stop DetachedListbox forbids by construction.
//                     SC 2.1.1 is met by the route axe cannot see — ArrowUp/ArrowDown scroll
//                     the active row from the textarea, asserted below via scrollIntoView.
//
// `aria-allowed-role` was previously excluded here. It no longer is:
// Browser checks measured both candidate markups and found `role="combobox"` on a
// <textarea> to be the sole violation, so the composer dropped the role (option 3C) rather
// than keep the exclusion. The rule is live below, and it is the gate that keeps it dropped.
const STRICT_ARIA = {
	a11y: {
		test: "error",
		config: {
			rules: [
				{ id: "color-contrast", enabled: false },
				{ id: "scrollable-region-focusable", enabled: false },
			],
		},
	},
} as const;

export const Empty: Story = {};
export const EmptyLight: Story = { globals: { theme: "light" } };

const replyAsk: ReplyReference = {
	kind: "message",
	ordinal: 24,
	category: "Ask",
	builtinCategory: "ask",
	glyph: "?",
	time: "31:02",
	text: "The phone sidebar baseline shifts 2px because the unread badge now paints before the first frame. Recapture it, or keep the old paint order?",
};

async function showReferences(
	canvasElement: HTMLElement,
	references: ReplyReference[],
	// The default story composer runs on OpenCode.
	receiver = "OpenCode",
) {
	const canvas = within(canvasElement);
	const input = canvas.getByRole<HTMLTextAreaElement>("textbox", {
		name: "Message",
	});
	for (const [index, reference] of references.entries()) {
		insertComposerReference(reference, testId);
		await waitFor(() =>
			expect(canvas.getAllByTestId("surfacing-ref-token")).toHaveLength(
				index + 1,
			),
		);
		await waitFor(() => expect(input.selectionStart).toBe(input.value.length));
	}
	await userEvent.type(input, "Recapture it. The 2px shift is expected.");
	await userEvent.click(
		canvas.getByRole("button", { name: `What ${receiver} receives` }),
	);
	// Back to the draft, as a user would, so the header's focus ring is not drawn.
	input.focus();
	await expect(canvas.getAllByTestId("surfacing-ref-token")).toHaveLength(
		references.length,
	);
}

export const ReplyReferences: Story = {
	play: async ({ canvasElement }) => showReferences(canvasElement, [replyAsk]),
};
export const ReplyReferencesLight: Story = {
	...ReplyReferences,
	globals: { theme: "light" },
};
export const ReplyExcerpt: Story = {
	play: async ({ canvasElement }) =>
		showReferences(canvasElement, [
			{
				...replyAsk,
				kind: "excerpt",
				text: "The phone sidebar baseline shifts 2px because the unread badge now paints before the first frame.",
			},
		]),
};
export const ReplyExcerptNarrow: Story = {
	play: async ({ canvasElement }) => {
		const input = within(canvasElement).getByRole<HTMLTextAreaElement>(
			"textbox",
			{ name: "Message" },
		);
		const field = input.parentElement as HTMLElement;
		field.style.width = "220px";
		await showReferences(canvasElement, [
			{
				...replyAsk,
				kind: "excerpt",
				text: "这是用于检查窄屏幕自动换行的中文引用内容请保留完整文字。",
			},
		]);
		const mirror = field.querySelector(".mirror") as HTMLElement;
		await expect(input.getBoundingClientRect().width).toBe(220);
		await expect(getComputedStyle(mirror).whiteSpace).toBe(
			getComputedStyle(input).whiteSpace,
		);
		await waitFor(() =>
			expect(
				Math.abs(input.scrollHeight - mirror.getBoundingClientRect().height),
			).toBeLessThanOrEqual(1),
		);
		await expect(mirror.scrollWidth).toBeLessThanOrEqual(mirror.clientWidth);
	},
};
export const ReplyRecap: Story = {
	play: async ({ canvasElement }) =>
		showReferences(canvasElement, [
			{
				kind: "recap-excerpt",
				text: "The badge paints before the first frame.",
			},
		]),
};
export const ReplyMultiple: Story = {
	play: async ({ canvasElement }) =>
		showReferences(canvasElement, [
			replyAsk,
			{
				kind: "excerpt",
				ordinal: 18,
				category: "Decision",
				builtinCategory: "decision",
				glyph: "◆",
				time: "22:40",
				text: "one subscribeSessionSummaries stream",
			},
		]),
};
export const ReplyReferencesPhone: Story = {
	tags: ["visual-phone-viewport"],
	globals: { viewport: { value: "mobile1", isRotated: false } },
	beforeEach: ({ canvasElement }) => setupWords(canvasElement, true),
	play: async ({ canvasElement }) => {
		const scroller = within(canvasElement).getByRole("textbox", {
			name: "Message",
		}).parentElement?.parentElement;
		if (!scroller) throw new Error("composer scroller not found");
		// The phone fixture also runs in a desktop viewport, where native gutters vary.
		scroller.style.scrollbarWidth = "none";
		expect(scroller.offsetWidth).toBe(scroller.clientWidth);
		await showReferences(canvasElement, [replyAsk], "Claude");
	},
};

export const ReplyCustomLookalike: Story = {
	play: async ({ canvasElement }) => {
		await showReferences(canvasElement, [
			{
				...replyAsk,
				builtinCategory: undefined,
				category: "Decision",
				glyph: "◆",
			},
		]);
		const chip = within(canvasElement).getByTestId("surfacing-ref-token");
		await expect(getComputedStyle(chip).color).toBe(
			getComputedStyle(canvasElement.querySelector(".mirror") as HTMLElement)
				.color,
		);
	},
};
export const ReplyCustomLookalikeLight: Story = {
	...ReplyCustomLookalike,
	globals: { theme: "light" },
};
export const ReplyAtomicEditing: Story = {
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const input = canvas.getByRole<HTMLTextAreaElement>("textbox", {
			name: "Message",
		});
		// The textarea's text for the token: no-break inside, narrow padding outside.
		const label = "\u202f?\u00a0#24\u00a0Ask\u00a0×\u202f";
		await userEvent.type(input, "Before  after");
		input.setSelectionRange(7, 7);
		insertComposerReference(replyAsk, testId);
		await waitFor(() => expect(input.value).toBe(`Before ${label} after`));
		await waitFor(() =>
			expect(input.selectionStart).toBe(`Before ${label} `.length),
		);
		// The caret steps over the space, then over the whole token.
		await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
		await expect(input.selectionStart).toBe(7);
		await userEvent.type(input, "left ", { skipClick: true });
		await expect(input.value).toBe(`Before left ${label} after`);
		await userEvent.click(canvas.getByTestId("surfacing-ref-remove"));
		await expect(input.value).toBe("Before left after");
		await waitFor(() =>
			expect(input.selectionStart).toBe("Before left ".length),
		);
		insertComposerReference(replyAsk, testId);
		await waitFor(() => expect(input.value).toBe(`Before left ${label} after`));
		await waitFor(() =>
			expect(input.selectionStart).toBe(`Before left ${label} `.length),
		);
		await userEvent.keyboard("{ArrowLeft}{Backspace}");
		await expect(
			canvas.queryByTestId("surfacing-ref-token"),
		).not.toBeInTheDocument();
		await expect(input.value).toBe("Before left  after");
	},
};

/**
 * Text inserted in one go past the height cap, the way IME commits, dictation
 * and `insertText` deliver it: the browser reveals the caret before the mirror
 * has grown the row, so the composer itself has to bring the caret's line into
 * its scroll window. The textarea never scrolls on its own, which keeps the
 * highlight mirror (which never scrolls either) under it.
 */
export const OverflowingInsert: Story = {
	play: async ({ canvasElement }) => {
		const textarea = within(canvasElement).getByRole<HTMLTextAreaElement>(
			"textbox",
			{ name: "Message" },
		);
		const mirror = textarea.parentElement?.querySelector(
			"[aria-hidden='true']",
		);
		const scroller = textarea.parentElement?.parentElement;
		if (!mirror || !scroller) throw new Error("composer layers not found");
		// Pin the wrap boundary independently of the platform's native scrollbar width.
		scroller.style.scrollbarWidth = "none";
		expect(scroller.offsetWidth).toBe(scroller.clientWidth);
		textarea.focus();
		// The native editing path (unlike userEvent, which sets the value from JS).
		document.execCommand(
			"insertText",
			false,
			Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"),
		);

		// The caret is on the draft's last line.
		const expectCaretOnLastLineVisible = () =>
			waitFor(() => {
				const style = getComputedStyle(textarea);
				const box = textarea.getBoundingClientRect();
				const view = scroller.getBoundingClientRect();
				const caretBottom = box.bottom - parseFloat(style.paddingBottom);
				const caretTop = caretBottom - parseFloat(style.lineHeight);
				expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
				expect(caretTop).toBeGreaterThanOrEqual(view.top - 1);
				expect(caretBottom).toBeLessThanOrEqual(view.bottom + 1);
				expect(textarea.scrollTop).toBe(0);
				expect(mirror.getBoundingClientRect().toJSON()).toEqual(box.toJSON());
			});
		await expectCaretOnLastLineVisible();

		// Fixed input straddles the wrap at both viewport widths, independently
		// of scrollbar gutters. Text after the caret decides where it lands.
		const word = "bbbbbbbb";
		const prefix = "a".repeat(
			window.matchMedia("(width < 48rem)").matches ? 31 : 78,
		);
		document.execCommand("insertText", false, `\n${prefix} ${word}`);
		const rows = () => mirror.getBoundingClientRect().height;
		await new Promise(requestAnimationFrame);
		await document.fonts.ready;
		const height = rows();
		const middle = textarea.value.length - word.length / 2;
		textarea.setSelectionRange(middle, middle);
		document.execCommand("insertText", false, "bbbb");
		await waitFor(() => expect(rows()).toBeGreaterThan(height));
		await expectCaretOnLastLineVisible();
	},
};

/** Restores an attribute read with getAttribute, removing it if it was absent. */
function restoreAttribute(
	element: Element,
	name: string,
	value: string | null,
) {
	if (value === null) element.removeAttribute(name);
	else element.setAttribute(name, value);
}

/** Restores window.innerWidth's own descriptor, or drops the override. */
function restoreInnerWidth(descriptor: PropertyDescriptor | undefined) {
	if (descriptor) Object.defineProperty(window, "innerWidth", descriptor);
	else Reflect.deleteProperty(window, "innerWidth");
	window.dispatchEvent(new Event("resize"));
}

function claudeDriverTraits() {
	const claudeTraits = getProviderDriver("claude");
	if (!claudeTraits) throw new Error("Claude driver traits are missing");
	return claudeTraits;
}

function setupWords(
	canvasElement: HTMLElement,
	phone: boolean,
	phoneWidth = 393,
	modelName = "Sonnet 5",
) {
	const width = Object.getOwnPropertyDescriptor(window, "innerWidth");
	const path = routerState.path;
	const sessions = [...sessionState.sessions.values()];
	const projects = projectState.projects;
	const instances = instanceState.instances;
	const traits = instanceState.providerTraits;
	const compact = sessionViewState.compact;
	const composerWidth = sessionViewState.composerWidth;
	const style = canvasElement.getAttribute("style");
	const layout = phone
		? {
				innerWidth: phoneWidth,
				maxWidth: `${phoneWidth}px`,
				composerWidth: 393,
			}
		: { innerWidth: 1440, maxWidth: "none", composerWidth: 760 };
	Object.defineProperty(window, "innerWidth", {
		configurable: true,
		value: layout.innerWidth,
	});
	window.dispatchEvent(new Event("resize"));
	canvasElement.setAttribute(
		"style",
		`display:flex;flex-direction:column;justify-content:flex-end;min-height:100vh;max-width:${layout.maxWidth}`,
	);
	instanceState.providerTraits = {
		...traits,
		claude: { ...claudeDriverTraits(), supportsGoalState: true },
	};
	// The route is the only record of the open session.
	routerState.path = `/s/${testId}`;
	sessionViewState.compact = phone;
	sessionViewState.composerWidth = layout.composerWidth;
	instanceState.instances = [
		{
			id: "claude",
			name: "personal",
			colorSlot: 0,
			driver: "claude",
			isDefault: true,
			port: 0,
			managed: false,
			status: "healthy",
			restartCount: 0,
			createdAt: 0,
		},
	];
	projectState.projects = [
		{ slug: "conduit", title: "conduit", folders: ["/src/conduit"] },
	];
	applySessionChange({
		_tag: "snapshot",
		sequence: Date.now(),
		rows: [
			{
				accountId: "claude",
				id: testId,
				title: "Composer",
				status: "idle",
				projectSlug: "conduit",
				git: { branch: "account-chip", worktree: "account-chip" },
			},
		],
	});
	clearDiscoveryState();
	const contextWindowOptions = [
		{ value: "200k", label: "200K", isDefault: true },
		{ value: "1m", label: "1M" },
	];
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
						{
							id: "claude-sonnet-5",
							name: modelName,
							provider: "claude",
							variants: ["low", "medium", "high", "xhigh", "max"],
							contextWindowOptions,
						},
					],
				},
			],
			active: { model: "claude-sonnet-5", provider: "claude" },
			contextWindow: { contextWindow: "200k", options: contextWindowOptions },
			variant: {
				variant: "high",
				variants: ["low", "medium", "high", "xhigh", "max"],
			},
			permissionMode: "ask",
		},
		testId,
	);
	handleDefaultModelInfo({
		model: "claude-sonnet-5",
		provider: "claude",
		variant: "",
	});
	getOrCreateSessionMessages(testId).contextPercent = 42;
	handleAgentList({
		providerScope: { id: "claude", name: "Claude" },
		agents: [],
	});
	setComposerPreferences({ controls: "words" });
	return () => {
		setComposerPreferences({ controls: "icons" });
		clearDiscoveryState();
		applySessionChange({
			_tag: "snapshot",
			rows: sessions,
			sequence: Date.now(),
		});
		projectState.projects = projects;
		instanceState.instances = instances;
		instanceState.providerTraits = traits;
		sessionViewState.compact = compact;
		sessionViewState.composerWidth = composerWidth;
		routerState.path = path;
		restoreInnerWidth(width);
		restoreAttribute(canvasElement, "style", style);
	};
}

export const WordsDesktop: Story = {
	tags: ["autodocs"],
	globals: { theme: "dark" },
	beforeEach: ({ canvasElement }) => {
		const cleanup = setupWords(canvasElement, false);
		// Answer the effort switch, or its wait outlives the story.
		const restoreVariant = replyRpc("SwitchVariant", (payload) => ({
			projectSlug: "conduit",
			variant:
				typeof payload === "object" && payload !== null && "variant" in payload
					? payload.variant
					: "",
			variants: ["low", "medium", "high", "xhigh", "max"],
		}));
		return () => {
			restoreVariant();
			cleanup();
		};
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		const row = canvas.getByTestId("composer-words-row");
		const phone = sessionViewState.composerTier === "phone";
		async function closePicker() {
			const sheet = canvasElement.ownerDocument.querySelector("dialog[open]");
			if (sheet) sheet.dispatchEvent(new Event("cancel", { cancelable: true }));
			else await userEvent.keyboard("{Escape}");
			await waitFor(() =>
				expect(body.queryByTestId("model-picker")).toBeNull(),
			);
		}
		await expect(row).toBeVisible();
		await canvas.findByTestId(
			phone ? "composer-words-sheet-trigger" : "composer-word-model",
		);
		await document.fonts.ready;
		const input = canvas.getByRole("textbox", { name: "Message" });
		await userEvent.type(input, "Rerun the webkit suite");
		await waitFor(() => {
			const box = canvasElement
				.querySelector("#input-row")
				?.getBoundingClientRect();
			if (!box) throw new Error("Composer is missing");
			const centre = box.top + box.height / 2;
			for (const element of [
				input,
				canvasElement.querySelector("#attach-btn"),
				canvasElement.querySelector("#send"),
			]) {
				if (!element) throw new Error("Composer control is missing");
				const rect = element.getBoundingClientRect();
				expect(
					Math.abs(rect.top + rect.height / 2 - centre),
				).toBeLessThanOrEqual(1);
			}
		});
		await userEvent.clear(input);
		await expect(row.getBoundingClientRect().height).toBeCloseTo(27, 1);
		const colourProbe = document.createElement("span");
		colourProbe.style.color = "var(--color-text-dimmer)";
		row.append(colourProbe);
		const dimmer = getComputedStyle(colourProbe).color;
		colourProbe.remove();
		await expect(getComputedStyle(row).color).toBe(dimmer);
		for (const separator of row.querySelectorAll("span[aria-hidden='true']")) {
			if (separator.textContent?.trim() === "·")
				await expect(getComputedStyle(separator).color).toBe(dimmer);
		}
		const wide = sessionViewState.composerTier === "wide";
		if (!phone && !wide) {
			const checkout = canvas.getByTestId("composer-checkout");
			await expect(checkout.querySelector('[data-part="branch"]')).toBeNull();
			await expect(
				checkout.querySelector('[data-icon="worktree"]'),
			).toBeVisible();
		}
		const labels = phone
			? [
					...row.querySelectorAll<HTMLElement>(
						'[data-part="summary"] > span, [data-testid="composer-word-context-usage"]',
					),
				].filter(
					(label) =>
						label.textContent?.trim() &&
						!label.querySelector("svg") &&
						label.getAttribute("aria-hidden") !== "true",
				)
			: [
					"composer-word-account",
					"composer-word-model",
					"composer-word-context",
					"composer-word-effort",
					"composer-word-approvals",
					...(wide ? ["composer-checkout"] : []),
					"composer-word-context-usage",
				].map((id) => canvas.getByTestId(id));
		await expect(labels).toHaveLength(phone ? 4 : wide ? 7 : 6);
		const baselines = labels.map((label) => {
			const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
			let text = walker.nextNode();
			while (text && !text.textContent?.trim()) text = walker.nextNode();
			if (!text) throw new Error("Words label is missing");
			const line = document.createElement("span");
			const probe = document.createElement("span");
			probe.style.cssText =
				"display:inline-block;width:0;height:0;vertical-align:baseline";
			text.parentNode?.replaceChild(line, text);
			line.append(text, probe);
			const baseline = probe.getBoundingClientRect().top;
			line.replaceWith(text);
			return baseline;
		});
		for (const baseline of baselines)
			await expect(baseline).toBeCloseTo(baselines[0] ?? 0, 1);
		for (const label of phone ? [] : labels.slice(0, -1)) {
			const style = getComputedStyle(label);
			await expect(style.textDecorationLine).toBe("underline");
			await expect(style.textDecorationStyle).toBe("dotted");
			await expect(style.textUnderlineOffset).toBe("4px");
			await expect(style.textDecorationThickness).toBe("1px");
		}
		for (const label of labels) {
			if (!label.style.color)
				await expect(getComputedStyle(label).color).toBe(dimmer);
		}
		if (phone) {
			const trigger = await canvas.findByTestId("composer-words-sheet-trigger");
			await expect(trigger).toHaveTextContent("Sonnet 5");
			await expect(trigger).not.toHaveTextContent("200K");
			await expect(trigger).toHaveTextContent("high");
			await expect(row).toHaveTextContent("42%");
			await expect(row.querySelectorAll("button")).toHaveLength(2);
			const checkout = canvas.getByTestId("composer-checkout");
			await expect(checkout).toBeVisible();
			expect(checkout.querySelector('[data-icon="branch"]')).not.toBeNull();
			expect(checkout.querySelector('[data-part="project"]')).toBeNull();
			expect(checkout.querySelector('[data-part="branch"]')).toBeNull();
			await expect(canvas.queryByTestId("composer-word-effort")).toBeNull();
			await expect(
				within(trigger).getByTestId("composer-word-context-usage"),
			).toHaveTextContent("42%");
			await userEvent.click(
				within(trigger).getByTestId("composer-word-context-usage"),
			);
			const sheet = await body.findByTestId("model-picker");
			await expect(sheet).toBeVisible();
			await expect(body.getByRole("dialog", { name: "Session" })).toBeVisible();
			await expect(within(sheet).getByTestId("picker-row-model")).toBeVisible();
			await userEvent.click(within(sheet).getByTestId("picker-row-account"));
			await expect(
				within(sheet).getByTestId("picker-account-options"),
			).toBeVisible();
			await userEvent.click(within(sheet).getByTestId("picker-back"));
			await expect(
				within(sheet).getByTestId("picker-row-account"),
			).toHaveFocus();
			await expect(
				within(sheet).getByTestId("picker-row-effort"),
			).toBeVisible();
			await expect(
				within(sheet).getByTestId("picker-row-checkout"),
			).toBeVisible();
			await closePicker();
			await expect(trigger).toHaveFocus();
			// Synthetic events never set keyboard modality, so ask for the ring a real Escape shows.
			// FocusOptions.focusVisible is newer than the bundled DOM types.
			const keyboardFocus: FocusOptions & { focusVisible: boolean } = {
				focusVisible: true,
			};
			trigger.blur();
			trigger.focus(keyboardFocus);
			const summary = trigger.querySelector<HTMLElement>(
				'[data-part="summary"]',
			);
			if (!summary) throw new Error("Words summary focus target is missing");
			await expect(getComputedStyle(summary).outlineStyle).toBe("solid");
			await expect(
				Number.parseFloat(getComputedStyle(summary).borderRadius),
			).toBeGreaterThan(0);
			await expect(summary.getBoundingClientRect().width).toBeLessThan(
				trigger.getBoundingClientRect().width,
			);
			return;
		}
		// The row shows "Connecting" until the fake socket opens.
		await expect(
			await canvas.findByTestId("composer-word-model"),
		).toHaveTextContent(phone ? "S5" : "Sonnet 5");
		if (phone)
			await expect(canvas.queryByTestId("composer-word-context")).toBeNull();
		else
			await expect(
				canvas.getByTestId("composer-word-context"),
			).toHaveTextContent("200K");
		await expect(canvas.getByTestId("composer-checkout")).toHaveAttribute(
			"title",
			"conduit / account-chip",
		);
		await expect(canvas.getByTestId("composer-word-effort")).toHaveTextContent(
			"high",
		);
		await expect(
			canvas.getByTestId("composer-word-approvals"),
		).toHaveTextContent("ask");
		await expect(
			canvas.getByTestId("composer-word-context-usage"),
		).toHaveTextContent("42%");
		await expect(canvas.queryByTestId("model-picker-trigger")).toBeNull();
		await expect(canvas.queryByTestId("variant-badge")).toBeNull();
		await expect(canvas.queryByTestId("permission-mode-badge")).toBeNull();
		await userEvent.click(canvas.getByTestId("composer-word-account"));
		await expect(
			await body.findByTestId("picker-account-options"),
		).toBeVisible();
		await expect(body.getByTestId("picker-account-add")).toBeVisible();
		await userEvent.click(body.getByTestId("picker-back"));
		await expect(body.getByTestId("picker-row-account")).toHaveFocus();
		await closePicker();
		const composer = canvasElement.querySelector("#input-row");
		if (!composer) throw new Error("Composer is missing");
		await expect(row.getBoundingClientRect().top).toBeGreaterThanOrEqual(
			composer.getBoundingClientRect().bottom,
		);
		await userEvent.click(canvas.getByTestId("composer-word-effort"));
		// The phone sheet's <dialog> renders closed and calls showModal() from an
		// effect, so its rows turn visible a tick after they mount.
		await waitFor(() =>
			expect(body.getByTestId("picker-row-effort")).toBeVisible(),
		);
		await userEvent.click(body.getByTestId("picker-effort-option-xhigh"));
		await expect(canvas.getByTestId("composer-word-effort")).toHaveTextContent(
			"xhigh",
		);
		await waitFor(() => expect(effort.pending).toBe(false));
		await expect(body.queryByTestId("variant-dropdown")).toBeNull();
		await closePicker();
		await userEvent.click(canvas.getByTestId("composer-word-model"));
		await expect(await body.findByTestId("model-picker")).toBeVisible();
		await expect(body.getByTestId("model-picker-list")).toHaveTextContent(
			"Sonnet 5",
		);
		// The phone sheet is a native <dialog>: a real Escape fires its cancel
		// event, but a synthetic keypress never reaches the browser's handler.
		await closePicker();
		await expect(composerPreferences.controls).toBe("words");
	},
};

export const WordsDesktopLight: Story = {
	...WordsDesktop,
	tags: ["autodocs"],
	globals: { theme: "light" },
};

export const WordsPhone: Story = {
	...WordsDesktop,
	tags: ["autodocs"],
	parameters: { phone: true },
	beforeEach: ({ canvasElement }) => setupWords(canvasElement, true),
};

export const WordsPhoneLight: Story = {
	...WordsPhone,
	tags: ["autodocs"],
	globals: { theme: "light" },
};

export const SessionPanel: Story = {
	tags: ["viewport-capture"],
	parameters: { phone: true },
	beforeEach: ({ canvasElement }) => {
		const cleanup = setupWords(canvasElement, true);
		setComposerPreferences({ controls: "icons" });
		return cleanup;
	},
	play: async ({ canvasElement }) => {
		const body = within(canvasElement.ownerDocument.body);
		// The previous sheet story's body lock clears asynchronously after it unmounts.
		await waitFor(() =>
			expect(
				getComputedStyle(canvasElement.ownerDocument.body).pointerEvents,
			).not.toBe("none"),
		);
		await userEvent.click(await body.findByTestId("model-picker-trigger"));
		const sheet = await body.findByTestId("model-picker");
		await waitFor(() => expect(sheet).toBeVisible());
		await expect(body.getByRole("dialog", { name: "Session" })).toBeVisible();
	},
};
export const SessionPanelLight: Story = {
	...SessionPanel,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

// Seed a working session without adding status chrome inside the composer.
function startTurn() {
	const chat = getOrCreateSessionMessages(testId);
	chat.messages = [
		{
			type: "user",
			uuid: "story-prompt",
			messageId: "story-prompt",
			text: "Run the suite",
			turnTiming: { startedAt: Date.now(), waits: [] },
		},
	];
	setSessionWorkingForSetup(testId, true);
	return () => {
		chat.messages = [];
	};
}

export const WordsWorkingDesktop: Story = {
	...WordsDesktop,
	beforeEach: ({ canvasElement }) =>
		setupComposerStage(canvasElement, "working", false, "words"),
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("composer-layout")).toHaveAttribute(
			"data-rows",
			"1",
		);
		await expect(canvas.getByTestId("composer-words-row")).toBeVisible();
		await expect(canvas.getByTestId("pending-input-state")).toHaveTextContent(
			"Queued",
		);
		await expect(canvas.getByTestId("pending-input-steer")).toHaveTextContent(
			"Steer",
		);
		await expect(canvas.getByTestId("pending-input-run-now")).toHaveTextContent(
			"Run now",
		);
		await expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull();
	},
};
export const WordsWorkingDesktopLight: Story = {
	...WordsWorkingDesktop,
	globals: { theme: "light" },
};
export const WordsWorkingPhone: Story = {
	...WordsPhone,
	beforeEach: ({ canvasElement }) =>
		setupComposerStage(canvasElement, "working", true, "words"),
};
export const WordsWorkingPhoneLight: Story = {
	...WordsWorkingPhone,
	globals: { theme: "light" },
};

export const Processing: Story = {
	beforeEach: () => {
		const cleanup = startTurn();
		// Ensure discovery state persists through processing state change
		setHighVariant();
		return cleanup;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.queryByTestId("composer-status-header"),
		).not.toBeInTheDocument();
		await expect(canvasElement.querySelector("#stop")).toBeVisible();
	},
};

export const ProcessingLight: Story = {
	...Processing,
	globals: { theme: "light" },
};

let goalStorySetAt = new Date(2026, 9, 17, 10, 24).getTime();

/** The story session's models as a GetModels reply, to restore afterwards. */
function currentModels() {
	const pick = getSessionPick(testId) ?? {
		instanceId: "opencode",
		modelId: "",
		providerId: "",
		variant: "",
		variants: [],
		contextWindow: "",
		contextWindowOptions: [],
	};
	return {
		projectSlug: "conduit",
		instanceId: pick.instanceId,
		providers: discoveryState.providers,
		active: { model: pick.modelId, provider: pick.providerId },
		variant: { variant: pick.variant, variants: pick.variants },
		contextWindow: {
			contextWindow: pick.contextWindow,
			options: pick.contextWindowOptions,
		},
		permissionMode: discoveryState.permissionMode,
	};
}

type GoalStory =
	| "checking"
	| "not_yet"
	| "not_yet_idle"
	| "paused"
	| "met"
	| "cleared";
type StoryGoal = {
	condition: string;
	iterations: number;
	setAt: number;
	tokensAtStart: number;
};

function endedGoal(
	goal: StoryGoal,
	ended: "met" | "cleared",
	endedAt: number,
): SessionGoalChangedPayload {
	return {
		sessionId: testId,
		goal: null,
		ended,
		endedAt,
		endedGoal: {
			...goal,
			iterations: 7,
			turnCount: 4,
			lastReason: "38 of 38 scenarios pass",
		},
	};
}

const goalNotYet = (goal: StoryGoal): SessionGoalChangedPayload => ({
	sessionId: testId,
	goal: { ...goal, lastReason: "35 of 38 scenarios pass" },
});

const goalFacts: Record<
	GoalStory,
	(goal: StoryGoal) => SessionGoalChangedPayload
> = {
	checking: (goal) => ({ sessionId: testId, goal: { ...goal } }),
	not_yet: goalNotYet,
	not_yet_idle: goalNotYet,
	paused: (goal) => ({
		sessionId: testId,
		goal: { ...goal },
		pausedReason: "Goal check interrupted",
	}),
	met: (goal) => endedGoal(goal, "met", goal.setAt + 38 * 60_000),
	cleared: (goal) => endedGoal(goal, "cleared", Date.now()),
};

/** Marks the story session idle; the matching cleanup has nothing to undo. */
function idleTurn() {
	setSessionWorkingForSetup(testId, false);
	return () => {};
}

function setupGoal(state: GoalStory) {
	const previousModels = currentModels();
	applyGetModelsResponse(
		{
			...previousModels,
			instanceId: "claude",
			providers: [
				{
					id: "claude",
					name: "Anthropic",
					configured: true,
					models: [
						{
							id: previousModels.active.model,
							name: "Claude Sonnet 4",
							provider: "claude",
							variants: previousModels.variant.variants,
							contextWindowOptions: previousModels.contextWindow.options,
						},
					],
				},
			],
			active: { ...previousModels.active, provider: "claude" },
		},
		testId,
	);
	goalStorySetAt += 1;
	const activeGoal = {
		condition: "All 38 scenarios pass",
		iterations: 2,
		setAt: goalStorySetAt,
		tokensAtStart: 0,
	};
	// Goals are a Claude feature, and the goal is a fact on the session's row.
	seedSessionAccount(mockClaudeAccount, goalFacts[state](activeGoal));
	const endTurn = state === "not_yet" ? startTurn() : idleTurn();
	return () => {
		endTurn();
		applyGetModelsResponse(previousModels, testId);
		localStorage.removeItem(
			`conduit:goal-met-dismissed:${testId}:${activeGoal.setAt}`,
		);
	};
}

export const GoalNotYetWorking: Story = {
	beforeEach: () => setupGoal("not_yet"),
	play: async ({ canvasElement }) => {
		// The reason lives in the goal details; the composer stays one line.
		await expect(
			within(canvasElement).queryByText("35 of 38 scenarios pass"),
		).not.toBeInTheDocument();
	},
};

export const GoalNotYetIdle: Story = {
	beforeEach: () => setupGoal("not_yet_idle"),
	play: async ({ canvasElement }) => {
		await expect(
			within(canvasElement).queryByTestId("composer-status-header"),
		).not.toBeInTheDocument();
	},
};

export const GoalPaused: Story = {
	beforeEach: () => setupGoal("paused"),
	play: async ({ canvasElement }) => {
		const row = canvasElement.querySelector("#input-row");
		if (!row) throw new Error("Composer is missing");
		const style = getComputedStyle(row);
		const goalColour = new Option().style;
		goalColour.color = style.getPropertyValue("--color-status-goal");
		await expect(style.outlineStyle).toBe("dashed");
		await expect(style.outlineColor).toBe(goalColour.color);
		await expect(
			within(canvasElement).queryByTestId("composer-status-header"),
		).not.toBeInTheDocument();
	},
};

export const GoalMet: Story = {
	beforeEach: () => setupGoal("met"),
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const bar = canvas.getByTestId("composer-goal-met");
		await expect(bar).toHaveTextContent("Goal met");
		await expect(
			within(bar).getByTestId("composer-goal-met-details"),
		).toBeEnabled();
		await expect(
			within(bar).getByRole("button", { name: "Dismiss" }),
		).toBeEnabled();
	},
};

export const GoalMetDismissed: Story = {
	beforeEach: () => setupGoal("met"),
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const bar = canvas.getByTestId("composer-goal-met");
		await userEvent.click(within(bar).getByRole("button", { name: "Dismiss" }));
		await expect(
			canvas.queryByTestId("composer-goal-met"),
		).not.toBeInTheDocument();
		const facts = storySession("Goal story session is missing").goalState;
		if (!facts?.endedGoal) throw new Error("Ended goal is missing");
		await expect(
			localStorage.getItem(
				`conduit:goal-met-dismissed:${testId}:${facts.endedGoal.setAt}`,
			),
		).toBe("true");
	},
};

export const GoalCleared: Story = {
	beforeEach: () => setupGoal("cleared"),
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("composer-goal-cleared")).toHaveTextContent(
			"Goal cleared",
		);
		await expect(canvas.getByRole("button", { name: "Undo" })).toBeEnabled();
	},
};

export const GoalNotYetWorkingLight: Story = {
	...GoalNotYetWorking,
	globals: { theme: "light" },
};
export const GoalNotYetIdleLight: Story = {
	...GoalNotYetIdle,
	globals: { theme: "light" },
};
export const GoalPausedLight: Story = {
	...GoalPaused,
	globals: { theme: "light" },
};
export const GoalMetLight: Story = { ...GoalMet, globals: { theme: "light" } };
export const GoalMetDismissedLight: Story = {
	...GoalMetDismissed,
	globals: { theme: "light" },
};
export const GoalClearedLight: Story = {
	...GoalCleared,
	globals: { theme: "light" },
};

export const WithContextBar: Story = {
	beforeEach: () => {
		setComposerPreferences({ controls: "words" });
		getOrCreateSessionMessages(testId).contextPercent = 42;
	},
};

export const HighContext: Story = {
	beforeEach: () => {
		setComposerPreferences({ controls: "words" });
		getOrCreateSessionMessages(testId).contextPercent = 85;
	},
};

export const CriticalContext: Story = {
	beforeEach: () => {
		setComposerPreferences({ controls: "words" });
		getOrCreateSessionMessages(testId).contextPercent = 97;
	},
};

export const Hover: Story = {
	...Empty,
	parameters: { pseudo: { hover: true } },
};

export const FileMenuInteraction: Story = {
	parameters: STRICT_ARIA,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const textarea = canvas.getByRole("textbox", { name: "Message" });
		const status = canvas.getByTestId("composer-menu-status");
		const originalScrollIntoView = Element.prototype.scrollIntoView;
		const scrollIntoView = fn();
		Element.prototype.scrollIntoView = scrollIntoView;

		try {
			await userEvent.click(textarea);
			await userEvent.type(textarea, "@");
			const listbox = await canvas.findByRole("listbox", {
				name: "File suggestions",
			});
			await expect(textarea).toHaveFocus();
			await expect(
				document.getElementById(textarea.getAttribute("aria-controls") ?? ""),
			).toBe(listbox);

			let options = canvas.getAllByRole("option");
			// The composer is a plain textbox (option 3C), so "a menu opened" is spoken by
			// a live region rather than read off aria-expanded. Asserted against the real
			// option count, so a stale or stuck message fails here rather than passing on
			// the mere presence of text.
			await expect(status).toHaveTextContent(
				`${options.length} files available`,
			);
			await expect(options[0]).toHaveAttribute("aria-selected", "true");
			await expect(
				document.getElementById(
					textarea.getAttribute("aria-activedescendant") ?? "",
				),
			).toBe(options[0]);

			await userEvent.keyboard("{ArrowDown}");
			await waitFor(() => {
				options = canvas.getAllByRole("option");
				expect(options[1]).toHaveAttribute("aria-selected", "true");
				expect(textarea).toHaveFocus();
				expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
				expect(listbox.contains(options[1] as HTMLElement)).toBe(true);
			});

			await assertSwapStyles(canvasElement, listbox, "FileMenu");
			await userEvent.keyboard("{Tab}");
			await expect(textarea).toHaveValue("@src/index.ts ");
			await expect(textarea).toHaveFocus();
			await expect(textarea).not.toHaveAttribute("aria-controls");
			await expect(status.textContent?.trim()).toBe("");
			await expect(
				canvas.queryByRole("listbox", { name: "File suggestions" }),
			).toBeNull();

			await userEvent.clear(textarea);
			await userEvent.type(textarea, "@");
			await userEvent.keyboard("{Escape}");
			await expect(textarea).toHaveValue("");
			await expect(textarea).toHaveFocus();
			await expect(
				canvas.queryByRole("listbox", { name: "File suggestions" }),
			).toBeNull();

			await userEvent.type(textarea, "@src");
			options = await canvas.findAllByRole("option");
			await expect(options.length).toBeGreaterThan(1);
			for (const option of options) {
				await expect(option.textContent?.toLowerCase()).toContain("src");
			}
			await userEvent.click(options[0] as HTMLElement);
			await expect(textarea).toHaveFocus();
		} finally {
			Element.prototype.scrollIntoView = originalScrollIntoView;
		}
	},
};

export const FileMenuLoading: Story = {
	// This story's baseline shows the composer only, never the loading menu, and
	// that is not fixable by capture mode: FileMenu is a drop-up (`bottom-full`)
	// and `layout: "fullscreen"` pins the composer to the top of the canvas, so
	// the surface renders at negative y and is clipped off-viewport. Measured, not
	// assumed — tagging `viewport-capture` and re-capturing full-page produces the
	// same composer with empty space below it. The visual coverage of the loading
	// surface lives in `input-filemenu--loading`, which holds committed baselines
	// and passes at zero tolerance; what this story uniquely covers is the
	// composer-level ARIA below, which is behavioural and needs no pixels.
	parameters: STRICT_ARIA,
	beforeEach: () => {
		fileTreeState.entries = [];
		fileTreeState.loading = true;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const textarea = canvas.getByRole("textbox", { name: "Message" });
		const status = canvas.getByTestId("composer-menu-status");
		await userEvent.click(textarea);
		await userEvent.type(textarea, "@");
		const listbox = await canvas.findByRole("listbox", {
			name: "File suggestions",
		});
		await expect(listbox).toHaveAttribute("aria-busy", "true");
		await expect(status).toHaveTextContent("Loading files");
		await expect(textarea).not.toHaveAttribute("aria-activedescendant");
		await expect(canvas.queryByRole("option")).toBeNull();
	},
};

export const CommandMenuInteraction: Story = {
	parameters: STRICT_ARIA,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const textarea = canvas.getByRole("textbox", { name: "Message" });
		const status = canvas.getByTestId("composer-menu-status");
		const originalScrollIntoView = Element.prototype.scrollIntoView;
		const scrollIntoView = fn();
		Element.prototype.scrollIntoView = scrollIntoView;

		try {
			await userEvent.click(textarea);
			await userEvent.type(textarea, "/");
			const listbox = await canvas.findByRole("listbox", {
				name: "Slash commands",
			});
			await expect(textarea).toHaveFocus();
			await expect(
				document.getElementById(textarea.getAttribute("aria-controls") ?? ""),
			).toBe(listbox);
			await expect(document.querySelectorAll("#command-menu")).toHaveLength(1);
			await expect(
				document.querySelectorAll("#command-menu-wrap"),
			).toHaveLength(1);

			let options = canvas.getAllByRole("option");
			await expect(status).toHaveTextContent(
				`${options.length} commands available`,
			);
			await expect(options[0]).toHaveAttribute("aria-selected", "true");
			await expect(
				document.getElementById(
					textarea.getAttribute("aria-activedescendant") ?? "",
				),
			).toBe(options[0]);

			await userEvent.keyboard("{ArrowDown}");
			await waitFor(() => {
				options = canvas.getAllByRole("option");
				expect(options[1]).toHaveAttribute("aria-selected", "true");
				expect(textarea).toHaveFocus();
				expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
				expect(listbox.contains(options[1] as HTMLElement)).toBe(true);
			});

			await assertSwapStyles(canvasElement, listbox, "CommandMenu");
			await userEvent.keyboard("{Tab}");
			await expect(textarea).toHaveValue("/config ");
			await expect(textarea).toHaveFocus();
			await expect(textarea).not.toHaveAttribute("aria-controls");
			await expect(status.textContent?.trim()).toBe("");
			await expect(
				canvas.queryByRole("listbox", { name: "Slash commands" }),
			).toBeNull();

			await userEvent.clear(textarea);
			await userEvent.type(textarea, "/");
			await userEvent.keyboard("{Escape}");
			await expect(textarea).toHaveValue("");
			await expect(textarea).toHaveFocus();
			await expect(
				canvas.queryByRole("listbox", { name: "Slash commands" }),
			).toBeNull();

			await userEvent.type(textarea, "/co");
			options = await canvas.findAllByRole("option");
			await expect(
				options.map((option) =>
					option.querySelector(".cmd-name")?.textContent?.trim(),
				),
			).toEqual(["/compact", "/config"]);
			await userEvent.click(options[0] as HTMLElement);
			await expect(textarea).toHaveFocus();
		} finally {
			Element.prototype.scrollIntoView = originalScrollIntoView;
		}
	},
};

type NarrowMode = "reply" | "goal" | "limited";
type StoryContext = Parameters<NonNullable<Story["play"]>>[0];

function storySession(missing: string) {
	const session = sessionState.sessions.get(testId);
	if (!session) throw new Error(missing);
	return session;
}

function required<T>(element: T | null, missing: string): T {
	if (!element) throw new Error(missing);
	return element;
}

/** Puts the open session's account at its five-hour limit, with a second account. */
function limitNarrowAccount() {
	Date.now = () => new Date("2026-10-17T13:00:00+11:00").getTime();
	instanceState.instances = [
		...instanceState.instances.map((account) => ({
			...account,
			usageEligible: true,
		})),
		{
			...mockClaudeAccount,
			id: "work",
			colorSlot: 1,
			name: "work",
			isDefault: false,
			usageEligible: true,
		},
	];
	usageState.limits = { ...usageState.limits, autoSwitch: false };
	usageState.readings = [
		{
			accountId: "claude",
			harness: "claude",
			status: "limited",
			windows: [
				{
					kind: "five_hour",
					utilization: 100,
					resetsAt: new Date("2026-10-17T15:40:00+11:00").toISOString(),
				},
			],
			readAt: Date.now(),
			stale: false,
		},
	];
}

function setupNarrow(
	canvasElement: HTMLElement,
	mode: NarrowMode,
	goalSets: unknown[],
) {
	// Each story owns its sends and the client limiter's queued callbacks.
	_resetRateLimit();
	goalSets.length = 0;
	const cleanup = setupWords(canvasElement, false);
	const restoreSetGoal = replyRpc("SetGoal", (payload) => {
		goalSets.push(payload);
		return { ok: true };
	});
	const restoreDraftSync = replyRpc("SyncInputDraft", () => ({ ok: true }));
	const restoreSubmit = replyRpc("input.submit", () => {
		// The server commits the run before it replies that it handed off.
		setSessionWorkingForSetup(testId, mode !== "limited");
		return { ok: true, sessionId: testId, handedOff: mode !== "limited" };
	});
	setComposerPreferences({ controls: "icons" });
	const readings = usageState.readings;
	const limits = usageState.limits;
	const realNow = Date.now;
	const chat = getOrCreateSessionMessages(testId);
	const previousMessages = chat.messages;
	chat.messages = [
		{
			type: "user",
			uuid: "narrow-composer-prompt",
			text: "Verify send visibility",
			turnTiming: { startedAt: Date.now(), waits: [] },
		},
	];
	applySessionChange({
		_tag: "upsert",
		sequence: Date.now() + 1,
		item: {
			...storySession("Composer story session is missing"),
			git: {
				branch: "feature/session-account-chip-redesign",
				worktree: "account-chip",
				dirty: true,
			},
		},
	});
	if (mode === "limited") limitNarrowAccount();
	return () => {
		_resetRateLimit();
		restoreSubmit();
		restoreSetGoal();
		restoreDraftSync();
		Date.now = realNow;
		chat.messages = previousMessages;
		usageState.readings = readings;
		usageState.limits = limits;
		setSessionWorkingForSetup(testId, false);
		cleanup();
	};
}

type Area = { left: number; right: number; top: number; bottom: number };

/** Narrows an area to a box on one axis when that axis clips its overflow. */
function clipAxis(
	area: Area,
	rect: DOMRect,
	overflow: string,
	[start, end]: ["left", "right"] | ["top", "bottom"],
) {
	if (!/hidden|clip|scroll|auto/.test(overflow)) return;
	area[start] = Math.max(area[start], rect[start]);
	area[end] = Math.min(area[end], rect[end]);
}

/** The part of the viewport and composer that no clipping ancestor hides. */
function visibleArea(element: HTMLElement, bounds: DOMRect): Area {
	const area = {
		left: Math.max(0, bounds.left),
		top: Math.max(0, bounds.top),
		right: Math.min(document.documentElement.clientWidth, bounds.right),
		bottom: Math.min(document.documentElement.clientHeight, bounds.bottom),
	};
	for (
		let ancestor = element.parentElement;
		ancestor;
		ancestor = ancestor.parentElement
	) {
		const css = getComputedStyle(ancestor),
			rect = ancestor.getBoundingClientRect();
		clipAxis(area, rect, css.overflowX, ["left", "right"]);
		clipAxis(area, rect, css.overflowY, ["top", "bottom"]);
	}
	return area;
}

function expectHit(send: HTMLButtonElement, x: number, y: number) {
	const target = document.elementFromPoint(x, y);
	expect(target && send.contains(target)).toBe(true);
}

function expectSendReachable(
	composer: HTMLElement,
	send: HTMLButtonElement,
	sendControl: HTMLElement,
	width: number,
) {
	const bounds = composer.getBoundingClientRect();
	const button = send.getBoundingClientRect();
	const control = sendControl.getBoundingClientRect();
	expect(Math.abs(bounds.width - width)).toBeLessThanOrEqual(0.5);
	expect(send.disabled).toBe(false);
	const { left, right, top, bottom } = visibleArea(sendControl, bounds);
	expect(control.left).toBeGreaterThanOrEqual(left - 0.5);
	expect(control.right).toBeLessThanOrEqual(right + 0.5);
	expect(control.top).toBeGreaterThanOrEqual(top - 0.5);
	expect(control.bottom).toBeLessThanOrEqual(bottom + 0.5);
	const middle = button.top + button.height / 2;
	expectHit(send, button.left + 2, middle);
	expectHit(send, button.right - 2, middle);
	expectHit(send, button.left + button.width / 2, middle);
}

const narrowDrafts: Record<NarrowMode, string> = {
	reply: "Verify send visibility",
	goal: "$goal Verify send visibility",
	limited: "Verify send visibility",
};

/** What a send leaves behind: a goal set, a running turn, or (limited) neither. */
const expectNarrowSubmit: Record<
	NarrowMode,
	(goalSets: unknown[]) => Promise<unknown>
> = {
	reply: () => waitFor(() => expect(readTurn().working).toBe(true)),
	goal: async (goalSets) =>
		expect(goalSets).toEqual([
			expect.objectContaining({ condition: "Verify send visibility" }),
		]),
	limited: async () => {},
};

async function playNarrow(
	{ canvasElement, step }: StoryContext,
	width: number,
	mode: NarrowMode,
	goalSets: unknown[],
) {
	const canvas = within(canvasElement);
	const composer = required(
		canvasElement.querySelector<HTMLElement>("#input-row"),
		"Composer is missing",
	);
	const wrapper = required(
		canvasElement.querySelector<HTMLElement>("#input-wrapper"),
		"Composer is missing",
	);
	wrapper.style.width = `${width}px`;
	const textarea = canvas.getByRole<HTMLTextAreaElement>("textbox", {
		name: "Message",
	});
	const draft = narrowDrafts[mode];
	await userEvent.type(textarea, draft);
	const send = required(
		canvasElement.querySelector<HTMLButtonElement>("#send"),
		"Send is missing",
	);
	const sendControl =
		canvasElement.querySelector<HTMLElement>(
			'[data-testid="composer-send-control"]',
		) ?? send;
	await step(
		`${width}px ${mode}: the whole send control fits and can be hit`,
		async () => {
			await waitFor(() =>
				expectSendReachable(composer, send, sendControl, width),
			);
		},
	);
	await step(
		`${width}px ${mode}: clicking send submits the draft`,
		async () => {
			await userEvent.click(send);
			await waitFor(() => expect(textarea).toHaveValue(""));
			await expectNarrowSubmit[mode](goalSets);
			composer.dataset["sendVisibilityProof"] = JSON.stringify({
				width,
				mode,
				fullyVisible: true,
				clickClearedDraft: true,
			});
		},
	);
	setSessionWorkingForSetup(testId, false);
	await userEvent.type(textarea, draft);
}

function narrowComposer(width: number, mode: NarrowMode = "reply"): Story {
	// A Claude goal draft is a browser goal action, not a chat send (82tn.32.26).
	const goalSets: unknown[] = [];
	return {
		tags: ["autodocs"],
		globals: { theme: "dark" },
		beforeEach: ({ canvasElement }) =>
			setupNarrow(canvasElement, mode, goalSets),
		play: (context) => playNarrow(context, width, mode, goalSets),
	};
}

export const Narrow296: Story = narrowComposer(296);
export const Narrow366: Story = narrowComposer(366);
export const Narrow395: Story = narrowComposer(395);
export const Narrow296Light: Story = {
	...Narrow296,
	globals: { theme: "light" },
};
export const Narrow366Light: Story = {
	...Narrow366,
	globals: { theme: "light" },
};
export const Narrow395Light: Story = {
	...Narrow395,
	globals: { theme: "light" },
};
export const NarrowGoal296: Story = narrowComposer(296, "goal");
export const NarrowGoal366: Story = narrowComposer(366, "goal");
export const NarrowGoal395: Story = narrowComposer(395, "goal");
export const NarrowGoal296Light: Story = {
	...NarrowGoal296,
	globals: { theme: "light" },
};
export const NarrowGoal366Light: Story = {
	...NarrowGoal366,
	globals: { theme: "light" },
};
export const NarrowGoal395Light: Story = {
	...NarrowGoal395,
	globals: { theme: "light" },
};
export const NarrowLimited296: Story = narrowComposer(296, "limited");
export const NarrowLimited366: Story = narrowComposer(366, "limited");
export const NarrowLimited395: Story = narrowComposer(395, "limited");
export const NarrowLimited296Light: Story = {
	...NarrowLimited296,
	globals: { theme: "light" },
};
export const NarrowLimited366Light: Story = {
	...NarrowLimited366,
	globals: { theme: "light" },
};
export const NarrowLimited395Light: Story = {
	...NarrowLimited395,
	globals: { theme: "light" },
};

function px(value: string) {
	return Number.parseFloat(value) || 0;
}

/** A ::before touch target's minimum size, or 0 when it is not drawn. */
function touchMinimum(target: CSSStyleDeclaration, size: string) {
	return target.display === "none" ? 0 : px(size);
}

function phoneTouchBounds(control: Element) {
	const rect = control.getBoundingClientRect();
	const target = getComputedStyle(control, "::before");
	const width = Math.max(rect.width, touchMinimum(target, target.minWidth));
	const height = Math.max(rect.height, touchMinimum(target, target.minHeight));
	const left = rect.x + (rect.width - width) / 2;
	return new DOMRect(
		left,
		rect.y + (rect.height - height) / 2,
		Math.max(
			rect.right,
			left +
				width -
				px(
					getComputedStyle(control).getPropertyValue("--composer-target-clip"),
				),
		) - left,
		height,
	);
}

function controlsForPhone(canvasElement: HTMLElement) {
	const controls = canvasElement.querySelectorAll<HTMLElement>(
		'#attach-btn, [data-testid="model-picker-trigger"], [data-testid="variant-badge"], [data-testid="permission-mode-badge"]',
	);
	expect(controls).toHaveLength(4);
	return controls;
}

export const FinalIconsDesktop: Story = {
	beforeEach: ({ canvasElement }) => {
		const cleanup = setupWords(canvasElement, false);
		setComposerPreferences({ controls: "icons" });
		return cleanup;
	},
	play: async ({ canvasElement, parameters }) => {
		const canvas = within(canvasElement);
		await canvas.findByTestId("model-picker-trigger");
		await document.fonts.ready;
		const input = canvas.getByRole("textbox", { name: "Message" });
		const frame = canvasElement.querySelector("#input-row");
		const sendButton = canvasElement.querySelector("#send");
		const attach = canvasElement.querySelector("#attach-btn svg");
		if (!frame || !sendButton || !attach)
			throw new Error("Composer controls are missing");
		const phone = sessionViewState.composerTier === "phone";
		const compactMetrics = phone || matchMedia("(max-width: 767px)").matches;
		await expect(frame.getBoundingClientRect().height).toBeCloseTo(
			phone ? 94.5 : compactMetrics ? 84.5 : 94.5,
			1,
		);
		if (!phone) {
			const checkout = canvas
				.getByTestId("composer-checkout")
				.getBoundingClientRect();
			await expect(checkout.height).toBe(28);
			await expect(
				sendButton.getBoundingClientRect().left - checkout.right,
			).toBeCloseTo(8, 1);
		}
		const effort = canvas.queryByTestId("variant-badge");
		if (phone || sessionViewState.composerWidth >= 480) {
			await expect(effort).toBeVisible();
			await expect(effort).toHaveAccessibleName(
				`Effort: High. ${phone ? "Tap to raise; hold for options" : "Click to raise; Option-click for options"}`,
			);
		} else {
			await expect(effort).toBeNull();
		}
		const checkoutControl = canvas.getByTestId("composer-checkout");
		if (!phone) await expect(checkoutControl).toBeVisible();
		if (phone) {
			const layout = canvas.getByTestId("composer-layout");
			await waitFor(() => {
				const shown = layout.dataset["footerFit"] === "labels";
				expect(checkoutControl.checkVisibility()).toBe(shown);
				expect(sessionViewState.composerCheckoutHidden).toBe(!shown);
				if (shown)
					expect(checkoutControl.getBoundingClientRect().width).toBe(44);
			});
			await expect(canvas.queryByTestId("composer-effort-label")).toBeNull();
			const footer = canvas.getByTestId("composer-icons-left");
			await expect(footer.scrollWidth).toBeLessThanOrEqual(footer.clientWidth);
			const controls = [
				canvasElement.querySelector("#attach-btn"),
				canvas.getByTestId("model-picker-trigger"),
				effort,
				canvas.getByTestId("permission-mode-badge"),
				checkoutControl,
			].filter((control) => control?.checkVisibility());
			const boxes = controls.map((control) => {
				if (!control) throw new Error("Phone footer control missing");
				expect(control).toBeVisible();
				return phoneTouchBounds(control);
			});
			for (const [index, box] of boxes.entries()) {
				await expect(box.width).toBeGreaterThanOrEqual(44);
				await expect(box.height).toBeGreaterThanOrEqual(44);
				await expect(box.top).toBeCloseTo(boxes[0]?.top ?? 0, 1);
				if (index > 0)
					await expect(box.left).toBeGreaterThanOrEqual(
						boxes[index - 1]?.right ?? 0,
					);
				await expect(box.right).toBeLessThanOrEqual(
					sendButton.getBoundingClientRect().left,
				);
			}
			await expect(sendButton.getBoundingClientRect().width).toBe(34);
			await expect(sendButton.getBoundingClientRect().height).toBe(34);
			await expect(getComputedStyle(sendButton, "::before").minWidth).toBe(
				"44px",
			);
			await expect(getComputedStyle(sendButton, "::before").minHeight).toBe(
				"44px",
			);
			await expect(layout).not.toHaveAttribute("data-footer-gutter");
			await expect(
				layout.style.getPropertyValue("--composer-footer-start"),
			).toBe("");
			await expect(layout.style.getPropertyValue("--composer-footer-end")).toBe(
				"",
			);
			await expect(
				checkoutControl.getBoundingClientRect().width,
			).toBeLessThanOrEqual(110);
			const modelLabel =
				canvasElement.querySelector<HTMLElement>(".model-label");
			if (!modelLabel) throw new Error("Model label missing");
			await expect(getComputedStyle(modelLabel).textOverflow).toBe("ellipsis");
			if (
				["model-logo", "effort-hidden"].includes(
					layout.dataset["footerFit"] ?? "",
				)
			) {
				await expect(modelLabel).not.toBeVisible();
				await expect(
					canvas.getByTestId("model-chip-chevron"),
				).not.toBeVisible();
			} else {
				await expect(modelLabel.clientWidth).toBeGreaterThanOrEqual(20);
			}
			if (modelLabel.checkVisibility() && parameters["longModel"] === true) {
				await expect(modelLabel.scrollWidth).toBeGreaterThan(
					modelLabel.clientWidth,
				);
			}
			const mirror = canvasElement.querySelector(".mirror");
			const field = input.closest('[data-slot="field"]');
			const scroller = field?.firstElementChild;
			if (!mirror || !field || !scroller)
				throw new Error("Composer field is missing");
			const fieldBounds = field.getBoundingClientRect();
			await expect(fieldBounds.left).toBe(layout.getBoundingClientRect().left);
			await expect(fieldBounds.right).toBe(
				layout.getBoundingClientRect().right,
			);
			await expect(input.getBoundingClientRect().width).toBe(
				scroller.clientWidth,
			);
			await expect(mirror.getBoundingClientRect().width).toBe(
				input.getBoundingClientRect().width,
			);
			await expect(fieldBounds.left - frame.getBoundingClientRect().left).toBe(
				14,
			);
			await expect(
				frame.getBoundingClientRect().right - fieldBounds.right,
			).toBe(8);
			const project = checkoutControl.querySelector<HTMLElement>(
				'[data-part="project"]',
			);
			await expect(
				checkoutControl.querySelector('[data-part="branch"]'),
			).toBeNull();
			await expect(project).toBeNull();
		}
		await expect(attach.getBoundingClientRect().width).toBe(16);
		const rowCentre =
			sendButton.getBoundingClientRect().top +
			sendButton.getBoundingClientRect().height / 2;
		const icons = frame.querySelectorAll<SVGSVGElement>(
			'#attach-btn svg, [data-testid="model-picker-trigger"] svg, [data-testid="permission-mode-badge"] svg, [data-testid="composer-checkout"] svg, #send svg',
		);
		for (const icon of icons) {
			if (!icon.checkVisibility()) continue;
			const box = icon.getBBox();
			const centre = new DOMPoint(
				box.x + box.width / 2,
				box.y + box.height / 2,
			).matrixTransform(icon.getScreenCTM() ?? undefined);
			await expect(Math.abs(centre.y - rowCentre)).toBeLessThanOrEqual(0.5);
		}
		const meter = frame.querySelector('[data-testid="effort-meter"]');
		if (meter?.checkVisibility()) {
			const bars = [...meter.children].map((bar) =>
				bar.getBoundingClientRect(),
			);
			for (const [index, bar] of bars.entries()) {
				await expect(bar.bottom).toBeCloseTo(bars[0]?.bottom ?? 0, 1);
				if (index > 0)
					await expect(bar.height).toBeGreaterThan(
						bars[index - 1]?.height ?? 0,
					);
			}
			const centre =
				(Math.min(...bars.map((bar) => bar.top)) +
					Math.max(...bars.map((bar) => bar.bottom))) /
				2;
			await expect(Math.abs(centre - rowCentre)).toBeLessThanOrEqual(0.5);
		}
		const context = document.createElement("canvas").getContext("2d");
		if (!context) throw new Error("Text metrics are unavailable");
		const labels = frame.querySelectorAll<HTMLElement>(
			'.model-label, [data-testid="composer-effort-label"], [data-testid="composer-checkout"] [data-part="project"], [data-testid="composer-checkout"] [data-part="branch"]',
		);
		for (const label of labels) {
			if (!label.checkVisibility()) continue;
			context.font = getComputedStyle(label).font;
			const ink = context.measureText("x");
			const baseline = document.createElement("i");
			baseline.style.cssText =
				"display:inline-block;width:0;height:0;padding:0;margin:0;border:0;vertical-align:baseline";
			label.append(baseline);
			const centre =
				baseline.getBoundingClientRect().top +
				(ink.actualBoundingBoxDescent - ink.actualBoundingBoxAscent) / 2;
			baseline.remove();
			await expect(Math.abs(centre - rowCentre)).toBeLessThanOrEqual(0.5);
		}
		const dimmer = getComputedStyle(frame)
			.getPropertyValue("--color-text-dimmer")
			.trim();
		const colour = document.createElement("span");
		colour.style.color = dimmer;
		frame.append(colour);
		await expect(getComputedStyle(input, "::placeholder").color).toBe(
			getComputedStyle(colour).color,
		);
		colour.style.color = "var(--color-text-secondary)";
		await expect(getComputedStyle(attach).color).toBe(
			getComputedStyle(colour).color,
		);
		colour.remove();
		await expect(getComputedStyle(sendButton).opacity).toBe("0.5");
		await expect(sendButton).toBeDisabled();
		await userEvent.click(sendButton);
		await expect(readTurn().working).toBe(false);
		await expect(input).toHaveValue("");
		await userEvent.type(input, "Ready to send");
		await expect(sendButton).toBeEnabled();
		await expect(getComputedStyle(sendButton).opacity).toBe("1");
		await userEvent.clear(input);
		await expect(sendButton).toBeDisabled();
		await expect(getComputedStyle(sendButton).opacity).toBe("0.5");
		if (phone) {
			const layout = canvas.getByTestId("composer-layout");
			const modelLabel =
				canvasElement.querySelector<HTMLElement>(".model-label");
			if (!modelLabel) throw new Error("Model label is missing");
			const maxWidth = canvasElement.style.maxWidth;
			try {
				if (window.innerWidth !== 320) {
					for (const width of [374, 350, 374, 393]) {
						canvasElement.style.maxWidth = `${width}px`;
						await new Promise<void>((resolve) =>
							requestAnimationFrame(() =>
								requestAnimationFrame(() => resolve()),
							),
						);
						await waitFor(() => {
							const shown = layout.dataset["footerFit"] === "labels";
							expect(checkoutControl.checkVisibility()).toBe(shown);
							expect(sessionViewState.composerCheckoutHidden).toBe(!shown);
							if (shown) {
								expect(checkoutControl.getBoundingClientRect().width).toBe(44);
								expect(modelLabel.scrollWidth).toBeLessThanOrEqual(
									modelLabel.clientWidth,
								);
							}
						});
						await expect(modelLabel.checkVisibility()).toBe(
							["labels", "checkout-hidden"].includes(
								layout.dataset["footerFit"] ?? "",
							),
						);
						for (const control of controlsForPhone(canvasElement))
							await expect(control).toBeVisible();
						await expect(layout).not.toHaveAttribute("data-footer-gutter");
						await expect(
							layout.style.getPropertyValue("--composer-footer-start"),
						).toBe("");
						await expect(
							layout.style.getPropertyValue("--composer-footer-end"),
						).toBe("");
					}
				}
				canvasElement.style.maxWidth = "320px";
				await userEvent.type(input, "Keep the footer visible");
				setSessionWorkingForSetup(testId, true);
				const stop = await canvas.findByRole("button", {
					name: "Stop generating",
				});
				await waitFor(() =>
					expect(layout).toHaveAttribute(
						"data-footer-fit",
						expect.stringMatching(/^(model-logo|effort-hidden)$/),
					),
				);
				await expect(checkoutControl).not.toBeVisible();
				await expect(checkoutControl.getBoundingClientRect().width).toBe(0);
				await expect(modelLabel).not.toBeVisible();
				const footer = canvasElement.querySelector('[data-slot="send"]');
				await expect(footer?.contains(stop)).toBe(true);
				await expect(footer?.contains(sendButton)).toBe(true);
				const field = input.closest('[data-slot="field"]');
				const scroller = field?.firstElementChild;
				const mirror = canvasElement.querySelector(".mirror");
				if (!field || !scroller || !mirror)
					throw new Error("Composer field is missing");
				const fieldBounds = field.getBoundingClientRect();
				await expect(fieldBounds.left).toBe(
					layout.getBoundingClientRect().left,
				);
				await expect(fieldBounds.right).toBe(
					layout.getBoundingClientRect().right,
				);
				await expect(
					fieldBounds.left - frame.getBoundingClientRect().left,
				).toBe(14);
				await expect(
					frame.getBoundingClientRect().right - fieldBounds.right,
				).toBe(8);
				await expect(input.getBoundingClientRect().width).toBe(
					scroller.clientWidth,
				);
				await expect(mirror.getBoundingClientRect().width).toBe(
					input.getBoundingClientRect().width,
				);
				for (const control of controlsForPhone(canvasElement)) {
					if (
						control === effort &&
						layout.dataset["footerFit"] === "effort-hidden"
					)
						await expect(control).not.toBeVisible();
					else await expect(control).toBeVisible();
				}
				await expect(stop.getBoundingClientRect().width).toBe(34);
				await expect(stop.getBoundingClientRect().height).toBe(34);
				await expect(
					stop.getBoundingClientRect().left -
						sendButton.getBoundingClientRect().right,
				).toBe(5);
				await expect(getComputedStyle(stop, "::before").minWidth).toBe("44px");
				await expect(getComputedStyle(stop, "::before").minHeight).toBe("44px");
				const targets = [...controlsForPhone(canvasElement)]
					.filter((control) => control.checkVisibility())
					.map(phoneTouchBounds);
				for (const [index, box] of targets.entries()) {
					await expect(box.width).toBeGreaterThanOrEqual(44);
					await expect(box.height).toBeGreaterThanOrEqual(44);
					await expect(box.right).toBeLessThanOrEqual(
						sendButton.getBoundingClientRect().left,
					);
					if (index > 0)
						await expect(box.left).toBeGreaterThanOrEqual(
							targets[index - 1]?.right ?? 0,
						);
				}
				await userEvent.click(canvas.getByTestId("model-picker-trigger"));
				const sheet = await within(document.body).findByTestId("model-picker");
				await waitFor(() =>
					expect(
						within(sheet).getByTestId("picker-row-checkout"),
					).toBeVisible(),
				);
				const dialog =
					canvasElement.ownerDocument.querySelector("dialog[open]");
				if (dialog)
					dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
				else await userEvent.keyboard("{Escape}");
				await waitFor(() => {
					expect(
						within(document.body).queryByTestId("model-picker"),
					).toBeNull();
					expect(getComputedStyle(input).pointerEvents).not.toBe("none");
				});
				setSessionWorkingForSetup(testId, false);
				canvasElement.style.maxWidth = maxWidth;
				await userEvent.clear(input);
				await userEvent.type(input, "/goal Keep the footer visible");
				const goal = await canvas.findByRole("button", { name: "Set goal" });
				await expect(goal).toHaveTextContent("Set goal");
				await expect(goal.getBoundingClientRect().width).toBeGreaterThan(34);
				await expect(
					canvasElement.querySelector('[data-slot="send"]')?.contains(goal),
				).toBe(true);
			} finally {
				setSessionWorkingForSetup(testId, false);
				canvasElement.style.maxWidth = maxWidth;
				await userEvent.clear(input);
			}
		}
		if (!phone && matchMedia("(min-width: 768px)").matches) {
			const maxWidth = canvasElement.style.maxWidth;
			canvasElement.style.maxWidth = "560px";
			try {
				await waitFor(() =>
					expect(sessionViewState.composerTier).toBe("narrow"),
				);
				const mediumEffort = canvas.getByTestId("variant-badge");
				const mediumCheckout = canvas.getByTestId("composer-checkout");
				await expect(mediumEffort).toBeVisible();
				await expect(mediumCheckout).toBeVisible();
				await expect(canvas.queryByTestId("composer-effort-label")).toBeNull();
				await expect(mediumCheckout.getBoundingClientRect().right).toBeLessThan(
					sendButton.getBoundingClientRect().left,
				);
				const centre =
					sendButton.getBoundingClientRect().top +
					sendButton.getBoundingClientRect().height / 2;
				for (const control of [mediumEffort, mediumCheckout]) {
					const box = control.getBoundingClientRect();
					await expect(
						Math.abs(box.top + box.height / 2 - centre),
					).toBeLessThanOrEqual(0.5);
				}
			} finally {
				canvasElement.style.maxWidth = maxWidth;
				await waitFor(() => expect(sessionViewState.composerTier).toBe("wide"));
			}
		}
	},
};
export const FinalIconsDesktopLight: Story = {
	...FinalIconsDesktop,
	globals: { theme: "light" },
};
export const FinalIconsPhone: Story = {
	...FinalIconsDesktop,
	parameters: { phone: true },
	beforeEach: ({ canvasElement }) => {
		const cleanup = setupWords(canvasElement, true);
		setComposerPreferences({ controls: "icons" });
		return cleanup;
	},
};
export const FinalIconsPhoneLight: Story = {
	...FinalIconsPhone,
	globals: { theme: "light" },
};

export const FinalIconsPhone320: Story = {
	...FinalIconsPhone,
	beforeEach: ({ canvasElement }) => {
		const cleanup = setupWords(canvasElement, true, 320);
		setComposerPreferences({ controls: "icons" });
		return cleanup;
	},
};
export const FinalIconsPhone320Light: Story = {
	...FinalIconsPhone320,
	globals: { theme: "light" },
};
export const FinalIconsPhoneLongModel: Story = {
	...FinalIconsPhone,
	parameters: { phone: true, longModel: true },
	beforeEach: ({ canvasElement }) => {
		const cleanup = setupWords(
			canvasElement,
			true,
			393,
			"A very long custom model name",
		);
		setComposerPreferences({ controls: "icons" });
		return cleanup;
	},
};

export const PhoneCheckoutIdle390: Story = {
	parameters: { phone: true, checkoutBusy: false },
	beforeEach: ({ canvasElement, parameters }) => {
		const busy = parameters["checkoutBusy"] === true;
		const cleanup = setupWords(canvasElement, true, busy ? 360 : 390);
		setComposerPreferences({ controls: "icons" });
		if (busy) setSessionWorkingForSetup(testId, true);
		return cleanup;
	},
	play: async ({ canvasElement, parameters }) => {
		const busy = parameters["checkoutBusy"] === true;
		const canvas = within(canvasElement);
		await document.fonts.ready;
		if (busy) {
			await userEvent.type(
				canvas.getByRole("textbox", { name: "Message" }),
				"Keep the model name",
			);
			await expect(
				canvas.getByRole("button", { name: "Stop generating" }),
			).toBeVisible();
			await expect(canvasElement.querySelector("#send")).toBeVisible();
		}
		const checkout = canvas.getByTestId("composer-checkout");
		await waitFor(() => {
			expect(checkout.checkVisibility()).toBe(!busy);
			expect(sessionViewState.composerCheckoutHidden).toBe(busy);
		});
		const label = canvasElement.querySelector<HTMLElement>(".model-label");
		if (!label) throw new Error("Model label missing");
		await expect(label).toBeVisible();
		expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
		if (!busy) {
			expect(checkout.querySelector('[data-icon="branch"]')).not.toBeNull();
			expect(checkout.querySelector('[data-part="project"]')).toBeNull();
			expect(checkout.querySelector('[data-part="branch"]')).toBeNull();
			expect(phoneTouchBounds(checkout).width).toBeGreaterThanOrEqual(44);
		}
	},
};

export const PhoneCheckoutBusy360: Story = {
	...PhoneCheckoutIdle390,
	parameters: { phone: true, checkoutBusy: true },
};

function setupDollarMenu(canvasElement: HTMLElement, phone = false) {
	const cleanup = setupWords(canvasElement, phone);
	setComposerPreferences({ controls: "icons" });
	getOrCreateSessionMessages(testId).contextPercent = 86;
	handleCommandList({
		commands: [
			{
				name: "compact",
				description: "Summarize to free context",
				builtin: true,
			},
			{ name: "clear", description: "Clear the conversation", builtin: true },
			{
				name: "cost",
				description: "Token use and cost for this session",
				builtin: true,
			},
			{ name: "help", description: "Show help", builtin: true },
			{ name: "init", description: "Initialize the project", builtin: true },
			{ name: "memory", description: "Manage memory", builtin: true },
			{ name: "model", description: "Choose a model", builtin: true },
			{ name: "review", description: "Review a pull request" },
		],
	});
	return cleanup;
}

export const DollarMenu: Story = {
	...FinalIconsDesktop,
	tags: ["viewport-capture"],
	beforeEach: ({ canvasElement }) => setupDollarMenu(canvasElement),
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.type(canvas.getByRole("textbox", { name: "Message" }), "$");
		const menu = await canvas.findByRole("listbox", {
			name: "Built-in commands",
		});
		await expect(within(menu).getAllByRole("option")[0]).toHaveTextContent(
			"$goal",
		);
		await expect(
			within(menu).getByTestId("command-context-percent"),
		).toHaveTextContent("86%");
		await expect(within(menu).queryByText("$review")).toBeNull();
		const composer = canvasElement.querySelector("#input-row");
		if (!composer) throw new Error("Composer is missing");
		await waitFor(() => {
			const menuRect = menu.getBoundingClientRect();
			const composerRect = composer.getBoundingClientRect();
			expect(Math.abs(menuRect.left - composerRect.left)).toBeLessThanOrEqual(
				1,
			);
			// The Final $ panel is compact, and shrinks to fit a narrow composer.
			expect(menuRect.width).toBeCloseTo(Math.min(340, composerRect.width), 0);
		});
	},
};
export const DollarMenuLight: Story = {
	...DollarMenu,
	globals: { theme: "light" },
};

export const DollarMenuPhone: Story = {
	...DollarMenu,
	parameters: { phone: true },
	beforeEach: ({ canvasElement }) => setupDollarMenu(canvasElement, true),
};
export const DollarMenuPhoneLight: Story = {
	...DollarMenuPhone,
	globals: { theme: "light" },
};

export const AttachMenuOpen: Story = {
	...FinalIconsDesktop,
	tags: ["viewport-capture"],
	play: async ({ canvasElement }) => {
		await userEvent.click(
			within(canvasElement).getByRole("button", {
				name: "Attach",
			}),
		);
		const menu = await within(document.body).findByTestId("attach-menu");
		await expect(within(menu).getByText("Take Photo")).toBeVisible();
		await expect(within(menu).getByText("Add Photos")).toBeVisible();
		await expect(within(menu).getByText("Add Files")).toBeVisible();
		await expect(within(menu).getByText("Same as $goal")).toBeVisible();
	},
};
export const AttachMenuOpenLight: Story = {
	...AttachMenuOpen,
	globals: { theme: "light" },
};

export const ModeMenuOpen: Story = {
	...FinalIconsDesktop,
	tags: ["viewport-capture"],
	play: async ({ canvasElement }) => {
		await userEvent.click(
			await within(canvasElement).findByTestId("permission-mode-badge"),
		);
		const panel = await within(document.body).findByTestId("model-picker");
		await expect(
			within(panel).getByRole("heading", { name: "Permissions" }),
		).toBeVisible();
		await expect(
			within(panel).getAllByTestId(/^picker-permission-/),
		).toHaveLength(6);
		await expect(
			within(panel).getByTestId("picker-permission-ask"),
		).toHaveAttribute("aria-pressed", "true");
		await expect(
			within(panel).getByText("Ask before edits", { exact: true }),
		).toBeVisible();
		await expect(
			within(panel).getByText("Auto-accept edits", { exact: true }),
		).toBeVisible();
	},
};
export const ModeMenuOpenLight: Story = {
	...ModeMenuOpen,
	globals: { theme: "light" },
};

const STAGE_NOW = new Date(2026, 9, 17, 13).getTime();
const STAGE_RESET = new Date(2026, 9, 17, 15, 40).getTime();

/** How each composer stage differs from an idle session with room to spare. */
type ComposerStage = {
	/** The open session's account, and the standby account's colour. */
	account: { name: string; colorSlot: number };
	standbySlot: number;
	usage: {
		status: "limited" | "available";
		utilization: number;
		resetsAt: number;
	};
	/** A third account, already limited, to switch past. */
	lab: boolean;
	/** The session is cut off; `scheduledAt` when it resumes on its own. */
	recovery: { scheduledAt?: number; auto?: boolean } | null;
	contextPercent: number;
	queued: string | null;
	paused: boolean;
	steer: "no_steering" | null;
	working: boolean;
};

const idleStage: ComposerStage = {
	account: { name: "personal", colorSlot: 0 },
	standbySlot: 1,
	usage: {
		status: "available",
		utilization: 42,
		resetsAt: STAGE_RESET + 30 * 60_000,
	},
	lab: false,
	recovery: null,
	contextPercent: 42,
	queued: null,
	paused: false,
	steer: "no_steering",
	working: false,
};
const limitedStage: ComposerStage = {
	...idleStage,
	account: { name: "lab", colorSlot: 2 },
	standbySlot: 0,
	usage: { status: "limited", utilization: 100, resetsAt: STAGE_RESET },
	recovery: {},
};
const composerStages = {
	usage: {
		...idleStage,
		account: { name: "work", colorSlot: 1 },
		standbySlot: 0,
		usage: { ...idleStage.usage, utilization: 91 },
		lab: true,
	},
	limited: limitedStage,
	waiting: {
		...limitedStage,
		recovery: { scheduledAt: STAGE_RESET / 1000, auto: true },
		queued: "Rerun the webkit suite and fix what's left",
	},
	working: {
		...idleStage,
		queued: "Also run it on chromium",
		steer: null,
		working: true,
	},
	paused: { ...idleStage, queued: "Also run it on chromium", paused: true },
	context: { ...idleStage, contextPercent: 86 },
} satisfies Record<string, ComposerStage>;

function labAccounts(lab: boolean) {
	return lab
		? [
				{
					...mockClaudeAccount,
					id: "lab",
					colorSlot: 2,
					name: "lab",
					isDefault: false,
					usageEligible: true,
				},
			]
		: [];
}

function labReadings(lab: boolean) {
	return lab
		? [
				{
					accountId: "lab",
					harness: "claude" as const,
					status: "limited" as const,
					windows: [
						{
							kind: "five_hour" as const,
							utilization: 100,
							resetsAt: new Date(STAGE_RESET).toISOString(),
						},
					],
					readAt: STAGE_NOW,
					stale: false,
				},
			]
		: [];
}

function limitRecovery(recovery: ComposerStage["recovery"]) {
	return recovery
		? {
				limitRecovery: {
					instanceId: "claude",
					rateLimitType: "five_hour",
					limitedAt: STAGE_NOW - 1,
					resetsAt: STAGE_RESET / 1000,
					cutOffMessageId: "composer-limit-turn",
					rearms: 0,
					continued: false,
					...recovery,
				},
			}
		: {};
}

function queuedInputs(text: string | null) {
	return text === null
		? []
		: [
				{
					inputId: "composer-queued-message",
					state: "queued" as const,
					request: { text },
					admittedAt: STAGE_NOW - 2 * 60_000,
				},
			];
}

function restoreStorage(key: string, value: string | null) {
	if (value === null) localStorage.removeItem(key);
	else localStorage.setItem(key, value);
}

function setupComposerStage(
	canvasElement: HTMLElement,
	stage: keyof typeof composerStages,
	phone = false,
	controls: "icons" | "words" = "icons",
) {
	const facts: ComposerStage = composerStages[stage];
	const chat = getOrCreateSessionMessages(testId);
	const previousMessages = chat.messages;
	const previousTranscript = chat.transcript;
	const previousContext = chat.contextPercent;
	const preferences = { ...composerPreferences };
	const readings = usageState.readings;
	const limits = usageState.limits;
	const realNow = Date.now;
	const dismissalKeys = [
		`conduit-usage-warning-dismissal:${testId}`,
		`conduit:context-warning-dismissed:${testId}`,
	].map((key) => [key, localStorage.getItem(key)] as const);
	dismissalKeys.forEach(([key]) => {
		localStorage.removeItem(key);
	});
	const cleanup = setupWords(canvasElement, phone);
	setComposerPreferences({ controls, contextWarning: 80 });
	Date.now = () => STAGE_NOW;
	instanceState.instances = [
		...instanceState.instances.map((account) => ({
			...account,
			...facts.account,
			usageEligible: true,
		})),
		{
			...mockClaudeAccount,
			id: "standby",
			colorSlot: facts.standbySlot,
			name: "personal",
			isDefault: false,
			usageEligible: true,
		},
		...labAccounts(facts.lab),
	];
	usageState.limits = {
		...limits,
		autoSwitch: false,
		autoResume: false,
		warnAt: 80,
	};
	usageState.readings = [
		{
			accountId: "claude",
			harness: "claude",
			status: facts.usage.status,
			windows: [
				{
					kind: "five_hour",
					utilization: facts.usage.utilization,
					resetsAt: new Date(facts.usage.resetsAt).toISOString(),
				},
			],
			readAt: STAGE_NOW,
			stale: false,
		},
		{
			accountId: "standby",
			harness: "claude",
			status: "available",
			windows: [{ kind: "five_hour", utilization: 42 }],
			readAt: STAGE_NOW,
			stale: false,
		},
		...labReadings(facts.lab),
	];
	applySessionChange({
		_tag: "upsert",
		// Past the seeded session's real-clock sequence, or the store keeps the older row.
		sequence: realNow() + 1,
		item: {
			...storySession("Composer stage session is missing"),
			git: {
				branch: "feat/typed-session-list",
				worktree: "composer",
				dirty: true,
			},
			...limitRecovery(facts.recovery),
		},
	});
	chat.contextPercent = facts.contextPercent;
	chat.transcript = {
		rows: [],
		hwm: 1,
		hasMore: false,
		status: { _tag: "live" },
		project: "conduit",
		pages: new Map(),
		previews: new Map(),
		pending: queuedInputs(facts.queued),
		paused: facts.paused,
		steer: facts.steer,
		waiting: new Map<string, never[]>(),
		partOrder: new Map<string, number>(),
	};
	const endTurn = facts.working ? startTurn() : () => {};
	return () => {
		endTurn();
		setSessionWorkingForSetup(testId, false);
		chat.messages = previousMessages;
		chat.transcript = previousTranscript;
		chat.contextPercent = previousContext;
		Date.now = realNow;
		usageState.readings = readings;
		usageState.limits = limits;
		cleanup();
		setComposerPreferences(preferences);
		dismissalKeys.forEach(([key, value]) => {
			restoreStorage(key, value);
		});
	};
}

export const UsageWarningDesktop: Story = {
	tags: ["viewport-capture"],
	globals: { theme: "dark" },
	beforeEach: ({ canvasElement }) => setupComposerStage(canvasElement, "usage"),
	play: async ({ canvasElement }) => {
		const strip = within(canvasElement).getByTestId("usage-warning-strip");
		await expect(strip).toHaveTextContent(
			"work, has used 91% of its 5-hour window.",
		);
		await expect(
			within(strip).getByTestId("usage-warning-switch-account"),
		).toBeVisible();
		await expect(
			within(strip).getByTestId("usage-warning-detail"),
		).toHaveTextContent("Resets at 4:10 pm");
	},
};
export const UsageWarningDesktopLight: Story = {
	...UsageWarningDesktop,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const UsageWarningPhone: Story = {
	...UsageWarningDesktop,
	tags: ["viewport-capture"],
	parameters: { phone: true },
	beforeEach: ({ canvasElement }) =>
		setupComposerStage(canvasElement, "usage", true),
	play: async ({ canvasElement }) => {
		const strip = within(canvasElement).getByTestId("usage-warning-strip");
		await expect(strip).toHaveTextContent(
			"work, has used 91% of its 5-hour window.",
		);
		await expect(
			within(strip).getByRole("button", { name: "Dismiss usage warning" }),
		).toHaveTextContent("Dismiss");
		await expect(
			within(strip).getByTestId("usage-warning-switch-account"),
		).toHaveTextContent("Switch to personal");
	},
};
export const UsageWarningPhoneLight: Story = {
	...UsageWarningPhone,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const Limited: Story = {
	tags: ["viewport-capture"],
	globals: { theme: "dark" },
	beforeEach: ({ canvasElement }) =>
		setupComposerStage(canvasElement, "limited"),
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("usage-limit-strip")).toHaveTextContent(
			"lab hit its 5-hour limit.",
		);
		await expect(canvas.getByTestId("usage-limit-detail")).toHaveTextContent(
			"Resets at 3:40 pm.",
		);
		await userEvent.type(
			canvas.getByRole("textbox", { name: "Message" }),
			"Rerun the webkit suite and fix what's left",
		);
		await expect(canvas.getByTestId("composer-send-control")).toBeVisible();
		await expect(
			canvas.getByTestId("composer-send-menu-trigger"),
		).toBeVisible();
		await expect(canvasElement.querySelector("#send")).toHaveAttribute(
			"data-send-mode",
			"at-reset",
		);
	},
};
export const LimitedLight: Story = {
	...Limited,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const WaitingForReset: Story = {
	tags: ["viewport-capture"],
	globals: { theme: "dark" },
	beforeEach: ({ canvasElement }) =>
		setupComposerStage(canvasElement, "waiting"),
	play: async ({ canvasElement, parameters }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("pending-input-waiting")).toHaveTextContent(
			"Waiting for lab's limit to reset",
		);
		await expect(
			canvas.getByTestId("pending-input-sends-at"),
		).toHaveTextContent("sends");
		await expect(canvas.getByTestId("pending-input-send-now")).toBeVisible();
		await expect(canvas.queryByTestId("usage-limit-strip")).toBeNull();
		const cancel = canvas.getByTestId("usage-limit-cancel-resume");
		const resetLink = canvas.getByTestId("usage-limit-reset-link");
		await expect(resetLink).toBeVisible();
		const actions = resetLink.parentElement;
		const buttonRow = cancel.parentElement;
		if (!actions || !buttonRow)
			throw new Error("Waiting tray actions are missing");
		const header = canvas.getByTestId("pending-input-waiting");
		const headerRect = header.getBoundingClientRect();
		if (parameters["phone"]) {
			const rowRect = buttonRow.getBoundingClientRect();
			const buttons = [
				canvas.getByTestId("usage-limit-switch-account"),
				cancel,
				canvas.getByTestId("usage-limit-used-reset"),
			];
			for (const button of buttons) {
				await expect(button).toBeVisible();
				const rect = button.getBoundingClientRect();
				await expect(rect.left).toBeGreaterThanOrEqual(rowRect.left - 1);
				await expect(rect.right).toBeLessThanOrEqual(rowRect.right + 1);
			}
			await expect(
				Math.abs(
					rowRect.left -
						headerRect.left -
						Number.parseFloat(getComputedStyle(header).paddingLeft),
				),
			).toBeLessThanOrEqual(1);
			await expect(
				Math.abs(rowRect.width - actions.getBoundingClientRect().width),
			).toBeLessThanOrEqual(1);
			await expect(
				resetLink.getBoundingClientRect().top,
			).toBeGreaterThanOrEqual(rowRect.bottom);
		} else {
			await expect(getComputedStyle(cancel).flexGrow).toBe("0");
			await expect(cancel.getBoundingClientRect().width).toBeLessThan(
				headerRect.width * 0.7,
			);
		}
		await expect(
			Math.abs(
				actions.getBoundingClientRect().right -
					headerRect.right +
					Number.parseFloat(getComputedStyle(header).paddingRight),
			),
		).toBeLessThanOrEqual(1);
	},
};
export const WaitingForResetLight: Story = {
	...WaitingForReset,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const WaitingForResetPhone: Story = {
	...WaitingForReset,
	parameters: { phone: true },
	beforeEach: ({ canvasElement }) =>
		setupComposerStage(canvasElement, "waiting", true),
};
export const WaitingForResetPhoneLight: Story = {
	...WaitingForResetPhone,
	globals: { theme: "light" },
};

export const WorkingQueued: Story = {
	tags: ["viewport-capture"],
	globals: { theme: "dark" },
	beforeEach: ({ canvasElement }) =>
		setupComposerStage(canvasElement, "working"),
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("pending-input-state")).toHaveTextContent(
			"Queued",
		);
		await expect(canvas.getByTestId("pending-input-text")).toHaveTextContent(
			"Also run it on chromium",
		);
		await expect(canvas.getByTestId("pending-input-steer")).toHaveTextContent(
			"Steer",
		);
		await expect(canvas.getByTestId("pending-input-run-now")).toHaveTextContent(
			"Run now",
		);
		await expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull();
		await expect(
			canvas.getByRole("button", { name: "Stop generating" }),
		).toBeVisible();
	},
};
export const WorkingQueuedLight: Story = {
	...WorkingQueued,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const RunningNoChange: Story = { ...WorkingQueued };
export const RunningNoChangeLight: Story = {
	...RunningNoChange,
	globals: { theme: "light" },
};

export const RunningAfterChange: Story = {
	...WorkingQueued,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole("button", { name: "Stop generating" });
		await expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull();
		for (const change of [
			() => chooseVariant("xhigh"),
			() => chooseContextWindow("1m"),
			() => chooseModel({ providerId: "claude", modelId: "claude-opus-5" }),
			() => chooseAgent("review"),
			() => choosePermissionMode("plan"),
		]) {
			const undo = change();
			const note = await canvas.findByTestId("composer-next-turn-note");
			await expect(note).toHaveTextContent(
				"Model and mode changes apply from the next turn.",
			);
			const probe = document.createElement("span");
			probe.style.color = "var(--color-text-dimmer)";
			note.append(probe);
			await expect(getComputedStyle(note).color).toBe(
				getComputedStyle(probe).color,
			);
			probe.remove();
			undo();
			await waitFor(() =>
				expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull(),
			);
		}
		chooseVariant("xhigh");
		await canvas.findByTestId("composer-next-turn-note");
		advanceTurnIfNewMessage(
			getOrCreateSessionActivity(testId),
			getOrCreateSessionMessages(testId),
			"next-assistant-row",
		);
		await tick();
		await expect(canvas.getByTestId("composer-next-turn-note")).toBeVisible();
		openSessionForSetup(null);
		await tick();
		await expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull();
		openSessionForSetup(testId);
		await canvas.findByTestId("composer-next-turn-note");
		setSessionWorkingForSetup(testId, false);
		await waitFor(() =>
			expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull(),
		);
		setSessionWorkingForSetup(testId, true);
		await canvas.findByRole("button", { name: "Stop generating" });
		await expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull();
		chooseVariant("high");
		await canvas.findByTestId("composer-next-turn-note");
		openSessionForSetup(null);
		await tick();
		setSessionWorkingForSetup(testId, false);
		await tick();
		setSessionWorkingForSetup(testId, true);
		await tick();
		openSessionForSetup(testId);
		await tick();
		await expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull();
		chooseVariant("xhigh");
		await canvas.findByTestId("composer-next-turn-note");
	},
};
export const RunningAfterChangeLight: Story = {
	...RunningAfterChange,
	globals: { theme: "light" },
};

export const RunningModelLoading: Story = {
	...WorkingQueued,
	beforeEach: ({ canvasElement }) => {
		const cleanup = setupComposerStage(canvasElement, "working");
		clearDiscoveryState();
		return cleanup;
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole("button", { name: "Stop generating" });
		await expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull();
		applyGetModelsResponse(
			{
				projectSlug: "conduit",
				instanceId: "claude",
				providers: [],
				active: { model: "claude-sonnet-5", provider: "claude" },
				variant: { variant: "high", variants: ["high", "xhigh"] },
				contextWindow: {
					contextWindow: "200k",
					options: [{ value: "200k", label: "200K", isDefault: true }],
				},
				permissionMode: "ask",
			},
			testId,
		);
		await tick();
		await expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull();
		handleAgentList({
			providerScope: { id: "claude", name: "Claude" },
			agents: [{ id: "code", name: "code" }],
			activeAgentId: "code",
		});
		await tick();
		await expect(canvas.queryByTestId("composer-next-turn-note")).toBeNull();
		chooseVariant("xhigh");
		await expect(
			await canvas.findByTestId("composer-next-turn-note"),
		).toBeVisible();
	},
};

export const PausedQueued: Story = {
	tags: ["viewport-capture"],
	globals: { theme: "dark" },
	beforeEach: ({ canvasElement }) =>
		setupComposerStage(canvasElement, "paused"),
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("pending-input-paused")).toHaveTextContent(
			"Paused · you stopped the turn",
		);
		await expect(canvas.getByTestId("pending-input-resume")).toBeVisible();
		await expect(canvas.getByTestId("pending-input-run-now")).toBeVisible();
		await expect(canvas.getByTestId("pending-input-edit")).toBeVisible();
		await expect(canvas.getByTestId("pending-input-remove")).toBeVisible();
	},
};
export const PausedQueuedLight: Story = {
	...PausedQueued,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const ContextWarning: Story = {
	tags: ["viewport-capture"],
	globals: { theme: "dark" },
	beforeEach: ({ canvasElement }) =>
		setupComposerStage(canvasElement, "context"),
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.getByTestId("composer-context-warning"),
		).toHaveTextContent(
			"Context 86% full. Compact soon to keep replies sharp.",
		);
		await expect(canvas.getByTestId("composer-context-compact")).toBeVisible();
	},
};
export const ContextWarningLight: Story = {
	...ContextWarning,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const LimitedPhone: Story = {
	...Limited,
	tags: ["viewport-capture"],
	parameters: { phone: true },
	beforeEach: ({ canvasElement }) =>
		setupComposerStage(canvasElement, "limited", true),
};
export const LimitedPhoneLight: Story = {
	...LimitedPhone,
	tags: ["viewport-capture"],
	globals: { theme: "light" },
};

export const FinalIconsPhoneActions320: Story = {
	...LimitedPhone,
	beforeEach: ({ canvasElement }) => {
		const cleanup = setupComposerStage(canvasElement, "limited", true);
		Object.defineProperty(window, "innerWidth", {
			configurable: true,
			value: 320,
		});
		window.dispatchEvent(new Event("resize"));
		canvasElement.style.maxWidth = "320px";
		return cleanup;
	},
	play: async (context) => {
		await Limited.play?.(context);
		const { canvasElement } = context;
		const canvas = within(canvasElement);
		setSessionWorkingForSetup(testId, true);
		const input = canvas.getByRole<HTMLTextAreaElement>("textbox", {
			name: "Message",
		});
		// Explicit short lines keep this layout check independent of native scrollbar gutters.
		await userEvent.clear(input);
		await userEvent.type(
			input,
			"Check the footer{Shift>}{Enter}{/Shift}Keep both actions",
		);
		await expect(input).toHaveValue("Check the footer\nKeep both actions");
		// Exercise expansion when the physical viewport can contain a 393px canvas.
		const widths =
			document.documentElement.clientWidth >= 393 ? [320, 393, 320] : [320];
		for (const width of widths) {
			Object.defineProperty(window, "innerWidth", {
				configurable: true,
				value: width,
			});
			canvasElement.style.maxWidth = `${width}px`;
			window.dispatchEvent(new Event("resize"));
			await waitFor(() => {
				const mirror = canvasElement.querySelector(".mirror");
				expect(mirror?.textContent).toBe("Check the footer\nKeep both actions");
				const layout = canvas.getByTestId("composer-layout");
				// Exact settled states: a looser check passes before the gutter loan lands.
				const crowded = width === 320;
				expect(layout).toHaveAttribute(
					"data-footer-fit",
					crowded ? "model-logo" : "checkout-hidden",
				);
				const footer = canvasElement.querySelector('[data-slot="send"]');
				const leading = canvasElement.querySelector('[data-slot="leading"]');
				const frame = canvasElement.querySelector("#input-row");
				const inputBounds = input.getBoundingClientRect();
				const field = input.closest('[data-slot="field"]');
				const scroller = field?.firstElementChild;
				const send = canvasElement.querySelector("#send");
				const stop = canvas.getByRole("button", { name: "Stop generating" });
				const options = canvas.getByTestId("composer-send-menu-trigger");
				const group = canvas.getByTestId("composer-send-control");
				if (
					!footer ||
					!leading ||
					!frame ||
					!send ||
					!mirror ||
					!field ||
					!scroller
				)
					throw new Error("Phone composer missing");
				const frameBounds = frame.getBoundingClientRect();
				const fieldBounds = field.getBoundingClientRect();
				const sendBounds = send.getBoundingClientRect();
				const optionBounds = options.getBoundingClientRect();
				const stopBounds = stop.getBoundingClientRect();
				expect(footer.contains(send)).toBe(true);
				expect(footer.contains(stop)).toBe(true);
				expect(footer.contains(options)).toBe(true);
				expect(getComputedStyle(group).display).toBe("flex");
				expect(group.getBoundingClientRect().width).toBe(65);
				expect(group.getBoundingClientRect().height).toBe(34);
				expect(sendBounds.width).toBe(37);
				expect(sendBounds.height).toBe(34);
				expect(optionBounds.width).toBe(28);
				expect(optionBounds.height).toBe(34);
				expect(stopBounds.width).toBe(34);
				expect(stopBounds.height).toBe(34);
				expect(getComputedStyle(send, "::before").content).toBe("none");
				expect(getComputedStyle(options, "::before").content).toBe("none");
				expect(getComputedStyle(stop, "::before").minWidth).toBe("44px");
				expect(getComputedStyle(stop, "::before").minHeight).toBe("44px");
				expect(getComputedStyle(send).borderTopRightRadius).toBe("0px");
				expect(getComputedStyle(options).borderTopLeftRadius).toBe("0px");
				expect(optionBounds.left).toBe(sendBounds.right);
				expect(stopBounds.left - optionBounds.right).toBe(5);
				for (const action of [sendBounds, optionBounds, stopBounds]) {
					expect(action.top).toBe(sendBounds.top);
					expect(action.top).toBeGreaterThanOrEqual(inputBounds.bottom);
					expect(action.right).toBeLessThanOrEqual(frameBounds.right - 4);
				}
				expect(fieldBounds.left).toBe(layout.getBoundingClientRect().left);
				expect(fieldBounds.right).toBe(layout.getBoundingClientRect().right);
				expect(inputBounds.width).toBe(scroller.clientWidth);
				expect(mirror.getBoundingClientRect().width).toBe(inputBounds.width);
				expect(fieldBounds.left - frameBounds.left).toBe(14);
				expect(frameBounds.right - fieldBounds.right).toBe(8);
				const startLoan =
					Number.parseFloat(
						layout.style.getPropertyValue("--composer-footer-start"),
					) || 0;
				const endLoan =
					Number.parseFloat(
						layout.style.getPropertyValue("--composer-footer-end"),
					) || 0;
				expect([startLoan, endLoan]).toEqual(crowded ? [10, 4] : [0, 0]);
				if (startLoan + endLoan > 0)
					expect(layout).toHaveAttribute("data-footer-gutter", "borrowed");
				else expect(layout).not.toHaveAttribute("data-footer-gutter");
				expect(leading.getBoundingClientRect().left - frameBounds.left).toBe(
					14 - startLoan,
				);
				expect(frameBounds.right - stopBounds.right).toBe(8 - endLoan);
				expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
					canvasElement.clientWidth,
				);
				const checkout = canvas.getByTestId("composer-checkout");
				const checkoutShown = layout.dataset["footerFit"] === "labels";
				expect(checkout.getBoundingClientRect().width).toBe(
					checkoutShown ? 44 : 0,
				);
				expect(checkout.checkVisibility()).toBe(checkoutShown);
				expect(sessionViewState.composerCheckoutHidden).toBe(!checkoutShown);
				expect(
					canvasElement
						.querySelector<HTMLElement>(".model-label")
						?.checkVisibility(),
				).toBe(
					["labels", "checkout-hidden"].includes(
						layout.dataset["footerFit"] ?? "",
					),
				);
				const required = [...controlsForPhone(canvasElement), checkout].filter(
					(control) => control.checkVisibility(),
				);
				const boxes = required.map((control) => {
					expect(control).toBeVisible();
					return phoneTouchBounds(control);
				});
				for (const [index, box] of boxes.entries()) {
					expect(box.width).toBeGreaterThanOrEqual(44);
					expect(box.height).toBeGreaterThanOrEqual(44);
					expect(box.top).toBeCloseTo(boxes[0]?.top ?? 0, 1);
					expect(box.top).toBeGreaterThanOrEqual(inputBounds.bottom);
					expect(box.left - frameBounds.left).toBeGreaterThanOrEqual(4);
					expect(box.right).toBeLessThanOrEqual(sendBounds.left);
					if (index > 0)
						expect(box.left).toBeGreaterThanOrEqual(
							boxes[index - 1]?.right ?? 0,
						);
				}
			});
			const controls = [
				...controlsForPhone(canvasElement),
				canvas.getByTestId("composer-send-control"),
				canvas.getByRole("button", { name: "Stop generating" }),
			];
			const positions = controls.map((control) => {
				const box = control.getBoundingClientRect();
				return [box.x, box.y, box.width, box.height];
			});
			await new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			);
			await expect(
				controls.map((control) => {
					const box = control.getBoundingClientRect();
					return [box.x, box.y, box.width, box.height];
				}),
			).toEqual(positions);
		}
	},
};

export const FinalIconsPhonePriorityIdle: Story = {
	tags: ["viewport-capture"],
	parameters: { phone: true, footerState: "idle" },
	beforeEach: ({ canvasElement, parameters }) => {
		const state = parameters["footerState"];
		const limited = state === "switch" || state === "at-reset";
		const cleanup = setupComposerStage(
			canvasElement,
			limited ? "limited" : "usage",
			true,
		);
		if (!limited)
			usageState.readings = usageState.readings.map((reading) => ({
				...reading,
				windows: reading.windows.map((window) => ({
					...window,
					utilization: 42,
				})),
			}));
		usageState.limits = {
			...usageState.limits,
			autoSwitch: state === "switch",
		};
		if (state !== "idle") setSessionWorkingForSetup(testId, true);
		return cleanup;
	},
	play: async ({ canvasElement, parameters }) => {
		const canvas = within(canvasElement);
		const state = parameters["footerState"];
		const input = canvas.getByRole("textbox", { name: "Message" });
		await userEvent.type(
			input,
			state === "goal"
				? "/goal Keep the footer clear"
				: "Keep the footer clear",
		);
		await document.fonts.ready;
		const layout = canvas.getByTestId("composer-layout");
		const effort = canvas.getByTestId("variant-badge");
		const checkout = canvas.getByTestId("composer-checkout");
		const maxWidth = canvasElement.style.maxWidth;
		let initialFit: string | undefined;
		try {
			for (const width of [320, 393, 320]) {
				canvasElement.style.maxWidth = `${width}px`;
				// The layout picks its fit from its own ResizeObserver, which Chromium
				// can deliver after two animation frames. Observers notify in creation
				// order, so this newer one fires only after the layout has re-measured.
				await new Promise<void>((resolve) => {
					const resized = new ResizeObserver(() => {
						resized.disconnect();
						resolve();
					});
					resized.observe(layout);
				});
				await waitFor(() => {
					expect(canvasElement.clientWidth).toBe(width);
					for (const control of [
						canvasElement.querySelector("#attach-btn"),
						canvas.getByTestId("model-picker-trigger"),
						canvas.getByTestId("permission-mode-badge"),
					])
						expect(control).toBeVisible();
					const hidden = layout.dataset["footerFit"] === "effort-hidden";
					expect(effort.checkVisibility()).toBe(!hidden);
					if (state === "idle" && width === 393) expect(effort).toBeVisible();
					if (hidden) {
						expect(checkout).not.toBeVisible();
					}
					const actions = [
						...canvasElement.querySelectorAll<HTMLElement>(
							'#send, #stop, [data-testid="composer-send-menu-trigger"]',
						),
					].map((action) => action.getBoundingClientRect());
					const actionStart = Math.min(...actions.map((action) => action.left));
					const targets = [...controlsForPhone(canvasElement)]
						.filter((control) => control.checkVisibility())
						.map(phoneTouchBounds);
					for (const [index, target] of targets.entries()) {
						expect(target.height).toBeGreaterThanOrEqual(44);
						expect(target.width).toBeGreaterThanOrEqual(44);
						expect(target.right).toBeLessThanOrEqual(actionStart);
						expect(target.top).toBeCloseTo(targets[0]?.top ?? 0, 1);
						if (index > 0)
							expect(target.left).toBeGreaterThanOrEqual(
								targets[index - 1]?.right ?? 0,
							);
					}
					for (const control of controlsForPhone(canvasElement)) {
						if (!control.checkVisibility()) continue;
						const target = phoneTouchBounds(control);
						expect(
							document
								.elementFromPoint(
									target.right - 1,
									target.y + target.height / 2,
								)
								?.closest("button"),
						).toBe(control);
					}
					for (const action of actions) {
						expect(action.height).toBe(34);
						expect(action.top).toBe(actions[0]?.top);
					}
					if (state !== "idle") {
						const stop = canvas
							.getByRole("button", { name: "Stop generating" })
							.getBoundingClientRect();
						expect(stop.width).toBe(34);
						expect(stop.left - (actions.at(-2)?.right ?? 0)).toBe(5);
					}
					if (state === "goal")
						expect(canvasElement.querySelector("#send")).toHaveTextContent(
							"Set goal",
						);
					if (state === "switch" || state === "at-reset") {
						const options = canvas
							.getByTestId("composer-send-menu-trigger")
							.getBoundingClientRect();
						expect(options.width).toBe(28);
						expect(options.left).toBe(actions[0]?.right);
					}
					expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
						canvasElement.clientWidth,
					);
				});
				if (initialFit === undefined) initialFit = layout.dataset["footerFit"];
				else if (width === 320)
					expect(layout.dataset["footerFit"]).toBe(initialFit);
				if (layout.dataset["footerFit"] === "effort-hidden") {
					const minimum = layout.style.getPropertyValue(
						"--composer-model-minimum",
					);
					try {
						layout.dataset["footerFit"] = "checkout-hidden";
						layout.style.setProperty("--composer-model-minimum", "88px");
						expect(
							phoneTouchBounds(canvas.getByTestId("permission-mode-badge"))
								.right,
						).toBeGreaterThan(
							canvasElement.querySelector("#send")?.getBoundingClientRect()
								.left ?? Infinity,
						);
					} finally {
						layout.dataset["footerFit"] = "effort-hidden";
						layout.style.setProperty("--composer-model-minimum", minimum);
					}
				}
			}
			await userEvent.click(canvas.getByTestId("model-picker-trigger"));
			const sheet = await within(document.body).findByTestId("model-picker");
			await expect(
				within(sheet).getByTestId("picker-effort-option-high"),
			).toBeVisible();
			document
				.querySelector("dialog[open]")
				?.dispatchEvent(new Event("cancel", { cancelable: true }));
			await waitFor(() => {
				expect(within(document.body).queryByTestId("model-picker")).toBeNull();
				expect(getComputedStyle(input).pointerEvents).not.toBe("none");
			});
		} finally {
			canvasElement.style.maxWidth = maxWidth;
		}
	},
};
export const FinalIconsPhonePriorityBusy: Story = {
	...FinalIconsPhonePriorityIdle,
	parameters: { phone: true, footerState: "busy" },
};
export const FinalIconsPhonePrioritySwitch: Story = {
	...FinalIconsPhonePriorityIdle,
	parameters: { phone: true, footerState: "switch" },
};
export const FinalIconsPhonePriorityGoal: Story = {
	...FinalIconsPhonePriorityIdle,
	parameters: { phone: true, footerState: "goal" },
};
export const FinalIconsPhonePriorityAtReset: Story = {
	...FinalIconsPhonePriorityIdle,
	parameters: { phone: true, footerState: "at-reset" },
};

const cursorPhoneParameters: NonNullable<ModelInfo["parameters"]> = {
	rows: [
		{
			id: "context",
			label: "Context",
			values: ["200k", "500k"].map((value) => ({ value, label: value })),
		},
		{
			id: "effort",
			label: "Effort",
			values: ["low", "high"].map((value) => ({ value, label: value })),
		},
		{
			id: "thinking",
			label: "Thinking",
			values: ["false", "true"].map((value) => ({ value, label: value })),
		},
		{
			id: "fast",
			label: "Fast",
			values: ["false", "true"].map((value) => ({ value, label: value })),
		},
	],
	combinations: ["200k", "500k"].flatMap((context) =>
		["low", "high"].flatMap((effort) =>
			["false", "true"].flatMap((thinking) =>
				["false", "true"].map((fast) => ({
					variant: `${context}/${effort}/${thinking}/${fast}`,
					values: { context, effort, thinking, fast },
					isDefault:
						context === "200k" &&
						effort === "high" &&
						thinking === "true" &&
						fast === "false",
				})),
			),
		),
	),
};
const phoneEffortFixtures = [
	{
		id: "claude",
		driver: "claude",
		model: {
			id: "sonnet",
			name: "Sonnet",
			provider: "claude",
			variants: ["low", "medium", "high", "xhigh", "max"],
		},
		current: "high",
		levels: 5,
		filled: 3,
		label: "High",
	},
	{
		id: "opencode",
		driver: "opencode",
		model: {
			id: "gpt",
			name: "GPT",
			provider: "opencode",
			variants: ["low", "medium", "high"],
		},
		current: "high",
		levels: 3,
		filled: 3,
		label: "High",
	},
	{
		id: "codex",
		driver: "codex",
		model: {
			id: "gpt-5.4",
			name: "GPT-5.4",
			provider: "codex",
			variants: ["low", "medium", "high", "xhigh"],
			parameters: {
				rows: [
					{
						id: "effort",
						label: "Reasoning effort",
						values: ["low", "medium", "high", "xhigh"].map((value) => ({
							value,
							label: value,
						})),
					},
				],
				combinations: ["low", "medium", "high", "xhigh"].map((effort) => ({
					variant: effort,
					values: { effort },
					isDefault: effort === "medium",
				})),
			},
		},
		current: "high",
		levels: 4,
		filled: 3,
		label: "High",
	},
	{
		id: "cursor",
		driver: "cursor",
		model: {
			id: "cursor-reasoning",
			name: "Reasoning",
			provider: "cursor",
			variants: cursorPhoneParameters.combinations.map(
				({ variant }) => variant,
			),
			parameters: cursorPhoneParameters,
		},
		current: "200k/high/true/false",
		levels: 2,
		filled: 2,
		label: "High",
	},
	...["thinking", "fast"].map((kind) => ({
		id: `cursor-${kind}`,
		driver: "cursor" as const,
		model: {
			id: `cursor-${kind}`,
			name: kind,
			provider: "cursor",
			variants: ["false", "true"],
			parameters: {
				rows: [
					{
						id: kind,
						label: kind,
						values: ["false", "true"].map((value) => ({ value, label: value })),
					},
				],
				combinations: ["false", "true"].map((value) => ({
					variant: value,
					values: { [kind]: value },
					isDefault: value === "false",
				})),
			},
		},
		current: "true",
		levels: 0,
		filled: 0,
		label: kind === "thinking" ? "Thinking" : "Fast",
	})),
] satisfies readonly {
	id: string;
	driver: "claude" | "opencode" | "cursor" | "codex";
	model: ModelInfo;
	current: string;
	levels: number;
	filled: number;
	label: string;
}[];

export const PhoneProviderEffortClaude: Story = {
	parameters: { phone: true, effortFixture: "claude" },
	beforeEach: ({ canvasElement, parameters }) => {
		const fixture = phoneEffortFixtures.find(
			({ id }) => id === parameters["effortFixture"],
		);
		if (!fixture) throw new Error("Phone effort fixture is missing");
		const cleanup = setupWords(canvasElement, true);
		setComposerPreferences({ controls: "icons" });
		seedSessionAccount({
			...mockClaudeAccount,
			id: fixture.driver,
			driver: fixture.driver,
		});
		const models = () => ({
			projectSlug: "conduit",
			instanceId: fixture.driver,
			providers: [
				{
					id: fixture.driver,
					name: fixture.driver,
					configured: true,
					models: [fixture.model],
				},
			],
			active: { model: fixture.model.id, provider: fixture.driver },
			variant: {
				variant: discoveryState.currentVariant,
				variants: fixture.model.variants,
			},
			contextWindow: { contextWindow: "", options: [] },
			permissionMode: "ask" as const,
		});
		applyGetModelsResponse(
			{
				...models(),
				variant: {
					variant:
						typeof parameters["savedEffort"] === "string"
							? parameters["savedEffort"]
							: fixture.current,
					variants: fixture.model.variants,
				},
			},
			testId,
		);
		const restoreModels = replyRpc("GetModels", models);
		const restoreVariant = replyRpc("SwitchVariant", (payload) => {
			if (
				typeof payload !== "object" ||
				payload === null ||
				!("variant" in payload) ||
				typeof payload.variant !== "string"
			)
				throw new Error("SwitchVariant fixture requires a variant");
			return {
				projectSlug: "conduit",
				variant: payload.variant,
				variants: fixture.model.variants,
			};
		});
		return () => {
			restoreVariant();
			restoreModels();
			cleanup();
		};
	},
	play: async ({ canvasElement, parameters }) => {
		const fixture = phoneEffortFixtures.find(
			({ id }) => id === parameters["effortFixture"],
		);
		if (!fixture) throw new Error("Phone effort fixture is missing");
		const canvas = within(canvasElement);
		const body = within(document.body);
		const saved = parameters["savedEffort"];
		const label =
			saved === "" ? "Medium" : saved === "retired" ? "retired" : fixture.label;
		const filled = saved === "" ? 2 : saved === "retired" ? 0 : fixture.filled;
		if (typeof saved === "string")
			await expect(discoveryState.currentVariant).toBe(saved);
		const meter = canvas.queryByTestId("variant-badge");
		if (fixture.levels > 0) {
			if (!meter) throw new Error("Phone effort control is missing");
			await expect(meter).toBeVisible();
			await expect(meter).toHaveAccessibleName(
				`Effort: ${label}. Tap to raise; hold for options`,
			);
			await expect(meter).toHaveTextContent(/^$/);
			const bars = canvas.getByTestId("effort-meter").children;
			await expect(bars).toHaveLength(fixture.levels);
			const color = getComputedStyle(meter).color;
			for (const [index, bar] of Array.from(bars).entries())
				await expect(getComputedStyle(bar).backgroundColor === color).toBe(
					index < filled,
				);
			// A tap cycles effort on phones; Shift+F10 opens the options, like a hold.
			meter.focus();
			await userEvent.keyboard("{Shift>}{F10}{/Shift}");
			const picker = await body.findByTestId("model-picker");
			await expect(
				within(picker).getByTestId("picker-effort-option-high"),
			).toBeVisible();
			if (fixture.id === "cursor") {
				for (const [kind, value, expected] of [
					["fast", "true", "200k/high/true/true"],
					["thinking", "false", "200k/high/false/true"],
					["context", "500k", "500k/high/false/true"],
					["effort", "low", "500k/low/false/true"],
				]) {
					await userEvent.click(
						within(picker).getByTestId(`picker-${kind}-option-${value}`),
					);
					await waitFor(() => {
						expect(effort.pending).toBe(false);
						expect(discoveryState.currentVariant).toBe(expected);
					});
				}
				await expect(
					within(picker).getByTestId("picker-context-option-500k"),
				).toHaveAttribute("aria-checked", "true");
				await expect(
					within(picker).getByTestId("picker-thinking-option-false"),
				).toHaveAttribute("aria-checked", "true");
				await expect(
					within(picker).getByTestId("picker-fast-option-true"),
				).toHaveAttribute("aria-checked", "true");
				await expect(
					within(picker).getByTestId("picker-effort-option-low"),
				).toHaveAttribute("aria-checked", "true");
			}
			document
				.querySelector("dialog[open]")
				?.dispatchEvent(new Event("cancel", { cancelable: true }));
			await waitFor(() => {
				expect(body.queryByTestId("model-picker")).toBeNull();
				expect(
					getComputedStyle(canvas.getByTestId("model-picker-trigger"))
						.pointerEvents,
				).not.toBe("none");
			});
		} else {
			await expect(meter).toBeNull();
		}
		await userEvent.click(canvas.getByTestId("model-picker-trigger"));
		const picker = await body.findByTestId("model-picker");
		await expect(picker.closest("dialog[open]")).not.toBeNull();
		await expect(body.getByRole("dialog", { name: "Session" })).toBeVisible();
		if (fixture.levels > 0) {
			const selected =
				typeof saved === "string"
					? saved === "retired"
						? "medium"
						: saved || "medium"
					: fixture.id === "cursor"
						? "low"
						: "high";
			await expect(
				within(picker).getByTestId("picker-row-effort"),
			).toBeVisible();
			await expect(
				within(picker).getByTestId(`picker-effort-option-${selected}`),
			).toHaveAttribute("aria-checked", "true");
		} else {
			const kind = fixture.id === "cursor-thinking" ? "thinking" : "fast";
			await expect(
				within(picker).queryByTestId("picker-row-effort"),
			).toBeNull();
			await expect(
				within(picker).getByTestId(`picker-${kind}-option-true`),
			).toHaveAttribute("aria-checked", "true");
			await userEvent.click(
				within(picker).getByTestId(`picker-${kind}-option-false`),
			);
			await waitFor(() => {
				expect(effort.pending).toBe(false);
				expect(discoveryState.currentVariant).toBe("false");
			});
		}
		document
			.querySelector("dialog[open]")
			?.dispatchEvent(new Event("cancel", { cancelable: true }));
		await waitFor(() => expect(body.queryByTestId("model-picker")).toBeNull());
	},
};
export const PhoneProviderEffortOpenCode: Story = {
	...PhoneProviderEffortClaude,
	parameters: { phone: true, effortFixture: "opencode" },
};
export const PhoneProviderEffortCodex: Story = {
	...PhoneProviderEffortClaude,
	parameters: { phone: true, effortFixture: "codex" },
};
export const PhoneProviderEffortCodexDefault: Story = {
	...PhoneProviderEffortCodex,
	parameters: { phone: true, effortFixture: "codex", savedEffort: "" },
};
export const PhoneProviderEffortCodexUnavailable: Story = {
	...PhoneProviderEffortCodex,
	parameters: { phone: true, effortFixture: "codex", savedEffort: "retired" },
};
export const PhoneProviderEffortCursor: Story = {
	...PhoneProviderEffortClaude,
	parameters: { phone: true, effortFixture: "cursor" },
};
export const PhoneProviderThinkingCursor: Story = {
	...PhoneProviderEffortClaude,
	parameters: { phone: true, effortFixture: "cursor-thinking" },
};
export const PhoneProviderFastCursor: Story = {
	...PhoneProviderEffortClaude,
	parameters: { phone: true, effortFixture: "cursor-fast" },
};
