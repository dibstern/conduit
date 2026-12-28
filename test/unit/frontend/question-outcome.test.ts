// Failure modes: a closed question with no answer reads as answered (empty
// result, history's JSON-encoded '""', a Codex async dismiss's "null", an
// interrupted turn's ended part); a real "null" answer to a blocking question
// is dropped; a skip, dismiss or reject reads as an error instead of declined,
// or another error reads as declined; a provider's answer shape goes unparsed
// (OpenCode metadata answers, answers on the input, Claude "Q"="A" text, Cursor's
// SDK envelope, Codex's async "question\nanswer" blocks, live or JSON-encoded
// from history, with an empty answer or a blank line inside one); a parsed answer lands on the wrong question (index, header or
// question-text keys); a multi-select "A, B" stays one value or a free answer
// containing ", " is split; a partially recognised payload drops the user's
// answer instead of keeping the raw text; a running question reads as closed;
// asked questions lose OpenCode's `multiple`, `isOther` or `isSecret`, or gain
// fields their input never had. The Question dock takes a set, or leaves a
// question asked alone, blocking or async, with its card.
import { describe, expect, it } from "vitest";
import type {
	QuestionRequest,
	ToolMessage,
} from "../../../src/lib/frontend/types.js";
import {
	answersInDock,
	askedQuestions,
	questionOutcome,
} from "../../../src/lib/frontend/utils/question-outcome.js";

describe("askedQuestions", () => {
	it("normalises each provider's question fields", () => {
		expect(
			askedQuestions({
				questions: [
					{ question: "Pick", options: [{ label: "A" }], multiple: true },
					{
						header: "Key",
						options: [],
						multiSelect: false,
						isOther: false,
						isSecret: true,
					},
					{ question: "Why?", header: "Reason", custom: true, isOther: false },
				],
			}),
		).toEqual([
			{
				question: "Pick",
				header: "",
				options: [{ label: "A", description: "" }],
				multiSelect: true,
				custom: true,
			},
			{
				question: "",
				header: "Key",
				options: [],
				multiSelect: false,
				custom: false,
				isOther: false,
				isSecret: true,
			},
			{
				question: "Why?",
				header: "Reason",
				options: [],
				multiSelect: false,
				custom: true,
				isOther: false,
			},
		]);
	});

	it.each([
		undefined,
		null,
		"text",
		{},
		{ questions: [] },
		{ questions: "x" },
	])("has no questions for %j", (input) => {
		expect(askedQuestions(input)).toBeNull();
	});
});

const part = (fields: Partial<ToolMessage>): ToolMessage => ({
	type: "tool",
	uuid: "msg-q",
	id: "tool-q",
	name: "AskUserQuestion",
	status: "completed",
	...fields,
});

// Captured from test/fixtures/opencode-wire/global-stream-1.18.34.jsonl.
const opencodeInput = {
	questions: [
		{
			question: "Continue the contract test?",
			header: "Contract",
			options: [{ label: "Continue", description: "Finish this test" }],
			multiple: false,
		},
	],
};
const opencodeOutput =
	'User has answered your questions: "Continue the contract test?"="Continue". You can now continue with the user\'s answers in mind.';
const continueAnswer = [
	{
		index: 0,
		header: "Contract",
		question: "Continue the contract test?",
		values: ["Continue"],
	},
];

// Claude's AskUserQuestion input; its result is the same "Q"="A" text.
const claudeInput = {
	questions: [
		{
			question: "Which checks should run?",
			header: "Checks",
			options: [{ label: "Lint" }, { label: "Unit" }, { label: "E2E" }],
			multiSelect: true,
		},
		{
			question: "Where should this be deployed?",
			header: "Target",
			options: [{ label: "Staging" }, { label: "Production" }],
			multiSelect: false,
		},
	],
};

// codex-item-mapper.ts asks; permissions.ts resolveAsyncQuestion answers.
const codexAsyncInput = {
	tool: "AskUserQuestion",
	delivery: "async",
	questions: [
		{
			question: "Which database should I use?",
			header: "",
			options: [{ label: "PostgreSQL" }, { label: "SQLite" }],
			multiSelect: false,
			custom: true,
		},
	],
};

const database = (value: string) => ({
	index: 0,
	header: "",
	question: "Which database should I use?",
	values: [value],
});
const codexAsyncSet = {
	...codexAsyncInput,
	questions: ["Which route?", "Anything else?"].map((question) => ({
		question,
		header: "",
		options: [],
		multiSelect: false,
		custom: true,
	})),
};

