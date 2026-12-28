import { cleanup, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import ToolQuestionCard from "../../../src/lib/frontend/components/chat/ToolQuestionCard.svelte";
import {
	permissionsState,
	sendAnswer,
} from "../../../src/lib/frontend/stores/permissions.svelte.js";
import {
	mockQuestionAnswered,
	mockQuestionRunning,
} from "../../../src/lib/frontend/stories/mocks.js";
import { openSessionForSetup } from "../../../src/lib/frontend/stories/session-setup.js";
import type { AskUserQuestion } from "../../../src/lib/frontend/types.js";

vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: vi.fn(async () => ({ ok: true })),
}));

const sameText: AskUserQuestion[] = [
	{
		header: "model selection",
		question: "Which model would you like to use for this task?",
		options: [],
		multiSelect: false,
		custom: true,
	},
];

/** Whether the row binds the pending async question, and so points at the dock. */
function bindsPending(
	sessionId: string,
	presentation: "card" | "log" = "card",
): boolean {
	openSessionForSetup("ses-b", "project-a");
	permissionsState.pendingQuestions = [
		{ toolId: "que-a", sessionId, delivery: "async", questions: sameText },
	];
	const { container } = render(ToolQuestionCard, {
		props: { message: mockQuestionRunning, presentation },
	});
	return container.querySelector('[data-testid="question-open"]') !== null;
}

// Pending questions outlive session switches, so the text-match fallback
// must not bind another session's identical question.
describe("ToolQuestionCard content match", () => {
	afterEach(() => {
		cleanup();
		permissionsState.pendingQuestions = [];
		openSessionForSetup(null);
	});

	it("binds the viewed session's question by its text", () => {
		expect(bindsPending("ses-b")).toBe(true);
	});

	it("ignores another session's question with identical text", () => {
		expect(bindsPending("ses-a")).toBe(false);
	});

	// The dock answers an open async question: its row says it was asked and
	// is still open, and offers no form of its own.
	it.each([
		"card",
		"log",
	] as const)("reads Asked with the note Open in the %s", (presentation) => {
		expect(bindsPending("ses-b", presentation)).toBe(true);
		const text = document.body.textContent ?? "";
		expect(text).toContain("Asked");
		expect(text).toContain(sameText[0]?.question);
		expect(text).not.toContain("Asking");
		expect(text).not.toContain("Answer below");
		expect(document.querySelector(".question-card")).toBeNull();
	});
});

// An interrupted turn completes the question tool with no result.
const { result: _answer, ...interruptedQuestion } = mockQuestionAnswered;

describe("ToolQuestionCard outcome", () => {
	afterEach(cleanup);

	it.each([
		{ message: mockQuestionAnswered, label: "Answered ✓" },
		{ message: interruptedQuestion, label: "Not answered" },
		{
			message: { ...mockQuestionAnswered, result: '""' },
			label: "Not answered",
		},
	])("labels a completed question $label", ({ message, label }) => {
		const { container } = render(ToolQuestionCard, { props: { message } });
		expect(container.querySelector(".tool-subtitle-text")?.textContent).toBe(
			label,
		);
	});
});

// The dock's answer leaves with its approval row, often before the tool's
// result lands: the Turn's row must say what was sent, not "Not answered".
describe("ToolQuestionCard log row after a dock answer", () => {
	afterEach(cleanup);

	it.each([
		{ answer: "submitted" as const, label: "Answered" },
		{ answer: "skipped" as const, label: "Skipped" },
	])("reads $label while the tool still runs", async ({ answer, label }) => {
		const message = { ...mockQuestionRunning, id: `toolu_log_${answer}` };
		await sendAnswer(message.id, answer, async () => undefined);
		const { getByTestId } = render(ToolQuestionCard, {
			props: { message, presentation: "log" },
		});
		expect(getByTestId("turn-hand-back-label").textContent).toMatch(
			new RegExp(`^\\s*Asked .+ · ${label}\\s*$`),
		);
	});
});

// A blocking set docks like a lone question: the Turn keeps no form for it.
describe("ToolQuestionCard with a docked set", () => {
	afterEach(() => {
		cleanup();
		permissionsState.pendingQuestions = [];
	});

	it("points at the dock instead of rendering a question card", () => {
		permissionsState.pendingQuestions = [
			{
				toolId: "que-set",
				sessionId: "ses-b",
				toolUseId: mockQuestionRunning.id,
				questions: [
					...sameText,
					...sameText.map((q) => ({ ...q, header: "effort" })),
				],
			},
		];
		const { container, getByTestId } = render(ToolQuestionCard, {
			props: { message: mockQuestionRunning },
		});
		expect(container.querySelector(".question-card")).toBeNull();
		expect(getByTestId("question-answer-below")).toBeTruthy();
	});
});
