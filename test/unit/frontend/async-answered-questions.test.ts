// A Codex async question is answered by a follow-up user message whose inputId
// is "async-question:<request id>:<call id>". Failure modes, written before the code:
//  1. The follow-up isn't paired with the question its inputId names.
//  2. A call id holding ":" is cut at the colon and misses its question.
//  3. A follow-up naming no question in the transcript pairs with another one.
//  4. An inputId from before the call id was named ("async-question:<request id>")
//     pairs with a question whose id happens to equal the request id.
//  5. A blocking question with the named id is taken for the async one.
//  6. A message typed as "question\nanswer" without the inputId is paired by its text.

import { describe, expect, it } from "vitest";
import type {
	ChatMessage,
	ToolMessage,
	UserMessage,
} from "../../../src/lib/frontend/types.js";
import {
	asyncAnsweredQuestions,
	segmentTurns,
} from "../../../src/lib/frontend/utils/turns.js";

const question = (id: string, delivery?: "async"): ToolMessage => ({
	type: "tool",
	uuid: `part-${id}`,
	id,
	name: "AskUserQuestion",
	input: {
		...(delivery && { delivery }),
		questions: [{ question: "Which route?", header: "", options: [] }],
	},
	status: "completed",
	result: "Which route?\nScenic",
});
const user = (uuid: string, inputId?: string): UserMessage => ({
	type: "user",
	uuid,
	text: "Which route?\nScenic",
	...(inputId && { inputId }),
});
const paired = (messages: ChatMessage[]) =>
	Object.fromEntries(
		[...asyncAnsweredQuestions(segmentTurns(messages, false))].map(
			([turnId, tool]) => [turnId, tool.id],
		),
	);

describe("asyncAnsweredQuestions", () => {
	it("pairs each follow-up's Turn with the async question its inputId names", () => {
		expect(
			paired([
				user("ask"),
				question("item-1", "async"),
				question("item:2", "async"),
				user("a1", "async-question:req-1:item-1"),
				user("a2", "async-question:req-2:item:2"),
			]),
		).toEqual({
			"async-question:req-1:item-1": "item-1",
			"async-question:req-2:item:2": "item:2",
		});
	});

	it.each<[string, ChatMessage[]]>([
		[
			"a follow-up naming no question",
			[
				user("ask"),
				question("item-1", "async"),
				user("a", "async-question:req-1:item-9"),
			],
		],
		[
			"a follow-up from before the call was named",
			[
				user("ask"),
				question("req-1", "async"),
				user("a", "async-question:req-1"),
			],
		],
		[
			"a blocking question with the named id",
			[
				user("ask"),
				question("item-1"),
				user("a", "async-question:req-1:item-1"),
			],
		],
		[
			"a typed message reading like an answer",
			[user("ask"), question("item-1", "async"), user("a", "input-1")],
		],
	])("leaves %s unpaired", (_name, messages) => {
		expect(paired(messages)).toEqual({});
	});
});
