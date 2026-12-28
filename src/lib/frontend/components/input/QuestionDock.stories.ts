import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { Effect } from "effect";
import { expect, userEvent, waitFor, within } from "storybook/test";
import type { AskUserQuestion } from "../../../shared-types.js";
import {
	chooseOption,
	setDockForm,
	showQuestion,
	writeText,
} from "../../stores/answering.svelte.js";
import { getOrCreateSessionActivity } from "../../stores/chat.svelte.js";
import { instanceState } from "../../stores/instance.svelte.js";
import {
	cancelMessageMove,
	startMessageMove,
} from "../../stores/message-move.svelte.js";
import {
	applyApprovalEnvelope,
	clearAllPermissions,
} from "../../stores/permissions.svelte.js";
import {
	applyFamilyChange,
	resetSessionFamily,
	sessionState,
} from "../../stores/session.svelte.js";
import {
	sessionViewState,
	watchKeyboard,
} from "../../stores/session-view.svelte.js";
import { mockClaudeAccount, mockOpenCodeAccount } from "../../stories/mocks.js";
import {
	openSessionForSetup,
	setSessionWorkingForSetup,
} from "../../stories/session-setup.js";
import { connectedSocket, failRpc } from "../../stories/sockets.js";
import { connectionState } from "../../transport/connection-status.svelte.js";
import { runTransportEffect } from "../../transport/runtime.js";
import { applySessionChange } from "../../transport/session-subscription.svelte.js";
import { WsRpcClients } from "../../transport/shared-client.js";
import type { QuestionRequest } from "../../types.js";
import InputArea from "./InputArea.svelte";

const testId = "story-dock";
const childId = "story-dock-child";

const target: AskUserQuestion = {
	header: "Target",
	question: "Which target should I deploy to?",
	options: [
		{ label: "Staging", description: "Deploy to staging first." },
		{ label: "Production", description: "Ship it to everyone now." },
	],
	multiSelect: false,
	custom: true,
};

const checks: AskUserQuestion = {
	header: "Checks",
	question: "Which checks should run before the deploy?",
	options: [
		{ label: "Unit tests" },
		{ label: "Lint" },
		{ label: "Visual baselines" },
	],
	multiSelect: true,
	custom: true,
};

let sequence = 1;
function ask(
	questions: AskUserQuestion[],
	extra: Partial<QuestionRequest> = {},
): QuestionRequest {
	const request: QuestionRequest = {
		toolId: `que_${sequence}`,
		toolUseId: `toolu_${sequence}`,
		sessionId: testId,
		providerId: "claude",
		questions,
		...extra,
	};
	applyApprovalEnvelope({
		_tag: "upsert",
		sequence: sequence++,
		item: { _tag: "question", ...request },
	});
	return request;
}

function seedSessions(
	account: typeof mockClaudeAccount | typeof mockOpenCodeAccount,
) {
	instanceState.instances = [account];
	applySessionChange({
		_tag: "snapshot",
		sequence: Date.now(),
		rows: [
			{
				accountId: account.id,
				id: testId,
				projectSlug: "conduit",
				title: "Deploy",
				status: "idle",
			},
		],
	});
}

const dock = (canvasElement: HTMLElement) =>
	within(canvasElement).findByTestId("question-dock");

