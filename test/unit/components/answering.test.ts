import { flushSync } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	answerState,
	chooseOption,
	declineQuestion,
	dockedRequests,
	forgetSecrets,
	pickOption,
	questionHeader,
	runPrimaryAction,
	setDockForm,
	showQuestion,
	submitAnswers,
	writeText,
} from "../../../src/lib/frontend/stores/answering.svelte.js";
import {
	answerFor,
	answerKey,
	applyApprovalEnvelope,
	clearAll,
	permissionsState,
} from "../../../src/lib/frontend/stores/permissions.svelte.js";
import { rpc } from "../../../src/lib/frontend/transport/ws-rpc-client.js";
import type { QuestionRequest } from "../../../src/lib/frontend/types.js";
import { docks } from "../../../src/lib/frontend/utils/question-outcome.js";
import type { Approval } from "../../../src/lib/shared-types.js";
import { seedFamilySessions } from "../stores/session-fixtures.js";

// Failure modes: a single-select option and typed text both survive, so the
// answer is ambiguous; multi-select loses click order or drops the typed
// value; a question that takes no typed answer sends typed text anyway;
// whitespace counts as an answer; payload keys drift from "0", "1"; a failed
// submit loses the draft, swallows the error or removes the pending row; a
// draft outlives its row and reappears when the ask is re-pended, or an
// unrelated upsert wipes it; two readers of one ask disagree; the docked list
// leaks other families, orders async first or ignores a secondary pane; the
// primary action submits a half-answered set or skips the next question.

vi.mock("../../../src/lib/frontend/stores/client-identity.js", () => ({
	getBrowserClientId: vi.fn(() => "client-1"),
}));

vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: vi.fn(async () => ({ ok: true })),
}));

type QuestionRow = Extract<Approval, { _tag: "question" }>;
type Question = QuestionRow["questions"][number];

let sequence = 0;
let nextId = 0;

const single = (labels: string[], extra: Partial<Question> = {}): Question => ({
	question: "Where?",
	header: "target",
	options: labels.map((label) => ({ label })),
	multiSelect: false,
	custom: true,
	...extra,
});
const multi = (labels: string[], extra: Partial<Question> = {}): Question => ({
	...single(labels, extra),
	multiSelect: true,
});

/** Report a pending question the way the approvals subscription does. */
function ask(
	questions: Question[],
	fields: Partial<Omit<QuestionRow, "_tag" | "questions">> = {},
): QuestionRequest {
	const toolId = fields.toolId ?? `que-${++nextId}`;
	applyApprovalEnvelope({
		_tag: "upsert",
		item: {
			_tag: "question",
			sessionId: "ses-1",
			...fields,
			toolId,
			questions,
		},
		sequence: ++sequence,
	});
	flushSync();
	const request = permissionsState.pendingQuestions.find(
		(question) => question.toolId === toolId,
	);
	if (!request) throw new Error(`question ${toolId} is not pending`);
	return request;
}

function settle(toolId: string): void {
	applyApprovalEnvelope({ _tag: "remove", id: toolId, sequence: ++sequence });
	flushSync();
}

const answerRpcs = () =>
	vi.mocked(rpc).mock.calls.filter(([tag]) => tag === "AnswerQuestion");

beforeEach(() => {
	clearAll();
	flushSync();
	vi.mocked(rpc).mockClear();
	vi.mocked(rpc).mockImplementation(async () => ({ ok: true }));
});

