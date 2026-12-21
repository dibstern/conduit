import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, within } from "storybook/test";
import {
	applyApprovalEnvelope,
	clearAllPermissions,
} from "../../stores/permissions.svelte.js";
import {
	mockQuestionAnswered,
	mockQuestionPending,
	mockQuestionRunning,
	mockQuestionSkipped,
} from "../../stories/mocks.js";
import type { AskUserQuestion, ToolMessage } from "../../types.js";
import ToolQuestionCard from "./ToolQuestionCard.svelte";

const meta = {
	title: "Chat/ToolQuestionCard",
	component: ToolQuestionCard,
	tags: ["autodocs"],
	beforeEach: () => {
		clearAllPermissions();
	},
} satisfies Meta<typeof ToolQuestionCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
	args: { message: mockQuestionAnswered },
	play: async ({ canvasElement }) => {
		await canvasElement.ownerDocument.fonts.ready;
		const chosen = canvasElement.querySelector('[data-chosen="true"]');
		await expect(chosen).not.toBeNull();
		await expect(chosen?.textContent).toContain("Staging");
		await expect(chosen?.textContent).toContain("Chosen");
		await expect(
			canvasElement.querySelector(".question-raw-answer"),
		).toBeNull();
		const capsule = chosen?.querySelector(".question-chosen");
		await expect(capsule).not.toBeNull();
		if (!capsule) return;
		const style = getComputedStyle(capsule);
		await expect(parseFloat(style.borderRadius)).toBeGreaterThanOrEqual(999);
		await expect(style.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
		const palette = canvasElement.ownerDocument.createElement("span");
		palette.style.color = "var(--color-accent)";
		canvasElement.append(palette);
		await expect(style.color).toBe(getComputedStyle(palette).color);
		palette.remove();
		for (const option of canvasElement.querySelectorAll(
			".question-tool-option",
		)) {
			await expect(getComputedStyle(option).borderTopWidth).toBe("0px");
			const control = option.querySelector(".question-tool-option-control");
			const content = option.querySelector(".question-tool-option-content");
			const label = option.querySelector(".question-tool-option-label");
			if (!control || !content || !label)
				throw new Error("Missing question option");
			const font = getComputedStyle(label);
			const context = canvasElement.ownerDocument
				.createElement("canvas")
				.getContext("2d");
			if (!context) throw new Error("Missing text measurement context");
			context.font = `${font.fontStyle} ${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
			const x = context.measureText("x");
			const baseline = canvasElement.ownerDocument.createElement("span");
			baseline.style.cssText =
				"display:inline-block;width:0;height:0;vertical-align:baseline";
			label.prepend(baseline);
			const xCenter =
				baseline.getBoundingClientRect().top -
				(x.actualBoundingBoxAscent - x.actualBoundingBoxDescent) / 2;
			baseline.remove();
			const controlRect = control.getBoundingClientRect();
			await expect(
				Math.abs(controlRect.top + controlRect.height / 2 - xCenter),
			).toBeLessThanOrEqual(0.5);
			const style = getComputedStyle(option);
			const expectedHeight =
				content.getBoundingClientRect().height +
				parseFloat(style.paddingTop) +
				parseFloat(style.paddingBottom);
			await expect(
				Math.abs(option.getBoundingClientRect().height - expectedHeight),
			).toBeLessThanOrEqual(0.5);
		}
	},
};

export const Active: Story = {
	args: { message: mockQuestionRunning },
	play: async ({ canvasElement }) => {
		await expect(
			canvasElement.querySelector('[data-flow-glyph="running"]'),
		).toBeVisible();
	},
};

export const WaitingWithoutQuestionData: Story = {
	args: { message: mockQuestionPending },
};

export const Skipped: Story = {
	args: { message: mockQuestionSkipped },
	play: async ({ canvasElement }) => {
		const skipped = within(canvasElement).getByText("Skipped");
		const headerIcon = canvasElement.querySelector(".tool-status-icon");
		await expect(getComputedStyle(skipped).color).toBe(
			headerIcon ? getComputedStyle(headerIcon).color : "missing icon",
		);
		await expect(
			canvasElement.querySelector(".question-tool-header .text-error"),
		).toBeNull();
	},
};

export const ClaudeAnswer: Story = {
	...Default,
	args: {
		message: {
			...mockQuestionAnswered,
			result: JSON.stringify(
				'Your questions have been answered: "Where should this be deployed?"="Staging". You can now continue with these answers in mind.',
			),
		},
	},
};

export const StructuredAnswers: Story = {
	...Default,
	args: {
		message: {
			...mockQuestionAnswered,
			metadata: { answers: { "Where should this be deployed?": "Staging" } },
			result: "Your questions have been answered.",
		},
	},
};

export const FreeTextAnswer: Story = {
	args: {
		message: {
			...mockQuestionAnswered,
			result: JSON.stringify({
				answers: { "0": "An isolated preview environment" },
			}),
		},
	},
	play: async ({ canvasElement }) => {
		const answer = within(canvasElement).getByText(
			"An isolated preview environment",
		);
		await expect(getComputedStyle(answer).fontFamily).not.toContain("Mono");
		await expect(
			canvasElement.querySelector(".question-raw-answer"),
		).toBeNull();
		await expect(
			canvasElement.querySelector('[data-chosen="true"]'),
		).toBeNull();
	},
};

export const UnparsedAnswer: Story = {
	args: {
		message: {
			...mockQuestionAnswered,
			result: "Provider returned an unfamiliar answer format.",
		},
	},
	play: async ({ canvasElement }) => {
		await expect(
			within(canvasElement).getByText(
				"Provider returned an unfamiliar answer format.",
			),
		).toBeVisible();
		await expect(
			canvasElement.querySelector(".question-raw-answer"),
		).not.toBeNull();
	},
};

export const PartiallyRecognisedAnswer: Story = {
	...UnparsedAnswer,
	args: {
		message: {
			...mockQuestionAnswered,
			result: JSON.stringify({
				answers: {
					"0": "Staging",
					"An unknown question": "Keep this answer visible",
				},
			}),
		},
	},
	play: async ({ canvasElement }) => {
		const fallback = canvasElement.querySelector(".question-raw-answer");
		await expect(fallback?.textContent).toContain("Keep this answer visible");
	},
};

export const SecretAnswer: Story = {
	args: {
		message: {
			...mockQuestionAnswered,
			input: {
				tool: "AskUserQuestion",
				questions: [
					{
						header: "API token",
						question: "Which API token should be used?",
						options: [],
						isSecret: true,
						isOther: false,
					},
				],
			},
			result: "private-token-must-stay-hidden",
		},
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByText("Secret answer hidden")).toBeVisible();
		await expect(canvasElement).not.toHaveTextContent(
			"private-token-must-stay-hidden",
		);
	},
};

export const Final: Story = {
	...Default,
	args: {
		message: { ...mockQuestionAnswered, createdAt: 1000, endedAt: 45000 },
	},
	globals: { theme: "dark" },
	play: async (context) => {
		await Default.play?.(context);
		const header = context.canvasElement.querySelector(".question-tool-header");
		const verb = header?.querySelector(".question-tool-verb");
		const argument = header?.querySelector(".question-tool-argument");
		const time = header?.querySelector("time");
		await expect(header?.getBoundingClientRect().height).toBe(26);
		if (!verb || !argument || !time)
			throw new Error("Missing question step header");
		await expect(getComputedStyle(verb).fontSize).toBe("12.5px");
		await expect(getComputedStyle(verb).fontWeight).toBe("400");
		await expect(getComputedStyle(argument).fontSize).toBe("11.5px");
		await expect(getComputedStyle(time).fontSize).toBe("10.12px");
	},
};
export const FinalLight: Story = { ...Final, globals: { theme: "light" } };
export const ActiveLight: Story = { ...Active, globals: { theme: "light" } };

const asyncQuestions: AskUserQuestion[] = [
	{
		header: "",
		question: "Which database should I use?",
		options: [{ label: "PostgreSQL" }, { label: "SQLite" }],
		multiSelect: false,
		custom: true,
	},
];
const asyncMessage: ToolMessage = {
	...mockQuestionAnswered,
	id: "codex-async-question",
	input: { delivery: "async", questions: asyncQuestions },
	result: "null",
};

/** An open Answer anytime question: the dock answers it, so the row reads
 *  Asked with the note Open. */
export const AsyncOpen: Story = {
	args: { message: asyncMessage },
	beforeEach: () => {
		applyApprovalEnvelope({
			_tag: "upsert",
			sequence: 1,
			item: {
				_tag: "question",
				toolId: asyncMessage.id,
				toolUseId: asyncMessage.id,
				sessionId: "test-session",
				providerId: "codex",
				delivery: "async",
				questions: asyncQuestions,
			},
		});
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvasElement).toHaveTextContent(
			"Asked Which database should I use?",
		);
		await expect(canvas.getByTestId("question-open")).toHaveTextContent("Open");
		await expect(canvas.queryByRole("button")).not.toBeInTheDocument();
	},
};

export const AsyncAnswered: Story = {
	args: {
		message: {
			...asyncMessage,
			result: "Which database should I use?\nPostgreSQL",
		},
	},
	// Codex quotes the question above the answer; the card reads the choice.
	play: async ({ canvasElement }) => {
		await expect(
			canvasElement.querySelector(".question-raw-answer"),
		).toBeNull();
		await expect(
			canvasElement.querySelector('[data-chosen="true"]'),
		).toHaveTextContent("PostgreSQL");
	},
};

export const AsyncDismissed: Story = {
	args: { message: asyncMessage },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByText("Dismissed")).toBeVisible();
		await expect(
			canvas.queryByRole("button", { name: "Dismiss question" }),
		).not.toBeInTheDocument();
	},
};

/** A settled Asked row: the answer lives in the Answer message, never here. */
const expectAskedRow =
	(label: string): NonNullable<Story["play"]> =>
	async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("turn-hand-back-label")).toHaveTextContent(
			label,
		);
		await expect(canvas.getByTestId("turn-hand-back-row")).toHaveTextContent(
			/^\?/,
		);
		await expect(canvas.queryByText(/→|Staging/)).toBeNull();
	};

export const LogAnswered: Story = {
	args: { message: mockQuestionAnswered, presentation: "log" },
	play: expectAskedRow("Asked Where should this be deployed?"),
};

export const LogSkipped: Story = {
	args: { message: mockQuestionSkipped, presentation: "log" },
	play: expectAskedRow("Asked Shall I proceed with the refactor? · Skipped"),
};

export const LogNotAnswered: Story = {
	args: {
		message: {
			...mockQuestionAnswered,
			status: "error",
			result: "The run ended before an answer.",
		},
		presentation: "log",
	},
	play: expectAskedRow("Asked Where should this be deployed? · Not answered"),
};
