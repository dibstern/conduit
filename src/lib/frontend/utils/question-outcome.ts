import { isRecord } from "../../utils.js";
import type {
	AskUserQuestion,
	QuestionRequest,
	ToolMessage,
} from "../types.js";

export interface QuestionAnswer {
	readonly index: number;
	readonly header: string;
	readonly question: string;
	/** Empty when this question of a set went unanswered. */
	readonly values: readonly string[];
}

/** What happened to a closed AskUserQuestion tool part. Whether it is still
 *  open is `isOpenHandBack`'s call; the tool part is the only source. */
export type QuestionOutcome =
	| { readonly kind: "answered"; readonly answers: readonly QuestionAnswer[] }
	/** An answer the outcome can't map onto the questions keeps its text. */
	| { readonly kind: "answered"; readonly raw: string }
	| { readonly kind: "declined" }
	| { readonly kind: "unanswered" };

interface InputQuestion {
	question?: string;
	header?: string;
	options?: Array<{ label?: string; description?: string }>;
	multiple?: boolean;
	multiSelect?: boolean;
	custom?: boolean;
	isOther?: boolean;
	isSecret?: boolean;
}

/** The questions on an AskUserQuestion tool input, or null without any. */
export function askedQuestions(input: unknown): AskUserQuestion[] | null {
	const questions = isRecord(input) ? input["questions"] : undefined;
	if (!Array.isArray(questions) || questions.length === 0) return null;
	return (questions as InputQuestion[]).map(askedQuestion);
}

function askedQuestion(q: InputQuestion): AskUserQuestion {
	return {
		question: q.question ?? "",
		header: q.header ?? "",
		options: (q.options ?? []).map(askedOption),
		// OpenCode's input uses `multiple`; AskUserQuestion uses `multiSelect`.
		multiSelect: q.multiSelect ?? q.multiple ?? false,
		custom: q.custom ?? q.isOther ?? true,
		...(q.isOther != null && { isOther: q.isOther }),
		...(q.isSecret != null && { isSecret: q.isSecret }),
	};
}

function askedOption(o: { label?: string; description?: string }) {
	return { label: o.label ?? "", description: o.description ?? "" };
}

/** Whether the Question dock answers this request: any with a question to
 *  answer. A blocking one docks expanded, an async one as a strip. */
export const docks = (request: QuestionRequest): boolean =>
	request.questions.length > 0;

/** An AskUserQuestion: the Question dock answers it, so it is no Q&A
 *  hand-back. The pending request decides while there is one. */
export function answersInDock(
	tool: ToolMessage,
	pending?: QuestionRequest,
): boolean {
	return tool.name === "AskUserQuestion" && (!pending || docks(pending));
}

export function questionOutcome(tool: ToolMessage): QuestionOutcome {
	if (tool.status === "error")
		return /dismiss|skip|reject|declin/i.test(tool.result ?? "")
			? { kind: "declined" }
			: { kind: "unanswered" };
	// An interrupted turn (Stop, or a message sent instead of answering) ends
	// the tool with no outcome.
	if (tool.status !== "completed") return { kind: "unanswered" };
	const text = resultText(tool);
	const questions = askedQuestions(tool.input);
	const answers = questions && parsedAnswers(tool, questions, text);
	if (answers) return { kind: "answered", answers };
	return text === null
		? { kind: "unanswered" }
		: { kind: "answered", raw: text };
}

function resultText({ input, result }: ToolMessage): string | null {
	// History returns results still JSON-encoded, so a question closed without
	// an answer reloads as '""'. Codex async questions use JSON null for theirs.
	const async = isRecord(input) && input["delivery"] === "async";
	if (!result || result === '""' || (async && result === "null")) return null;
	return cursorAnswerText(result) ?? result;
}