// cursor-tool-events.ts maps ask_user; its result is the SDK's MCP envelope
// around cursor-questions.ts's JSON.stringify(answers).
const cursorInput = {
	tool: "AskUserQuestion",
	questions: [
		{
			header: "Colour",
			question: "Pick a colour",
			options: [{ label: "Green" }, { label: "Blue" }],
		},
	],
};
const cursorEnvelope = (text: string) =>
	JSON.stringify({
		status: "success",
		value: { content: [{ text: { text } }], isError: false },
	});
const greenAnswer = [
	{ index: 0, header: "Colour", question: "Pick a colour", values: ["Green"] },
];

describe("questionOutcome", () => {
	it.each<[string, Partial<ToolMessage>, ReturnType<typeof questionOutcome>]>([
		[
			"OpenCode structured metadata answers",
			{
				input: opencodeInput,
				metadata: { answers: [["Continue"]], truncated: false },
				result: opencodeOutput,
			},
			{ kind: "answered", answers: continueAnswer },
		],
		[
			"answers on the tool input",
			{
				input: { ...opencodeInput, answers: { Contract: "Continue" } },
				result: "",
			},
			{ kind: "answered", answers: continueAnswer },
		],
		[
			'OpenCode/Claude "Q"="A" result text',
			{ input: opencodeInput, result: opencodeOutput },
			{ kind: "answered", answers: continueAnswer },
		],
		[
			'Claude result text JSON-encoded by history, multi-select split on ", "',
			{
				input: claudeInput,
				result: JSON.stringify(
					'User has answered your questions: "Which checks should run?"="Lint, E2E", "Where should this be deployed?"="Staging". You can now continue.',
				),
			},
			{
				kind: "answered",
				answers: [
					{
						index: 0,
						header: "Checks",
						question: "Which checks should run?",
						values: ["Lint", "E2E"],
					},
					{
						index: 1,
						header: "Target",
						question: "Where should this be deployed?",
						values: ["Staging"],
					},
				],
			},
		],
		[
			'a free answer containing ", " stays whole',
			{
				input: claudeInput,
				result: '"Which checks should run?"="Lint, and smoke tests"',
			},
			{
				kind: "answered",
				answers: [
					{
						index: 0,
						header: "Checks",
						question: "Which checks should run?",
						values: ["Lint, and smoke tests"],
					},
					{
						index: 1,
						header: "Target",
						question: "Where should this be deployed?",
						values: [],
					},
				],
			},
		],
		[
			"answers keyed by index",
			{
				input: opencodeInput,
				result: JSON.stringify({ answers: { "0": "Continue" } }),
			},
			{ kind: "answered", answers: continueAnswer },
		],
		[
			"Cursor answer inside the SDK envelope",
			{ input: cursorInput, result: cursorEnvelope('{"0":"Green"}') },
			{ kind: "answered", answers: greenAnswer },
		],
		[
			"Cursor answer without an envelope",
			{ input: cursorInput, result: '{"0":"Green"}' },
			{ kind: "answered", answers: greenAnswer },
		],
		[
			"Cursor text the outcome cannot parse keeps the envelope's text",
			{
				input: cursorInput,
				result: cursorEnvelope("Question request failed or was cancelled."),
			},
			{ kind: "answered", raw: "Question request failed or was cancelled." },
		],
		[
			"Codex async answer text",
			{
				input: codexAsyncInput,
				result: "Which database should I use?\nPostgreSQL",
			},
			{ kind: "answered", answers: [database("PostgreSQL")] },
		],
		[
			"Codex async answer from history, JSON-encoded",
			{
				input: codexAsyncInput,
				result: JSON.stringify("Which database should I use?\nSQLite, mostly"),
			},
			{ kind: "answered", answers: [database("SQLite, mostly")] },
		],
		[
			"Codex async answer holding a blank line",
			{
				input: codexAsyncInput,
				result: "Which database should I use?\nPostgreSQL\n\nthen SQLite",
			},
			{ kind: "answered", answers: [database("PostgreSQL\n\nthen SQLite")] },
		],
		[
			"Codex async set, one left empty",
			{
				input: codexAsyncSet,
				result: "Which route?\n\n\nAnything else?\nShip it.",
			},
			{
				kind: "answered",
				answers: [
					{ index: 0, header: "", question: "Which route?", values: [] },
					{
						index: 1,
						header: "",
						question: "Anything else?",
						values: ["Ship it."],
					},
				],
			},
		],
		[
			"Codex async text that doesn't quote its questions stays raw",
			{ input: codexAsyncSet, result: "Which route?\nSafe" },
			{ kind: "answered", raw: "Which route?\nSafe" },
		],
		[
			"unparseable text stays raw",
			{ input: opencodeInput, result: "The user picked the second one" },
			{ kind: "answered", raw: "The user picked the second one" },
		],
		[
			"a partially recognised payload stays raw",
			{
				input: opencodeInput,
				result: JSON.stringify({
					answers: { "0": "Continue", "An unknown question": "Keep" },
				}),
			},
			{
				kind: "answered",
				raw: JSON.stringify({
					answers: { "0": "Continue", "An unknown question": "Keep" },
				}),
			},
		],
		[
			"a non-string answer value stays raw",
			{ input: opencodeInput, result: JSON.stringify({ answers: { "0": 3 } }) },
			{ kind: "answered", raw: JSON.stringify({ answers: { "0": 3 } }) },
		],
		[
			"no question data keeps the raw result",
			{ result: '["Staging"]' },
			{ kind: "answered", raw: '["Staging"]' },
		],
		[
			'a blocking question\'s literal "null" answer',
			{ input: opencodeInput, result: "null" },
			{ kind: "answered", raw: "null" },
		],
		[
			"skipped",
			{
				input: opencodeInput,
				status: "error",
				result: "User skipped the question",
			},
			{ kind: "declined" },
		],
		[
			"dismissed",
			{
				input: opencodeInput,
				status: "error",
				result: "Question was dismissed",
			},
			{ kind: "declined" },
		],
		[
			"rejected",
			{
				input: opencodeInput,
				status: "error",
				result: "The user rejected this",
			},
			{ kind: "declined" },
		],
		[
			"declined",
			{ input: opencodeInput, status: "error", result: "Declined by user" },
			{ kind: "declined" },
		],
		[
			"another error",
			{ input: opencodeInput, status: "error", result: "Tool crashed" },
			{ kind: "unanswered" },
		],
		[
			"empty result",
			{ input: opencodeInput, result: "" },
			{ kind: "unanswered" },
		],
		["no result", { input: opencodeInput }, { kind: "unanswered" }],
		[
			"history's JSON-encoded empty result",
			{ input: opencodeInput, result: '""' },
			{ kind: "unanswered" },
		],
		[
			"Codex async dismiss",
			{ input: codexAsyncInput, result: "null" },
			{ kind: "unanswered" },
		],
		[
			"Codex async asked, not yet answered",
			{ input: codexAsyncInput },
			{ kind: "unanswered" },
		],
		[
			"interrupted turn",
			{ input: opencodeInput, status: "ended", result: opencodeOutput },
			{ kind: "unanswered" },
		],
		[
			"still running",
			{ input: opencodeInput, status: "running" },
			{ kind: "unanswered" },
		],
		[
			"structured answers that are all empty",
			{ input: opencodeInput, metadata: { answers: [[""]] }, result: '""' },
			{ kind: "unanswered" },
		],
	])("%s", (_name, fields, expected) => {
		expect(questionOutcome(part(fields))).toEqual(expected);
	});
});

