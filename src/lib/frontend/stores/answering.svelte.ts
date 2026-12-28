// The answer in progress for each open question, one record per ask. Every
// surface that answers a question reads and writes it here, so they agree on
// what is picked, what is typed and what the primary action does.
//
// Pending rows, the sent answers and sendAnswer belong to the permissions
// store; this module only reads them. Records live in memory only, secret
// entries included, and go when their row leaves the store.

import { untrack } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { rpc } from "../transport/ws-rpc-client.js";
import type { AskUserQuestion, QuestionRequest } from "../types.js";
import { getBrowserClientId } from "./client-identity.js";
import {
	answerFor,
	answerKey,
	permissionsState,
	sendAnswer,
} from "./permissions.svelte.js";
import { sessionState } from "./session.svelte.js";

type Draft = { readonly text: string; readonly selected: readonly string[] };
export type DockForm = "expanded" | "strip";
type AnswerRecord = {
	readonly drafts: readonly Draft[];
	readonly tab: number;
	readonly form: DockForm;
};

const records = new SvelteMap<string, AnswerRecord>();
const noDraft: Draft = { text: "", selected: [] };

// A record goes with its row, whether this page answered it or not.
let pendingKeys = new Set<string>();
$effect.root(() => {
	$effect(() => {
		const keys = new Set(permissionsState.pendingQuestions.map(answerKey));
		untrack(() => {
			for (const key of pendingKeys) if (!keys.has(key)) records.delete(key);
		});
		pendingKeys = keys;
	});
});

/**
 * The open asks a session's view answers: its family's when it is in the
 * family, otherwise its own; a secondary pane passes "session" for only its
 * own. Blocking asks come before async ones, then store row order. The first
 * is the docked request.
 */
export function dockedRequests(
	sessionId: string | null,
	scope: "family" | "session" = "family",
): QuestionRequest[] {
	const family = new Set(sessionState.familySessions.map(({ id }) => id));
	const ids: ReadonlySet<string | null> =
		scope === "family" && family.has(sessionId ?? "")
			? family
			: new Set([sessionId]);
	const asks = permissionsState.pendingQuestions.filter((question) =>
		ids.has(question.sessionId),
	);
	return [
		...asks.filter((question) => question.delivery !== "async"),
		...asks.filter((question) => question.delivery === "async"),
	];
}

const recordOf = (request: QuestionRequest): AnswerRecord =>
	records.get(answerKey(request)) ?? {
		drafts: [],
		tab: 0,
		form: request.delivery === "async" ? "strip" : "expanded",
	};

function updateDraft(
	request: QuestionRequest,
	index: number,
	change: (draft: Draft) => Draft,
): void {
	const record = recordOf(request);
	const drafts = request.questions.map((_, i) => {
		const draft = record.drafts[i] ?? noDraft;
		return i === index ? change(draft) : draft;
	});
	records.set(answerKey(request), { ...record, drafts });
}

/** What the provider receives for one question; "" is unanswered. */
function encode(question: AskUserQuestion, draft: Draft): string {
	const text = draft.text.trim();
	if (question.multiSelect)
		return [...draft.selected, ...(text ? [text] : [])].join(", ");
	return text || (draft.selected[0] ?? "");
}

/** Answer for a lone question, Next while another is open, else Submit. */
function primaryAction(
	questions: readonly { answered: boolean }[],
	tab: number,
	sent: boolean,
): "none" | "answer" | "next" | "submit" {
	if (sent) return "none";
	if (questions.length <= 1) return "answer";
	return questions.some((q, i) => i !== tab && !q.answered) ? "next" : "submit";
}

export function answerState(request: QuestionRequest) {
	const { drafts, tab, form } = recordOf(request);
	const questions = request.questions.map((question, i) => {
		const draft = drafts[i] ?? noDraft;
		return { ...draft, answered: encode(question, draft) !== "" };
	});
	const sent = answerFor(answerKey(request)) !== undefined;
	const canSubmit = !sent && questions.every((q) => q.answered);
	const action = primaryAction(questions, tab, sent);
	return {
		questions,
		tab,
		form,
		action,
		canSubmit,
		/** Whether the primary action may run: Next needs the current answer. */
		ready: action === "next" ? questions[tab]?.answered === true : canSubmit,
	} as const;
}

