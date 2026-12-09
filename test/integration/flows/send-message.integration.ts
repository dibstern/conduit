// Verifies Bug A: the daemon sends the correct body format to OpenCode's
// prompt_async endpoint. If this test passes, messages actually work.

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createDaemonProject,
	type DaemonProject,
} from "../../helpers/in-process-daemon.js";

describe("Integration: Send Message", () => {
	let harness: DaemonProject;

	beforeEach(async () => {
		harness = await createDaemonProject();
		harness.mock.resetQueues();
	}, 30_000);

	afterEach(async () => {
		if (harness) await harness.stop();
	});

	it("reports handed off when sending to an idle session", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();
		const sessionId = client.getActiveSessionId();
		if (!sessionId) throw new Error("Expected an active session");

		const result = await client.rpcCall((rpc) =>
			rpc["input.submit"]({
				sessionId,
				text: "Reply with just 'ok'",
				inputId: randomUUID(),
				delivery: "queue",
			}),
		);
		try {
			expect(result).toEqual({ ok: true, sessionId, handedOff: true });
		} finally {
			await client.waitForTurnEnd();
			await client.close();
		}
	}, 15_000);

	for (const delivery of ["queue", "steer"] as const) {
		it(`reports ${delivery === "queue" ? "not handed off" : "a refusal without handedOff"} behind an open question`, async () => {
			const client = await harness.connectWsClient();
			await client.waitForInitialState();
			const sessionId = client.getActiveSessionId();
			if (!sessionId) throw new Error("Expected an active session");
			const providerQuestionId = randomUUID();
			// This synthetic question belongs to a native turn that has taken input.
			harness.mock.emitTestEvent("message.updated", {
				info: {
					id: `question-user-${providerQuestionId}`,
					sessionID: sessionId,
					role: "user",
					time: { created: Date.now() },
				},
			});
			harness.mock.emitTestEvent("question.asked", {
				id: providerQuestionId,
				sessionID: sessionId,
				questions: [{ question: "Continue?", header: "Continue", options: [] }],
			});
			const question = await client.waitFor("question_pending", {
				predicate: (message) => message["sessionId"] === sessionId,
			});
			const questionId = question["toolId"];
			expect(questionId).toBeTypeOf("string");
			expect(questionId).not.toBe(providerQuestionId);

			const inputId = randomUUID();
			const result = await client.rpcCall((rpc) =>
				rpc["input.submit"]({ sessionId, text: "Continue", inputId, delivery }),
			);
			try {
				expect(result).toEqual(
					delivery === "queue"
						? { ok: true, sessionId, handedOff: false }
						: { ok: false, reason: "no_steering" },
				);
				if (delivery === "steer")
					expect(result).not.toHaveProperty("handedOff");
			} finally {
				if (delivery === "queue")
					await client.rpcCall((rpc) =>
						rpc["input.cancel"]({ sessionId, inputId }),
					);
				harness.mock.emitTestEvent("question.rejected", {
					requestID: providerQuestionId,
					sessionID: sessionId,
				});
				await client.waitFor("approval_removed", {
					predicate: (message) => message["id"] === questionId,
				});
				await client.close();
			}
		}, 15_000);
	}

	it("sends a message and receives processing status", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();
		await client.subscribeShell();
		client.clearReceived();

		// Send a simple message
		await client.sendMessage("Reply with just the word 'pong'. Nothing else.");

		// The session's shell row shows the turn started
		await client.waitForTurnStart();
		await client.waitForTurnEnd();

		await client.close();
	}, 15_000);

	it("receives assistant text through the detail subscription", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();
		client.clearReceived();

		// Send a minimal prompt that should produce a short response
		await client.sendMessage("Reply with just the word 'pong'. Nothing else.");

		const message = await client.waitForAssistantText();
		const text = message.parts?.find((part) => part.type === "text")?.text;
		expect(text).toBeTruthy();
		expect(typeof text).toBe("string");

		const done = await client.waitForTurnEnd();
		expect(done.status).toBe("idle");
		expect(done.attention).not.toBe("error");
		await client.close();
	}, 15_000);

	it("does not send flat text field to OpenCode (Bug A)", async () => {
		// This test verifies the fix for the original 400 error.
		// We send a message and verify no error comes back.
		const client = await harness.connectWsClient();
		await client.waitForInitialState();
		client.clearReceived();

		await client.sendMessage("Reply with just 'ok'");

		// A rejected prompt (the original 400) would end the turn failed.
		const done = await client.waitForTurnEnd();
		expect(done.status).toBe("idle");
		expect(done.attention).not.toBe("error");

		await client.close();
	}, 15_000);
});