/** Cursor's ask_user result is the SDK's MCP envelope around the answer text. */
function cursorAnswerText(result: string): string | null {
	const envelope = parseJson(result);
	const value =
		isRecord(envelope) && envelope["status"] === "success"
			? envelope["value"]
			: undefined;
	const content = isRecord(value) ? value["content"] : undefined;
	if (!Array.isArray(content)) return null;
	const text = content
		.map((item: unknown) =>
			isRecord(item) && isRecord(item["text"])
				? item["text"]["text"]
				: undefined,
		)
		.filter((part): part is string => typeof part === "string")
		.join("\n");
	return text || null;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function parsedAnswers(
	tool: ToolMessage,
	questions: readonly AskUserQuestion[],
	text: string | null,
): QuestionAnswer[] | null {
	const structured = structuredAnswers(tool, questions, text);
	if (!structured || !fitsQuestions(structured, questions)) return null;
	const values = questions.map((question, index) =>
		answerValue(structured, question, index, questions.length),
	);
	if (!values.every(isAnswerValue)) return null;
	const answers = questions.map((question, index) => ({
		index,
		header: question.header,
		question: question.question,
		values: choices(question, values[index]),
	}));
	return answers.some((answer) => answer.values.length > 0) ? answers : null;
}

function structuredAnswers(
	tool: ToolMessage,
	questions: readonly AskUserQuestion[],
	text: string | null,
): object | null {
	let answers = answerSource(tool, text);
	if (isRecord(answers) && "answers" in answers) answers = answers["answers"];
	if (typeof answers !== "string")
		return typeof answers === "object" ? answers : null;
	return isRecord(tool.input) && tool.input["delivery"] === "async"
		? codexAnswers(answers, questions)
		: claudeAnswers(answers);
}

/** OpenCode's metadata answers, then answers on the input, then the result. */
function answerSource(tool: ToolMessage, text: string | null): unknown {
	const input = isRecord(tool.input) ? tool.input : undefined;
	return (
		tool.metadata?.["answers"] ??
		input?.["answers"] ??
		(text === null ? null : parseJson(text))
	);
}

/** Claude's and OpenCode's result text quotes each question/answer pair. */
function claudeAnswers(text: string): Record<string, string> | null {
	const byQuestion: Record<string, string> = {};
	for (const pair of text.matchAll(
		/("(?:\\.|[^"\\])*")\s*=\s*("(?:\\.|[^"\\])*")/g,
	)) {
		try {
			byQuestion[JSON.parse(pair[1] ?? '""') as string] = JSON.parse(
				pair[2] ?? '""',
			) as string;
		} catch {
			/* Unrecognised pairs keep the raw-result fallback. */
		}
	}
	return Object.keys(byQuestion).length > 0 ? byQuestion : null;
}

/** Codex's async answer quotes each question on its own line above its
 *  answer, a blank line between them (permissions.ts). */
function codexAnswers(
	text: string,
	questions: readonly AskUserQuestion[],
): Record<string, string> | null {
	const answers: Record<string, string> = {};
	let rest = text;
	for (const [index, { question }] of questions.entries()) {
		if (!rest.startsWith(`${question}\n`)) return null;
		rest = rest.slice(question.length + 1);
		const next = questions[index + 1];
		const end = next ? rest.indexOf(`\n\n${next.question}\n`) : rest.length;
		if (end < 0) return null;
		answers[String(index)] = rest.slice(0, end);
		rest = rest.slice(end + 2);
	}
	return answers;
}

// A partially recognised payload keeps its raw fallback: silently dropping an
// unfamiliar question or value would lose the user's answer.
function fitsQuestions(
	structured: object,
	questions: readonly AskUserQuestion[],
): boolean {
	if (Array.isArray(structured))
		return questions.length === 1 || structured.length <= questions.length;
	return Object.keys(structured).every((key) =>
		questions.some(
			(question, index) =>
				key === question.question ||
				key === question.header ||
				key === String(index),
		),
	);
}

function answerValue(
	structured: object,
	question: AskUserQuestion,
	index: number,
	count: number,
): unknown {
	if (Array.isArray(structured))
		return count === 1 ? structured.flat() : structured[index];
	const byQuestion = structured as Record<string, unknown>;
	return (
		byQuestion[question.question] ??
		byQuestion[String(index)] ??
		byQuestion[question.header]
	);
}

function isAnswerValue(value: unknown): value is string | string[] | undefined {
	return (
		value === undefined ||
		typeof value === "string" ||
		(Array.isArray(value) &&
			value.every((answer) => typeof answer === "string"))
	);
}

/** A multi-select answer arrives as "A, B"; split it only when every part is an option. */
function choices(
	question: AskUserQuestion,
	value: string | string[] | undefined,
): string[] {
	const answers = typeof value === "string" ? [value] : (value ?? []);
	return answers.flatMap((answer) => {
		if (!answer.trim()) return [];
		const parts = answer.split(", ");
		return question.multiSelect &&
			parts.every((part) =>
				question.options.some((option) => option.label === part),
			)
			? parts
			: [answer];
	});
}