describe("drafts", () => {
	it("lets a single-select option and typed text clear each other", () => {
		const request = ask([single(["Staging", "Prod"])]);
		chooseOption(request, 0, "Staging");
		writeText(request, 0, "Canary");
		expect(answerState(request).questions[0]).toEqual({
			text: "Canary",
			selected: [],
			answered: true,
		});
		chooseOption(request, 0, "Prod");
		expect(answerState(request).questions[0]).toEqual({
			text: "",
			selected: ["Prod"],
			answered: true,
		});
	});

	it("toggles multi-select options in click order with typed text last", async () => {
		const request = ask([multi(["Logs", "Metrics", "Traces"])]);
		chooseOption(request, 0, "Traces");
		writeText(request, 0, "  my own ");
		chooseOption(request, 0, "Logs");
		chooseOption(request, 0, "Metrics");
		chooseOption(request, 0, "Logs");
		await submitAnswers(request);
		expect(answerRpcs()[0]?.[1]).toMatchObject({
			answers: { "0": "Traces, Metrics, my own" },
		});
	});

	it("ignores typed text for a question that takes none, but not a secret", () => {
		const closed = ask([single(["Yes"], { custom: false })]);
		writeText(closed, 0, "typed");
		expect(answerState(closed).questions[0]).toEqual({
			text: "",
			selected: [],
			answered: false,
		});
		const secret = ask([single([], { custom: false, isSecret: true })]);
		writeText(secret, 0, "hunter2");
		expect(answerState(secret).questions[0]?.answered).toBe(true);
	});

	it("does not count whitespace as an answer", () => {
		const request = ask([single(["A"])]);
		writeText(request, 0, "   ");
		expect(answerState(request)).toMatchObject({
			questions: [{ answered: false }],
			canSubmit: false,
		});
	});

	it("is one record for every reader of the ask", () => {
		const request = ask([single(["A", "B"])]);
		const sameAsk = permissionsState.pendingQuestions.find(
			(question) => question.toolId === request.toolId,
		);
		if (!sameAsk) throw new Error("missing row");
		chooseOption(sameAsk, 0, "B");
		expect(answerState({ ...request }).questions[0]?.selected).toEqual(["B"]);
	});

	it("keeps a draft through unrelated upserts and drops it when its row leaves", () => {
		const request = ask([single(["A"])], { toolId: "que-kept" });
		chooseOption(request, 0, "A");
		ask([single(["Other"])]);
		expect(answerState(request).questions[0]?.selected).toEqual(["A"]);
		settle("que-kept");
		const again = ask([single(["A"])], { toolId: "que-kept" });
		expect(answerState(again).questions[0]?.selected).toEqual([]);
	});
});

describe("submit and reject", () => {
	it("sends every answer keyed by question index", async () => {
		const request = ask([single(["Staging"]), single([])]);
		chooseOption(request, 0, "Staging");
		writeText(request, 1, "Friday");
		await submitAnswers(request);
		expect(answerRpcs()).toEqual([
			[
				"AnswerQuestion",
				expect.objectContaining({
					sessionId: "ses-1",
					originId: "client-1",
					toolId: request.toolId,
					answers: { "0": "Staging", "1": "Friday" },
				}),
			],
		]);
	});

	it("sends nothing while a question is unanswered or the ask has no session", async () => {
		const partial = ask([single(["A"]), single(["B"])]);
		chooseOption(partial, 0, "A");
		await submitAnswers(partial);
		const synthetic: QuestionRequest = {
			toolId: "call-synthetic",
			sessionId: "",
			questions: [
				{
					question: "Where?",
					header: "target",
					options: [{ label: "A" }],
					multiSelect: false,
				},
			],
		};
		chooseOption(synthetic, 0, "A");
		await submitAnswers(synthetic);
		expect(rpc).not.toHaveBeenCalled();
	});

	it("is submitting until the server accepts, and never removes the row", async () => {
		let accept = (): void => {};
		vi.mocked(rpc).mockImplementationOnce(
			() => new Promise((resolve) => (accept = () => resolve({ ok: true }))),
		);
		const request = ask([single(["A"])]);
		chooseOption(request, 0, "A");
		const submitted = submitAnswers(request);
		expect(answerFor(answerKey(request))).toEqual({
			answer: "submitted",
			sent: false,
		});
		expect(answerState(request)).toMatchObject({
			action: "none",
			canSubmit: false,
		});
		accept();
		await submitted;
		expect(answerFor(answerKey(request))?.sent).toBe(true);
		expect(permissionsState.pendingQuestions).toContainEqual(request);
	});

	it("keeps the draft and hands the error back when the send fails", async () => {
		const failure = new Error("refused");
		vi.mocked(rpc).mockRejectedValueOnce(failure);
		const request = ask([single(["A"])]);
		chooseOption(request, 0, "A");
		await expect(submitAnswers(request)).rejects.toBe(failure);
		expect(answerFor(answerKey(request))).toBeUndefined();
		expect(answerState(request)).toMatchObject({
			questions: [{ selected: ["A"] }],
			canSubmit: true,
		});
		expect(permissionsState.pendingQuestions).toContainEqual(request);
	});

	it("rejects through RejectQuestion", async () => {
		const request = ask([single(["A"])], { providerId: "opencode" });
		await declineQuestion(request);
		expect(rpc).toHaveBeenCalledWith(
			"RejectQuestion",
			expect.objectContaining({ sessionId: "ses-1", toolId: request.toolId }),
		);
		expect(answerFor(answerKey(request))).toEqual({
			answer: "skipped",
			sent: true,
		});
	});
});

