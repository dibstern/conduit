// AnswerMessage turns an answered AskUserQuestion into the reader's message.
// Ways it can fail, each covered below:
// - a single question loses its "Answered:" quote, or a set loses its headers;
// - a header-less question in a set gets an empty label, not "Question n";
// - a secret answer leaks into the text or the copied text;
// - an answer the outcome can't parse disappears instead of showing raw text;
// - a multi-select answer shows one value, or an unanswered one shows blank;
// - the ? pin can't find the message (data-answer-for) or focus it (tabindex);
// - Copy copies something other than what the message shows;
// - a Codex follow-up shows nothing while its question's result is unrecorded,
//   or takes the question's time instead of its own.
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import AnswerMessage from "../../../src/lib/frontend/components/chat/AnswerMessage.svelte";
import type {
	ToolMessage,
	UserMessage,
} from "../../../src/lib/frontend/types.js";
import { formatClockTime } from "../../../src/lib/frontend/utils/format.js";

const copied = vi.hoisted(() => ({ text: "" }));
vi.mock("../../../src/lib/frontend/utils/clipboard.js", () => ({
	copyToClipboard: async (text: string) => {
		copied.text = text;
		return true;
	},
}));

const target = {
	header: "Target",
	question: "Which target?",
	options: [{ label: "Staging" }, { label: "Production" }],
};

function answered(
	questions: unknown[],
	result: string,
	metadata?: Record<string, unknown>,
): ToolMessage {
	return {
		type: "tool",
		uuid: "ask-1",
		id: "call-1",
		name: "AskUserQuestion",
		status: "completed",
		input: { questions },
		result,
		...(metadata && { metadata }),
		createdAt: 1_000,
		endedAt: 2_000,
	};
}

function items(container: HTMLElement) {
	return [...container.querySelectorAll('[data-testid="answer-item"]')].map(
		(item) => [
			item.querySelector('[data-testid="answer-quote"]')?.textContent?.trim(),
			item.querySelector('[data-testid="answer-text"]')?.textContent?.trim(),
		],
	);
}

afterEach(() => {
	cleanup();
	copied.text = "";
});

describe("AnswerMessage", () => {
	it("quotes one question as Answered and shows its answer", () => {
		const { container } = render(AnswerMessage, {
			props: { tool: answered([target], '"Which target?"="Staging"') },
		});
		expect(items(container)).toEqual([["Answered: Which target?", "Staging"]]);
		const root = container.querySelector("[data-answer-for]");
		expect(root?.getAttribute("data-answer-for")).toBe("ask-1");
		expect(root?.getAttribute("tabindex")).toBe("-1");
		expect(container.textContent).toContain("You");
	});

	it("labels a set by header, or Question n without one, and joins multi-select", () => {
		const tool = answered(
			[
				target,
				{
					question: "Which regions?",
					multiSelect: true,
					options: [{ label: "EU" }, { label: "US" }],
				},
				{ header: "Notes", question: "Anything else?", options: [] },
			],
			"The user answered.",
			{ answers: [["Staging"], ["EU", "US"], []] },
		);
		const { container } = render(AnswerMessage, { props: { tool } });
		expect(items(container)).toEqual([
			["Target: Which target?", "Staging"],
			["Question 2: Which regions?", "EU, US"],
			["Notes: Anything else?", "Not answered"],
		]);
	});

	it("masks a secret answer, also when copied", async () => {
		const tool = answered(
			[{ ...target, isSecret: true }],
			'"Which target?"="hunter2"',
		);
		const { container, getByRole } = render(AnswerMessage, { props: { tool } });
		expect(items(container)).toEqual([
			["Answered: Which target?", "Secret answer hidden"],
		]);
		expect(container.textContent).not.toContain("hunter2");
		await fireEvent.click(getByRole("button", { name: "Copy message" }));
		expect(copied.text).toBe("Answered: Which target?\nSecret answer hidden");
	});

	it("masks raw text when any question is secret", () => {
		const tool = answered(
			[{ ...target, isSecret: true }],
			"hunter2 for staging",
		);
		const { container } = render(AnswerMessage, { props: { tool } });
		expect(container.textContent).not.toContain("hunter2");
		expect(container.textContent).toContain("Secret answer hidden");
	});

	it("falls back to the raw result under the question's quote", () => {
		const tool = answered([target], "Ship it to staging on Friday.");
		const { container } = render(AnswerMessage, { props: { tool } });
		expect(items(container)).toEqual([
			["Answered: Which target?", "Ship it to staging on Friday."],
		]);
	});

	it("reads a Codex follow-up's own text and time, before its question records them", () => {
		const tool: ToolMessage = {
			...answered(
				[
					{ question: "Which route?", header: "", options: [] },
					{ question: "Anything else?", header: "", options: [] },
				],
				"",
			),
			input: {
				delivery: "async",
				questions: [
					{ question: "Which route?", header: "", options: [] },
					{ question: "Anything else?", header: "", options: [] },
				],
			},
			result: "null",
		};
		const followUp: UserMessage = {
			type: "user",
			uuid: "follow-up",
			messageId: "follow-up-message",
			text: "Which route?\nSafe, Scenic\n\nAnything else?\nShip it.",
			// 37 minutes past, so no time zone shows it as the answer's own time.
			createdAt: 1_767_227_820_000,
		};
		const { container } = render(AnswerMessage, { props: { tool, followUp } });
		expect(items(container)).toEqual([
			["Question 1: Which route?", "Safe, Scenic"],
			["Question 2: Anything else?", "Ship it."],
		]);
		expect(container.textContent).toContain(
			formatClockTime(followUp.createdAt),
		);
		expect(container.textContent).not.toContain(formatClockTime(2_000));
		// The prompt rail scrolls to it by its message id.
		expect(
			container
				.querySelector("[data-answer-for]")
				?.getAttribute("data-message-id"),
		).toBe("follow-up-message");
	});

	it("copies each quote and its answer", async () => {
		const tool = answered(
			[
				target,
				{
					header: "Region",
					question: "Which region?",
					options: [{ label: "EU" }],
				},
			],
			"ok",
			{
				answers: [["Staging"], ["EU"]],
			},
		);
		const { getByRole } = render(AnswerMessage, { props: { tool } });
		await fireEvent.click(getByRole("button", { name: "Copy message" }));
		expect(copied.text).toBe(
			"Target: Which target?\nStaging\n\nRegion: Which region?\nEU",
		);
	});
});
