// Regression tests proving that push notifications are sent for "done" and
// "error" events regardless of which code path produces them.
//
// Root cause: `done` messages from the status poller's `became_idle` handler
// reached session viewers but never the push manager, because the SSE
// translator returns ok:false for session.status:idle and the inline push code
// in sse-wiring.ts was never reached for them.
//
// Fix: sendPushForEventEffect() is shared by sse-wiring.ts and the
// status-poller path (monitoring-wiring.ts), so its done/error events push too.
// The ledger here grants every claim; push-fire-once.test.ts owns the claims.

import { Effect } from "effect";
import { describe, expect, it, type Mock, vi } from "vitest";
import { AlertLedgerTag } from "../../../src/lib/domain/project-services/Services/alert-ledger.js";
import { createSilentLogger, type Logger } from "../../../src/lib/logger.js";
import {
	type PushEventContext,
	sendPushForEventEffect,
} from "../../../src/lib/provider/opencode/sse-wiring.js";
import type { PushDeliveryReport } from "../../../src/lib/server/push.js";
import type { BrowserMessage } from "../../../src/lib/shared-types.js";

const reachedOneDevice: PushDeliveryReport = {
	delivered: ["client-1"],
	expired: [],
	failed: [],
};

const delivering = () => vi.fn(async (_payload: unknown) => reachedOneDevice);

const push = (
	msg: BrowserMessage,
	context: PushEventContext = { sessionId: "s1" },
	sendToAll: Mock<
		(payload: unknown) => Promise<PushDeliveryReport>
	> = delivering(),
	log: Logger = createSilentLogger(),
) =>
	Effect.runPromise(
		sendPushForEventEffect({ sendToAll }, msg, log, context).pipe(
			Effect.provideService(AlertLedgerTag, {
				deliver: (_alert, send) => send.pipe(Effect.as(true)),
			}),
		),
	).then(() => sendToAll);

describe("sendPushForEventEffect", () => {
	it("sends push notification for done events", async () => {
		const sendToAll = await push({
			type: "done",
			sessionId: "s1",
			code: 0,
			alertId: "turn-1:done",
		});

		expect(sendToAll).toHaveBeenCalledWith({
			type: "done",
			alertId: "turn-1:done",
			title: "Response complete",
			body: "Agent finished its response.",
			tag: "opencode-done",
			sessionId: "s1",
		});
	});

	it("sends push notification for error events with message", async () => {
		const sendToAll = await push({
			type: "done",
			sessionId: "s1",
			code: 1,
			error: "Something broke",
			alertId: "turn-1:done",
		});

		expect(sendToAll).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "error",
				title: "Error",
				body: "Something broke",
				tag: "opencode-error",
			}),
		);
	});

	it("sends push notification for error events with fallback body", async () => {
		const sendToAll = await push({
			type: "done",
			sessionId: "s1",
			code: 1,
			error: "",
			alertId: "turn-1:done",
		});

		expect(sendToAll).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "error",
				body: "An error occurred",
			}),
		);
	});

	it("does not send push for non-notification event types", async () => {
		const sendToAll = delivering();
		await push(
			{ type: "delta", sessionId: "s1", text: "hello" },
			undefined,
			sendToAll,
		);
		await push(
			{ type: "tool_start", sessionId: "s1", id: "t1", name: "Bash" },
			undefined,
			sendToAll,
		);

		expect(sendToAll).not.toHaveBeenCalled();
	});

	it("includes the project slug from context in the payload", async () => {
		const sendToAll = await push(
			{ type: "done", sessionId: "s1", code: 0, alertId: "turn-1:done" },
			{ slug: "my-project", sessionId: "sess-123" },
		);

		expect(sendToAll).toHaveBeenCalledWith(
			expect.objectContaining({ slug: "my-project", sessionId: "sess-123" }),
		);
	});

	it("omits slug when not provided in context", async () => {
		const sendToAll = await push(
			{ type: "done", sessionId: "s1", code: 0, alertId: "turn-1:done" },
			{ sessionId: "sess-123" },
		);

		expect(sendToAll.mock.calls[0]?.[0]).not.toHaveProperty("slug");
	});

	it("logs push send failure without failing", async () => {
		const warn = vi.fn();
		await push(
			{ type: "done", sessionId: "s1", code: 0, alertId: "turn-1:done" },
			undefined,
			vi.fn(async (_payload: unknown): Promise<PushDeliveryReport> => {
				throw new Error("network error");
			}),
			{ ...createSilentLogger(), warn },
		);

		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("Push send failed (done)"),
		);
	});
});
