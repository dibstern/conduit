// A Codex async answer goes back as a follow-up message the browser pairs with
// its question by the call id in the commandId, and parses as question/answer
// blocks. Ways it can fail:
// - the commandId drops the call id, so the browser can't find the question;
// - a question without a call id names "undefined" or ends in a bare colon;
// - the text puts an answer above its question, or joins blocks without a
//   blank line, so the browser's parser can't split it;
// - an unanswered question prints "undefined".
import { describe, expect, it } from "vitest";
import type { PendingQuestion } from "../../../src/lib/domain/project-services/Services/pending-questions.js";
import { asyncAnswerFollowUp } from "../../../src/lib/handlers/permissions.js";

const question = (fields: Partial<PendingQuestion> = {}): PendingQuestion => ({
	requestId: "req-1",
	delivery: "async",
	sessionId: "ses-1",
	timestamp: 0,
	questions: [
		{ question: "Which route?", header: "", options: [], multiSelect: false },
		{ question: "Anything else?", header: "", options: [], multiSelect: false },
	],
	...fields,
});

describe("asyncAnswerFollowUp", () => {
	it("names the request and the question's call", () => {
		expect(
			asyncAnswerFollowUp(question({ toolCallId: "call_7" }), {}).commandId,
		).toBe("async-question:req-1:call_7");
	});

	it("names only the request when the question has no call", () => {
		expect(asyncAnswerFollowUp(question(), {}).commandId).toBe(
			"async-question:req-1",
		);
	});

	it("puts each question above its answer, one blank line between", () => {
		expect(
			asyncAnswerFollowUp(question(), { "0": "Scenic", "1": "Ship it." }).text,
		).toBe("Which route?\nScenic\n\nAnything else?\nShip it.");
	});

	it("leaves an unanswered question's answer empty", () => {
		expect(asyncAnswerFollowUp(question(), { "0": "Scenic" }).text).toBe(
			"Which route?\nScenic\n\nAnything else?\n",
		);
	});
});
