// Replays of QuestionAnswering.tla's guards in the real Answering store and turn helpers.
// check.sh copies this file to test/unit/components/ and deletes it after the run. Each test
// is titled with the Break it guards: it passes at the sync commit and fails with that break
// applied to the code.
import { flushSync } from "svelte";
import { beforeEach, expect, it, vi } from "vitest";
import {
	answerState,
	declineQuestion,
	runPrimaryAction,
	submitAnswers,
	writeText,
} from "../../../src/lib/frontend/stores/answering.svelte.js";
import {
	applyApprovalEnvelope,
	clearAll,
	permissionsState,
} from "../../../src/lib/frontend/stores/permissions.svelte.js";
import { rpc } from "../../../src/lib/frontend/transport/ws-rpc-client.js";
import type {
	QuestionRequest,
	ToolMessage,
} from "../../../src/lib/frontend/types.js";
import {
	isAnsweredQuestion,
	isOpenHandBack,
} from "../../../src/lib/frontend/utils/turns.js";
import type { Approval } from "../../../src/lib/shared-types.js";

vi.mock("../../../src/lib/frontend/stores/client-identity.js", () => ({
	getBrowserClientId: vi.fn(() => "client-1"),
}));
vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: vi.fn(async () => ({ ok: true })),
}));

type QuestionRow = Extract<Approval, { _tag: "question" }>;
const row = (toolId: string): QuestionRow => ({
	_tag: "question",
	sessionId: "ses-1",
	toolId,
	questions: [
		{
			question: "Where?",
			header: "target",
			options: [{ label: "Staging" }],
			multiSelect: false,
			custom: true,
		},
	],
});
let sequence = 0;
function ask(toolId: string): QuestionRequest {
	applyApprovalEnvelope({
		_tag: "upsert",
		item: row(toolId),
		sequence: ++sequence,
	});
	flushSync();
	const request = permissionsState.pendingQuestions.find(
		(q) => q.toolId === toolId,
	);
	if (!request) throw new Error(`${toolId} is not pending`);
	return request;
}
const answerCalls = () =>
	vi
		.mocked(rpc)
		.mock.calls.filter(
			([tag]) => tag === "AnswerQuestion" || tag === "RejectQuestion",
		);

beforeEach(() => {
	clearAll();
	flushSync();
	vi.mocked(rpc).mockClear();
	vi.mocked(rpc).mockImplementation(async () => ({ ok: true }));
});

it("late-mark: a second Enter, click or Dismiss while an answer is in flight sends nothing", async () => {
	vi.mocked(rpc).mockImplementation(() => new Promise(() => {}));
	const request = ask("que-1");
	writeText(request, 0, "a");
	// The answer rpc never settles, so nothing here is awaited: a repeat that got through would hang.
	void submitAnswers(request);
	void runPrimaryAction(request);
	void submitAnswers(request);
	void declineQuestion(request);
	await Promise.resolve();
	expect(answerCalls()).toHaveLength(1);
});

it("keep-records: a typed answer survives a reconnect that keeps its row, and is dropped when the row leaves", () => {
	const request = ask("que-2");
	writeText(request, 0, "a");
	applyApprovalEnvelope({
		_tag: "snapshot",
		rows: [row("que-2")],
		sequence: ++sequence,
	});
	flushSync();
	expect(answerState(request).questions[0]?.text).toBe("a");
	applyApprovalEnvelope({ _tag: "remove", id: "que-2", sequence: ++sequence });
	flushSync();
	expect(answerState(ask("que-2")).questions[0]?.text).toBe("");
	writeText(request, 0, "b");
	applyApprovalEnvelope({ _tag: "snapshot", rows: [], sequence: ++sequence });
	flushSync();
	expect(answerState(ask("que-2")).questions[0]?.text).toBe("");
});

it("shared-text: an answer typed for one question is not another question's answer", () => {
	const first = ask("que-3");
	const second = ask("que-4");
	writeText(first, 0, "a");
	expect(answerState(first).questions[0]?.text).toBe("a");
	expect(answerState(second).questions[0]?.text).toBe("");
});

const tool = (delivery: "async" | undefined, result: string): ToolMessage => ({
	type: "tool",
	uuid: "part-1",
	id: "item-1",
	name: "AskUserQuestion",
	input: {
		...(delivery && { delivery }),
		questions: [{ question: "Which route?", header: "", options: [] }],
	},
	status: "completed",
	result,
});

it("open-without-row: a completed async question is open only while its row is pending", () => {
	const asked = tool("async", "Which route?\nScenic");
	expect(isOpenHandBack(asked, { delivery: "async" })).toBe(true);
	expect(isOpenHandBack(asked, undefined)).toBe(false);
	expect(isOpenHandBack(asked, null)).toBe(false);
});

it("continuation-for-async: only a blocking question's answer leads a Continuation", () => {
	expect(isAnsweredQuestion(tool(undefined, "Which route?\nScenic"))).toBe(
		true,
	);
	expect(isAnsweredQuestion(tool("async", "Which route?\nScenic"))).toBe(false);
});
