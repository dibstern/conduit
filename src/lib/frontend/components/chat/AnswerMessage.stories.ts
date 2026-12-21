import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, within } from "storybook/test";
import type { ToolMessage } from "../../types.js";
import AnswerMessage from "./AnswerMessage.svelte";

const meta = {
	title: "Chat/AnswerMessage",
	component: AnswerMessage,
	tags: ["autodocs"],
} satisfies Meta<typeof AnswerMessage>;

export default meta;
type Story = StoryObj<typeof meta>;

const database = {
	header: "Database",
	question: "Which database should I use?",
	options: [{ label: "PostgreSQL" }, { label: "SQLite" }],
};

const answered = (questions: unknown[], answers: string[][]): ToolMessage => ({
	type: "tool",
	uuid: "story-ask",
	id: "story-ask",
	name: "AskUserQuestion",
	status: "completed",
	input: { questions },
	result: "The user answered.",
	metadata: { answers },
	createdAt: Date.UTC(2026, 0, 1, 9, 41),
	endedAt: Date.UTC(2026, 0, 1, 9, 42),
});

/** The quote line is 12px and dim, with a 2px ask-coloured left border. */
async function expectQuotes(canvasElement: HTMLElement, quotes: string[]) {
	const canvas = within(canvasElement);
	const lines = canvas.getAllByTestId("answer-quote");
	await expect(lines.map((line) => line.textContent?.trim())).toEqual(quotes);
	await expect(
		lines.map((line) => {
			const style = getComputedStyle(line);
			return [style.fontSize, style.borderLeftWidth];
		}),
	).toEqual(quotes.map(() => ["12px", "2px"]));
	await expect(
		canvas.getByRole("button", { name: "Copy message" }),
	).toBeInTheDocument();
	await expect(canvas.queryByRole("button", { name: /edit/i })).toBeNull();
	await expect(canvas.getByText("You")).toBeVisible();
}

export const Single: Story = {
	args: { tool: answered([database], [["PostgreSQL"]]) },
	play: async ({ canvasElement }) => {
		await expectQuotes(canvasElement, [
			"Answered: Which database should I use?",
		]);
		await expect(
			within(canvasElement).getByTestId("answer-text"),
		).toHaveTextContent("PostgreSQL");
	},
};

export const QuestionSet: Story = {
	args: {
		tool: answered(
			[
				database,
				{
					header: "Migrations",
					question: "Should I add migrations now?",
					options: [{ label: "Yes" }, { label: "No" }],
				},
				{ question: "Where should seed data come from?", options: [] },
			],
			[
				["PostgreSQL"],
				["Yes, but only for the orders table"],
				["The fixtures in test/seed"],
			],
		),
	},
	play: async ({ canvasElement }) => {
		await expectQuotes(canvasElement, [
			"Database: Which database should I use?",
			"Migrations: Should I add migrations now?",
			"Question 3: Where should seed data come from?",
		]);
	},
};

export const Secret: Story = {
	args: {
		tool: {
			...answered([{ ...database, isSecret: true }], [["hunter2"]]),
		},
	},
	play: async ({ canvasElement }) => {
		await expectQuotes(canvasElement, [
			"Answered: Which database should I use?",
		]);
		await expect(
			within(canvasElement).getByTestId("answer-text"),
		).toHaveTextContent("Secret answer hidden");
		await expect(canvasElement.textContent).not.toContain("hunter2");
	},
};

const codexQuestions = [
	{
		question: "Which route?",
		header: "",
		options: [{ label: "Safe" }, { label: "Scenic" }],
	},
	{ question: "Anything else?", header: "", options: [] },
];

/** Codex's own "question\nanswer" follow-up, read against the async question
 *  it answers: no Steered badge, Copy only. */
export const CodexFollowUp: Story = {
	args: {
		tool: {
			...answered(codexQuestions, []),
			input: { delivery: "async", questions: codexQuestions },
			result: "null",
			metadata: {},
		},
		followUp: {
			type: "user",
			uuid: "story-follow-up",
			inputId: "async-question:story-request:story-ask",
			text: "Which route?\nSafe, Scenic\n\nAnything else?\nShip it.",
			steered: true,
			createdAt: Date.UTC(2026, 0, 1, 9, 43),
		},
	},
	play: async ({ canvasElement }) => {
		await expectQuotes(canvasElement, [
			"Question 1: Which route?",
			"Question 2: Anything else?",
		]);
		const canvas = within(canvasElement);
		await expect(
			canvas.getAllByTestId("answer-text").map((text) => text.textContent),
		).toEqual(["Safe, Scenic", "Ship it."]);
		await expect(canvas.queryByText("Steered")).toBeNull();
	},
};