describe("primary action", () => {
	it("answers a single question and submits a completed set", () => {
		expect(answerState(ask([single(["A"])])).action).toBe("answer");
		const set = ask([single(["A"]), single(["B"])]);
		chooseOption(set, 0, "A");
		chooseOption(set, 1, "B");
		expect(answerState(set)).toMatchObject({ action: "submit", ready: true });
	});

	it("walks to the next unanswered question before submitting", async () => {
		const request = ask([single(["A"]), single(["B"]), single(["C"])]);
		expect(answerState(request)).toMatchObject({
			action: "next",
			ready: false,
		});
		chooseOption(request, 0, "A");
		chooseOption(request, 2, "C");
		await runPrimaryAction(request);
		expect(answerState(request)).toMatchObject({
			tab: 1,
			action: "submit",
			ready: false,
		});
		chooseOption(request, 1, "B");
		await runPrimaryAction(request);
		expect(answerRpcs()).toHaveLength(1);
	});

	it("never sends on a pick, and moves only a set's single-select on", () => {
		const lone = ask([single(["Yes", "No"])]);
		pickOption(lone, 0, "No");
		pickOption(lone, 0, "Yes");
		expect(answerState(lone)).toMatchObject({
			questions: [{ selected: ["Yes"] }],
			action: "answer",
			ready: true,
		});

		const set = ask([single(["A"]), single(["B"])]);
		pickOption(set, 0, "A");
		expect(answerState(set).tab).toBe(1);

		const several = ask([multi(["A", "B"])]);
		pickOption(several, 0, "A");
		expect(answerState(several)).toMatchObject({ tab: 0, action: "answer" });
		expect(answerRpcs()).toHaveLength(0);
	});

	it("records the tab and the dock form, which starts from delivery", () => {
		const blocking = ask([single(["A"]), single(["B"])]);
		const async = ask([single(["A"])], { delivery: "async" });
		expect(answerState(blocking).form).toBe("expanded");
		expect(answerState(async).form).toBe("strip");
		setDockForm(async, "expanded");
		showQuestion(blocking, 1);
		expect(answerState(async).form).toBe("expanded");
		expect(answerState(blocking).tab).toBe(1);
	});
});

describe("dockedRequests", () => {
	it("lists the viewed family's asks, blocking before async, in row order", () => {
		seedFamilySessions([
			{ id: "parent", title: "Parent" },
			{ id: "child", title: "Child", parentID: "parent" },
		]);
		const parentAsync = ask([single(["A"])], {
			sessionId: "parent",
			delivery: "async",
		});
		const childBlocking = ask([single(["B"])], { sessionId: "child" });
		const parentBlocking = ask([single(["C"])], { sessionId: "parent" });
		ask([single(["D"])], { sessionId: "stranger" });

		expect(dockedRequests("parent")).toEqual([
			childBlocking,
			parentBlocking,
			parentAsync,
		]);
		expect(dockedRequests("child", "session")).toEqual([childBlocking]);
		expect(dockedRequests("stranger").map((q) => q.sessionId)).toEqual([
			"stranger",
		]);
		expect(dockedRequests(null)).toEqual([]);
	});
});

describe("the Question dock", () => {
	it("takes every ask with a question, blocking or async, one question or a set", () => {
		expect(docks(ask([single(["A"])]))).toBe(true);
		expect(docks(ask([single(["A"]), single(["B"])]))).toBe(true);
		expect(docks(ask([single(["A"])], { delivery: "async" }))).toBe(true);
		expect(
			docks(ask([single(["A"]), single(["B"])], { delivery: "async" })),
		).toBe(true);
		// Nothing to answer: the composer stays the composer.
		expect(docks(ask([]))).toBe(false);
	});

	it("forgets a secret's typed text when it leaves, and keeps everything else", () => {
		const secret = ask([single([], { custom: false, isSecret: true })]);
		writeText(secret, 0, "hunter2");
		showQuestion(secret, 0);
		const plain = ask([single(["A"])]);
		writeText(plain, 0, "kept");
		forgetSecrets(secret);
		forgetSecrets(plain);
		expect(answerState(secret).questions[0]?.text).toBe("");
		expect(answerState(plain).questions[0]?.text).toBe("kept");
	});
});

it("capitalises a question header", () => {
	expect(questionHeader("scope")).toBe("Scope");
	expect(questionHeader("")).toBe("");
});
