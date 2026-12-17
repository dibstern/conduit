// test/unit/provider/claude/types.test.ts

import type { SDKControlInterruptResponse } from "@anthropic-ai/claude-agent-sdk";
import type { Effect } from "effect";
import { describe, expectTypeOf, it } from "vitest";
import type { EffectPromptQueueClosed } from "../../../../src/lib/provider/claude/effect-prompt-queue.js";
import type {
	ApprovalResolver,
	ClaudeResumeCursor,
	ClaudeSessionContext,
	PromptQueueController,
	Query,
	QuestionResolver,
	SDKMessage,
} from "../../../../src/lib/provider/claude/types.js";

describe("Claude provider instance types", () => {
	it("Query extends AsyncGenerator<SDKMessage, void>", () => {
		expectTypeOf<Query>().toMatchTypeOf<AsyncGenerator<SDKMessage, void>>();
		expectTypeOf<Query["interrupt"]>().toEqualTypeOf<
			() => Promise<SDKControlInterruptResponse | undefined>
		>();
		expectTypeOf<Query["setModel"]>().toEqualTypeOf<
			(model?: string) => Promise<void>
		>();
	});

	it("ClaudeResumeCursor describes the live SDK query cursor", () => {
		const cursor: ClaudeResumeCursor = {
			resumeSessionId: "abc-123",
			lastAssistantUuid: "def-456",
			turnCount: 3,
		};
		expectTypeOf(cursor).toMatchTypeOf<ClaudeResumeCursor>();
	});

	// The ask's facts belong to permission.asked/question.asked and their
	// pending_approvals row; Claude keeps only what answers the SDK callback.
	it("an approval resolver holds no fact of the ask", () => {
		expectTypeOf<keyof ApprovalResolver>().toEqualTypeOf<
			"registeredAt" | "resolve"
		>();
	});

	it("a question resolver holds no fact of the ask", () => {
		expectTypeOf<keyof QuestionResolver>().toEqualTypeOf<
			"registeredAt" | "resolve" | "reject"
		>();
	});

	it("ClaudeSessionContext owns per-session query state", () => {
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("promptQueue");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("query");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("approvalResolvers");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("questionResolvers");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("inFlightTools");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("currentTurnId");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("currentModel");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("currentApiModelId");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("expectedApiModelId");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("resumeSessionId");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("lastAssistantUuid");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("turnCount");
		expectTypeOf<ClaudeSessionContext>().toHaveProperty("stopped");
	});

	it("PromptQueueController has enqueue and close", () => {
		expectTypeOf<PromptQueueController>().toHaveProperty("enqueue");
		expectTypeOf<PromptQueueController>().toHaveProperty("close");
		expectTypeOf<PromptQueueController["enqueue"]>().returns.toEqualTypeOf<
			Effect.Effect<void, EffectPromptQueueClosed>
		>();
		expectTypeOf<PromptQueueController["close"]>().returns.toEqualTypeOf<
			Effect.Effect<void>
		>();
	});
});