const meta = {
	title: "Input/QuestionDock",
	component: InputArea,
	tags: ["autodocs"],
	parameters: { layout: "fullscreen", a11y: { test: "error" } },
	beforeEach: async () => {
		const sessions = [...sessionState.sessions.values()];
		const instances = instanceState.instances;
		const compact = sessionViewState.compact;
		// The phone capture runs at 393px; the composer follows it as the app would.
		sessionViewState.compact = matchMedia("(max-width: 767px)").matches;
		clearAllPermissions();
		seedSessions(mockClaudeAccount);
		openSessionForSetup(testId, "conduit");
		setSessionWorkingForSetup(testId, false);
		getOrCreateSessionActivity(testId);
		const restoreSocket = connectedSocket();
		await runTransportEffect(
			Effect.flatMap(WsRpcClients, (clients) => clients.forProject("conduit")),
		);
		await waitFor(() => expect(connectionState.status).toBe("connected"));
		return () => {
			restoreSocket();
			clearAllPermissions();
			cancelMessageMove();
			resetSessionFamily();
			sessionViewState.compact = compact;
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

/** A single-select with one option chosen, not yet sent. */
export const SingleSelectPicked: Story = {
	beforeEach: () => {
		chooseOption(ask([target]), 0, "Staging");
	},
	play: async ({ canvasElement }) => {
		const docked = within(await dock(canvasElement));
		await expect(docked.getByRole("radiogroup")).toBeVisible();
		await expect(docked.getByRole("radio", { name: /Staging/ })).toBeChecked();
		await expect(docked.getByTestId("question-dock-toggle")).toHaveAttribute(
			"aria-expanded",
			"true",
		);
		const answer = within(canvasElement).getByTestId("answer-primary");
		await expect(answer).toHaveTextContent("Answer");
		await expect(answer).toBeEnabled();
		// Answer mode hides the draft's controls.
		await expect(canvasElement.querySelector("#input")).not.toBeInTheDocument();
	},
};

export const MultiSelect: Story = {
	beforeEach: () => {
		const request = ask([checks]);
		chooseOption(request, 0, "Unit tests");
		chooseOption(request, 0, "Lint");
		writeText(request, 0, "smoke test");
	},
	play: async ({ canvasElement }) => {
		const docked = within(await dock(canvasElement));
		await expect(docked.getByRole("group")).toBeVisible();
		await expect(
			docked.getAllByRole("checkbox", { checked: true }),
		).toHaveLength(2);
		await expect(
			within(canvasElement).getByLabelText("Your answer"),
		).toHaveValue("smoke test");
	},
};

export const Secret: Story = {
	beforeEach: () => {
		writeText(
			ask([
				{
					header: "Token",
					question: "Paste the deploy token",
					options: [],
					multiSelect: false,
					isSecret: true,
				},
			]),
			0,
			"hunter2",
		);
	},
	play: async ({ canvasElement }) => {
		await dock(canvasElement);
		const field = within(canvasElement).getByLabelText("Your answer");
		await expect(field).toHaveAttribute("type", "password");
		await expect(field).toHaveValue("hunter2");
	},
};

/** Codex offers options only, so the box is closed. */
export const OptionsOnly: Story = {
	beforeEach: () => {
		ask([{ ...target, custom: false }], { providerId: "codex" });
	},
	play: async ({ canvasElement }) => {
		await dock(canvasElement);
		const field = within(canvasElement).getByLabelText("Your answer");
		await expect(field).toBeDisabled();
		await expect(field).toHaveAttribute(
			"placeholder",
			"Choose an option above",
		);
	},
};

export const SkipOpenCode: Story = {
	beforeEach: () => {
		seedSessions(mockOpenCodeAccount);
		ask([target], { providerId: "opencode" });
	},
	play: async ({ canvasElement }) => {
		const docked = within(await dock(canvasElement));
		await expect(docked.getByTestId("question-dock-asker")).toHaveTextContent(
			"OpenCode asks",
		);
		await expect(docked.getByRole("button", { name: "Skip" })).toBeVisible();
	},
};

export const MoreWaiting: Story = {
	beforeEach: () => {
		ask([target]);
		ask([{ ...target, header: "Window", question: "Deploy tonight?" }]);
		ask([checks]);
	},
	play: async ({ canvasElement }) => {
		const docked = within(await dock(canvasElement));
		await expect(docked.getByTestId("question-dock-more")).toHaveTextContent(
			"+2 more",
		);
		await expect(
			docked.getByTestId("question-dock-question"),
		).toHaveTextContent(target.question);
	},
};

const timing: AskUserQuestion = {
	header: "Window",
	question: "When should the deploy run?",
	options: [{ label: "Tonight" }, { label: "Tomorrow" }],
	multiSelect: false,
	custom: true,
};

/** A set: Target is answered, Window is current and not yet. */
export const AnsweredTab: Story = {
	beforeEach: () => {
		const request = ask([target, timing, checks]);
		chooseOption(request, 0, "Staging");
		showQuestion(request, 1);
	},
	play: async ({ canvasElement }) => {
		const docked = within(await dock(canvasElement));
		const answered = docked.getByRole("tab", { name: "Target, answered" });
		await expect(answered).toHaveTextContent("✓Target");
		await expect(answered).toHaveAttribute("aria-selected", "false");
		await expect(docked.getByRole("tab", { name: "Window" })).toHaveAttribute(
			"aria-selected",
			"true",
		);
		const next = within(canvasElement).getByTestId("answer-primary");
		await expect(next).toHaveTextContent("Next");
		await expect(next).toBeDisabled();
	},
};

/** More tabs than fit: they scroll; +1 more, Collapse and Skip stay put. */
export const TabsOverflowing: Story = {
	beforeEach: () => {
		seedSessions(mockOpenCodeAccount);
		ask(
			[
				"Deploy target",
				"Release window",
				"Pre-deploy checks",
				"Target region",
				"Rollback plan",
				"Who to notify",
				"Release tag name",
			].map((header) => ({ ...target, header })),
			{ providerId: "opencode" },
		);
		ask([checks], { providerId: "opencode" });
	},
	play: async ({ canvasElement }) => {
		const docked = within(await dock(canvasElement));
		const list = docked.getByRole("tablist", { name: "Questions" });
		await expect(docked.getAllByRole("tab")).toHaveLength(7);
		await expect(list.scrollWidth).toBeGreaterThan(list.clientWidth);
		// The tabs scroll; the asker keeps its whole name.
		const asker = docked.getByTestId("question-dock-asker");
		await expect(asker.scrollWidth).toBeLessThanOrEqual(asker.clientWidth);
		const edge = list.getBoundingClientRect().right;
		for (const control of [
			docked.getByTestId("question-dock-more"),
			docked.getByTestId("question-dock-toggle"),
			docked.getByRole("button", { name: "Skip" }),
		])
			await expect(control.getBoundingClientRect().left).toBeGreaterThanOrEqual(
				edge,
			);
	},
};

/** A child session in the family asks; the dock names it. */
export const ChildAsker: Story = {
	beforeEach: () => {
		applyFamilyChange({
			_tag: "snapshot",
			sequence: 0,
			rows: [
				{
					id: testId,
					accountId: "claude",
					projectSlug: "conduit",
					title: "Deploy",
					status: "idle",
				},
				{
					id: childId,
					accountId: "claude",
					parentID: testId,
					projectSlug: "conduit",
					// A side thread is titled with its whole question.
					title:
						"Check the release notes against the changelog, list every entry that is missing or out of order, and wait for my answer before you continue",
					status: "busy",
				},
			],
		});
		ask([target], { sessionId: childId });
	},
	play: async ({ canvasElement }) => {
		const node = await dock(canvasElement);
		const docked = within(node);
		await expect(docked.getByTestId("question-dock-asker")).toHaveTextContent(
			"Claude asks · Check the release notes",
		);
		// A long title truncates; the header's controls stay inside the dock.
		const edge = node.getBoundingClientRect().right;
		const toggle = docked.getByTestId("question-dock-toggle");
		await expect(toggle.getBoundingClientRect().right).toBeLessThanOrEqual(
			edge,
		);
	},
};

/** The answer is on its way; the server has not replied. */
export const Submitting: Story = {
	beforeEach: () => {
		ask([target]);
	},
	play: async ({ canvasElement }) => {
		const docked = within(await dock(canvasElement));
		await userEvent.click(docked.getByRole("radio", { name: /Staging/ }));
		await userEvent.click(within(canvasElement).getByTestId("answer-primary"));
		await expect(
			await within(canvasElement).findByTestId("answer-primary"),
		).toHaveTextContent("Submitting…");
		await expect(
			docked.getByRole("radio", { name: /Production/ }),
		).toBeDisabled();
	},
};

export const SendError: Story = {
	beforeEach: () => {
		ask([target]);
		return failRpc("AnswerQuestion");
	},
	play: async ({ canvasElement }) => {
		const docked = within(await dock(canvasElement));
		await userEvent.click(docked.getByRole("radio", { name: /Staging/ }));
		await userEvent.click(within(canvasElement).getByTestId("answer-primary"));
		await expect(await docked.findByRole("alert")).toBeVisible();
		await expect(
			within(canvasElement).getByTestId("answer-primary"),
		).toHaveTextContent("Answer");
	},
};

/** The session's draft waits under Answer mode and comes back unchanged. */
export const ParkedDraft: Story = {
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.type(
			canvas.getByRole("textbox", { name: "Message" }),
			"Keep this draft",
		);
		ask([target]);
		await expect(
			await canvas.findByTestId("answer-parked-hint"),
		).toHaveTextContent("Your draft is saved");
		await expect(canvas.getByLabelText("Your answer")).toHaveFocus();
	},
};

/** Desktop opens a popover, phone a sheet. */
export const MenuOpen: Story = {
	tags: ["viewport-capture"],
	beforeEach: () => {
		writeText(ask([target]), 0, "Hold off until Monday");
	},
	play: async ({ canvasElement }) => {
		await dock(canvasElement);
		await userEvent.click(
			within(canvasElement).getByRole("button", { name: "Answer options" }),
		);
		const item = await within(document.body).findByTestId(
			"answer-send-as-message",
		);
		await expect(item).toHaveTextContent("Send as a message instead");
		await expect(item).toHaveTextContent(
			"Interrupts the agent; the question stays unanswered",
		);
	},
};

/** A question docks above an edit of a sent message too. */
export const AboveEdit: Story = {
	beforeEach: () => {
		startMessageMove(
			testId,
			{ messageId: "msg_1" },
			"Deploy to staging please",
		);
		ask([target]);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const docked = await dock(canvasElement);
		const edit = canvas.getByRole("textbox", { name: /Edit/ });
		await expect(edit).toHaveValue("Deploy to staging please");
		await expect(
			docked.compareDocumentPosition(edit) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	},
};

const answerAnytime = (questions: AskUserQuestion[]) =>
	ask(questions, { providerId: "codex", delivery: "async" });
const chipLabels = (node: HTMLElement) =>
	within(node)
		.queryAllByTestId("question-strip-chip")
		.filter((chip) => getComputedStyle(chip).visibility !== "hidden")
		.map((chip) => chip.textContent?.trim());

/** An Answer anytime question waits in a strip over the normal composer. */
export const AsyncStrip: Story = {
	beforeEach: () => {
		answerAnytime([target]);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const node = await dock(canvasElement);
		const docked = within(node);
		await expect(node).toHaveAttribute("data-form", "strip");
		await expect(docked.getByText("Answer anytime")).toBeVisible();
		await expect(
			docked.getByTestId("question-strip-question"),
		).toHaveTextContent(target.question);
		await expect(chipLabels(node)).toEqual(
			sessionViewState.compact ? [] : ["Staging", "Production"],
		);
		await expect(
			docked.getByTestId("question-dock-toggle"),
		).toHaveAccessibleName("Expand question");
		await expect(
			docked.getByTestId("question-dock-dismiss"),
		).toHaveAccessibleName("Dismiss question");
		await expect(node.getBoundingClientRect().height).toBe(40);
		await expect(
			canvas.getByRole("textbox", { name: "Message" }),
		).toBeVisible();
		await expect(
			canvas.queryByTestId("answer-primary"),
		).not.toBeInTheDocument();
	},
};

/** A set offers no chips: the strip shows its first question and expands into the tabs. */
export const AsyncStripNoChips: Story = {
	beforeEach: () => {
		answerAnytime([checks, target]);
	},
	play: async ({ canvasElement }) => {
		const node = await dock(canvasElement);
		await expect(
			within(node).queryAllByTestId("question-strip-chip"),
		).toHaveLength(0);
		await expect(
			within(node).getByTestId("question-strip-question"),
		).toHaveTextContent(checks.question);
		await expect(within(node).queryByRole("tablist")).not.toBeInTheDocument();
	},
};

/** A long question truncates first, then the chips that still don't fit hide. A phone shows no chips. */
export const AsyncStripOverflow: Story = {
	beforeEach: () => {
		answerAnytime([
			{
				header: "Host",
				question:
					"Which host should the preview environment run on once this branch is merged into main?",
				options: [
					{ label: "Fly.io machines" },
					{ label: "Render web service" },
					{ label: "Railway" },
					{ label: "AWS ECS on Fargate" },
				],
				multiSelect: false,
				custom: true,
			},
		]);
	},
	play: async ({ canvasElement }) => {
		const node = await dock(canvasElement);
		const docked = within(node);
		const question = docked.getByTestId("question-strip-question");
		await waitFor(() =>
			expect(question.scrollWidth).toBeGreaterThan(question.clientWidth),
		);
		if (sessionViewState.compact) {
			await expect(chipLabels(node)).toEqual([]);
		} else {
			await waitFor(() => expect(chipLabels(node).length).toBeLessThan(4));
			await expect(chipLabels(node)[0]).toBe("Fly.io machines");
		}
		const edge = node.getBoundingClientRect().right;
		await expect(
			docked.getByTestId("question-dock-dismiss").getBoundingClientRect().right,
		).toBeLessThanOrEqual(edge);
	},
};

/** A blocking question collapsed: its asker and chips, and the composer stays in Answer mode. */
export const BlockingCollapsed: Story = {
	beforeEach: () => {
		setDockForm(ask([target]), "strip");
	},
	play: async ({ canvasElement }) => {
		const node = await dock(canvasElement);
		const docked = within(node);
		await expect(node).toHaveAttribute("data-form", "strip");
		await expect(docked.getByTestId("question-dock-asker")).toHaveTextContent(
			"Claude asks",
		);
		await expect(chipLabels(node)).toEqual(
			sessionViewState.compact ? [] : ["Staging", "Production"],
		);
		await expect(
			docked.queryByTestId("question-dock-dismiss"),
		).not.toBeInTheDocument();
		await expect(
			within(canvasElement).getByTestId("answer-primary"),
		).toBeVisible();
	},
};

/** An expanded Answer anytime question: Collapse and Dismiss, no Skip. */
export const AsyncExpanded: Story = {
	beforeEach: () => {
		setDockForm(answerAnytime([{ ...target, header: "" }]), "expanded");
	},
	play: async ({ canvasElement }) => {
		const node = await dock(canvasElement);
		const docked = within(node);
		await expect(node).toHaveAttribute("data-form", "expanded");
		await expect(docked.getByTestId("question-dock-asker")).toHaveTextContent(
			"Codex asks",
		);
		await expect(docked.getByRole("radiogroup")).toBeVisible();
		await expect(
			docked.getByRole("button", { name: "Collapse question" }),
		).toBeVisible();
		await expect(
			docked.getByRole("button", { name: "Dismiss question" }),
		).toBeVisible();
		await expect(
			docked.queryByRole("button", { name: "Skip" }),
		).not.toBeInTheDocument();
		await expect(
			within(canvasElement).getByTestId("answer-primary"),
		).toBeVisible();
	},
};

/** A phone viewport, in Storybook and its test runner. The visual capture sets
 *  the height from the story's tag. */
const phone = (height: number) => ({
	parameters: {
		viewport: {
			options: {
				phone: {
					name: "Phone",
					styles: { width: "390px", height: `${height}px` },
					type: "mobile",
				},
			},
		},
	},
	globals: { viewport: { value: "phone", isRotated: false } },
});

/** Types into the Answer box, which raises the keyboard. */
async function typeAnswer(canvasElement: HTMLElement, text: string) {
	const answer = within(canvasElement).getByLabelText("Your answer");
	await userEvent.type(answer, text);
	await waitFor(() => expect(sessionViewState.keyboardOpen).toBe(true));
	return answer;
}

/** A short phone with the keyboard up draws the dock as its strip. Display
 *  only: the form stays expanded, so Answer mode and the typed text stay. */
export const PhoneKeyboardFold: Story = {
	...phone(667),
	tags: ["visual-short-phone-viewport"],
	beforeEach: () => {
		ask([target]);
		return watchKeyboard();
	},
	play: async ({ canvasElement }) => {
		const answer = await typeAnswer(canvasElement, "Staging, then production");
		const node = await dock(canvasElement);
		const docked = within(node);
		await waitFor(() => expect(node).toHaveAttribute("data-collapsed", "true"));
		await expect(node).toHaveAttribute("data-form", "expanded");
		await expect(docked.getByTestId("question-dock-asker")).toHaveTextContent(
			"Claude asks",
		);
		await expect(
			docked.getByTestId("question-strip-question"),
		).toHaveTextContent(target.question);
		await expect(docked.queryAllByRole("radio")).toHaveLength(0);
		await expect(chipLabels(node)).toEqual([]);
		await expect(
			docked.getByTestId("question-dock-toggle"),
		).toHaveAccessibleName("Expand question");
		await expect(answer).toHaveFocus();
		await expect(answer).toHaveValue("Staging, then production");
		await expect(
			within(canvasElement).getByTestId("answer-primary"),
		).toHaveTextContent("Answer");
		await expect(canvasElement.querySelector("#input")).not.toBeInTheDocument();
	},
};

/** A tall phone keeps the dock expanded while typing, with no controls row. */
export const PhoneKeyboardExpanded: Story = {
	...phone(844),
	beforeEach: () => {
		ask([target]);
		return watchKeyboard();
	},
	play: async ({ canvasElement }) => {
		const answer = await typeAnswer(canvasElement, "Staging, then production");
		const node = await dock(canvasElement);
		await expect(node).not.toHaveAttribute("data-collapsed");
		await expect(within(node).getByRole("radiogroup")).toBeVisible();
		await expect(answer).toHaveFocus();
		await expect(canvasElement.querySelector("#input")).not.toBeInTheDocument();
		await expect(
			canvasElement.querySelector("#attach-btn"),
		).not.toBeInTheDocument();
	},
};
