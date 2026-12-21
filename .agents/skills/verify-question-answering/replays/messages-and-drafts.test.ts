// Replays of QuestionAnswering.tla against the real follow-up, input-draft service and
// composer-draft reducer. check.sh copies this file to test/unit/domain/project-services/
// and deletes it after the run. A test titled with a Break guards a rule: it passes at the
// sync commit and fails with that break applied. A test titled F1 reproduces the finding:
// it passes while the bug is there.
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { InputDraftsTag } from "../../../../src/lib/domain/project-services/Services/input-drafts.js";
import {
	initialState,
	step,
} from "../../../../src/lib/frontend/stores/composer-draft/state.js";
import type { ChatMessage } from "../../../../src/lib/frontend/types.js";
import {
	asyncAnsweredQuestions,
	segmentTurns,
} from "../../../../src/lib/frontend/utils/turns.js";
import { asyncAnswerFollowUp } from "../../../../src/lib/handlers/permissions.js";
import { makeTestHandlerLayer } from "../../../helpers/mock-factories.js";

describe("verify-question-answering", () => {
	it("follow-up-without-call: the daemon's async follow-up is its question's one Answer message", () => {
		const questions = [
			{ question: "Which route?", header: "", options: [], multiSelect: false },
		];
		const followUp = asyncAnswerFollowUp(
			{
				requestId: "item-1",
				toolCallId: "item-1",
				sessionId: "s1",
				questions,
				delivery: "async",
				timestamp: 1,
			},
			{ "0": "Scenic" },
		);
		const messages: ChatMessage[] = [
			{ type: "user", uuid: "ask", text: "Plan a trip" },
			{
				type: "tool",
				uuid: "part-1",
				id: "item-1",
				name: "AskUserQuestion",
				input: { delivery: "async", questions },
				status: "completed",
				result: "Which route?\nScenic",
			},
			{
				type: "user",
				uuid: "answer",
				text: followUp.text,
				inputId: followUp.commandId,
			},
		];
		const paired = asyncAnsweredQuestions(segmentTurns(messages, false));
		expect([...paired.values()].map((tool) => tool.id)).toEqual(["item-1"]);
	});

	it.effect(
		"F1 server: a message equal to the parked draft clears it, though it came from the Answer box",
		() =>
			Effect.gen(function* () {
				const drafts = yield* InputDraftsTag;
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO sessions (id, project_id, provider, title, created_at, updated_at)
				VALUES ('s1', 'test-project', 'claude', 'Session', 1, 1)`;
				yield* drafts.write({ session: "s1" }, "yes");
				// handlers/prompt.ts: the Answer box sends no draftText, so the draft text is the message.
				const publish = yield* drafts.send(
					{ session: "s1" },
					"s1",
					"yes",
					[],
					[],
				);
				yield* publish;
				expect(
					yield* sql`SELECT text FROM input_drafts WHERE draft_key = 's1'`,
				).toEqual([{ text: "" }]);
			}).pipe(Effect.provide(makeTestHandlerLayer(), { local: true })),
	);

	it("F1 client: the cleared draft pushed back empties the parked composer", () => {
		const key = { session: "s1" };
		let [state] = step(
			{ ...initialState(), key, text: "yes", acked: "yes", snapshot: "ready" },
			{ _tag: "SendStarted", clear: false },
		);
		[state] = step(state, {
			_tag: "SendSucceeded",
			key,
			text: "yes",
			sentTo: "s1",
			steer: false,
			clear: false,
		});
		expect(state.text).toBe("yes");
		[state] = step(state, { _tag: "ServerTextReceived", key, text: "" });
		expect(state.text).toBe("");
	});
});