describe("answersInDock", () => {
	const one = [{ question: "Pick", options: [{ label: "A" }] }];
	it.each<[string, Partial<ToolMessage>, boolean]>([
		["a blocking question asked alone", { input: { questions: one } }, true],
		["a set", { input: { questions: [...one, ...one] } }, true],
		[
			"an async question",
			{ input: { questions: one, delivery: "async" } },
			true,
		],
		[
			"an async set",
			{ input: { questions: [...one, ...one], delivery: "async" } },
			true,
		],
		["a plan", { name: "ExitPlanMode", input: { questions: one } }, false],
		["an answered question whose input has not filled in", { input: {} }, true],
	])("%s", (_name, fields, expected) => {
		expect(answersInDock(part(fields))).toBe(expected);
	});

	// OpenCode stores `questions: null` on the tool until it completes: only
	// the pending request says what is being asked.
	const asked = (fields: Partial<QuestionRequest>): QuestionRequest => ({
		toolId: "q1",
		sessionId: "s1",
		questions: [
			{
				question: "Pick",
				header: "",
				options: [],
				multiSelect: false,
				custom: true,
			},
		],
		...fields,
	});
	it.each<[string, QuestionRequest, boolean]>([
		["a pending question asked alone", asked({}), true],
		[
			"a pending set",
			asked({ questions: [...asked({}).questions, ...asked({}).questions] }),
			true,
		],
		["a pending async question", asked({ delivery: "async" }), true],
		[
			"a pending async set",
			asked({
				delivery: "async",
				questions: [...asked({}).questions, ...asked({}).questions],
			}),
			true,
		],
		["a pending request with nothing to ask", asked({ questions: [] }), false],
	])("decides from %s when the tool input is empty", (_name, pending, expected) => {
		expect(answersInDock(part({ input: { questions: null } }), pending)).toBe(
			expected,
		);
	});
});