/** A single-select option replaces the answer; a multi-select one toggles. */
export function chooseOption(
	request: QuestionRequest,
	index: number,
	label: string,
): void {
	const multiSelect = request.questions[index]?.multiSelect;
	updateDraft(request, index, (draft) =>
		multiSelect
			? {
					...draft,
					selected: draft.selected.includes(label)
						? draft.selected.filter((picked) => picked !== label)
						: [...draft.selected, label],
				}
			: { text: "", selected: [label] },
	);
}

/** Typed text, for a question that takes it; on a single-select it replaces
 *  the picked option. */
export function writeText(
	request: QuestionRequest,
	index: number,
	text: string,
): void {
	const question = request.questions[index];
	if (!question?.custom && !question?.isSecret) return;
	updateDraft(request, index, (draft) =>
		question.multiSelect ? { ...draft, text } : { text, selected: [] },
	);
}

/** Drop a secret's typed text once nothing shows it. A record already gone
 *  with its row stays gone. */
export function forgetSecrets(request: QuestionRequest): void {
	const key = answerKey(request);
	const record = records.get(key);
	if (!record) return;
	const drafts = record.drafts.map((draft, i) =>
		request.questions[i]?.isSecret ? { ...draft, text: "" } : draft,
	);
	records.set(key, { ...record, drafts });
}

export function showQuestion(request: QuestionRequest, tab: number): void {
	records.set(answerKey(request), { ...recordOf(request), tab });
}

export function setDockForm(request: QuestionRequest, form: DockForm): void {
	records.set(answerKey(request), { ...recordOf(request), form });
}

function showNextOpen(request: QuestionRequest): void {
	const { questions, tab } = answerState(request);
	const next = questions
		.map((_, step) => (tab + 1 + step) % questions.length)
		.find((i) => i !== tab && !questions[i]?.answered);
	if (next !== undefined) showQuestion(request, next);
}

/** A click on an option. It never sends: the reader can still change the pick.
 *  A single-select in a set moves on to the next unanswered question. */
export function pickOption(
	request: QuestionRequest,
	index: number,
	label: string,
): void {
	chooseOption(request, index, label);
	if (!request.questions[index]?.multiSelect) showNextOpen(request);
}

/** What the primary action's button says; "none" is an answer on its way. */
export const primaryLabels = {
	none: "Submitting…",
	answer: "Answer",
	next: "Next",
	submit: "Submit",
} as const;

/** Answer, Next or Submit, whichever the record calls for. */
export function runPrimaryAction(request: QuestionRequest): Promise<void> {
	const { action, ready } = answerState(request);
	if (!ready) return Promise.resolve();
	if (action === "next") {
		showNextOpen(request);
		return Promise.resolve();
	}
	return submitAnswers(request);
}

function answerWith(
	request: QuestionRequest,
	answer: "submitted" | "skipped",
	call: (ask: {
		sessionId: string;
		originId: string;
		commandId: string;
		toolId: string;
	}) => Promise<unknown>,
): Promise<void> {
	const { sessionId, toolId } = request;
	// A card rebuilt from tool input has no session to answer through.
	if (!sessionId) return Promise.resolve();
	return sendAnswer(answerKey(request), answer, () =>
		call({
			sessionId,
			originId: getBrowserClientId(),
			commandId: crypto.randomUUID(),
			toolId,
		}),
	);
}

/** Send the whole answer once every question has one. A failure rejects and
 *  keeps the record; the row leaves only through the approvals feed. */
export function submitAnswers(request: QuestionRequest): Promise<void> {
	if (!answerState(request).canSubmit) return Promise.resolve();
	const { drafts } = recordOf(request);
	const answers = Object.fromEntries(
		request.questions.map((question, i) => [
			String(i),
			encode(question, drafts[i] ?? noDraft),
		]),
	);
	return answerWith(request, "submitted", (ask) =>
		rpc("AnswerQuestion", { ...ask, answers }),
	);
}

/** Skip a blocking question or dismiss an async one. */
export function declineQuestion(request: QuestionRequest): Promise<void> {
	return answerWith(request, "skipped", (ask) => rpc("RejectQuestion", ask));
}

export const questionHeader = (header: string): string =>
	header.charAt(0).toUpperCase() + header.slice(1);
