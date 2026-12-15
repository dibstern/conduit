import { describe, expect, it } from "vitest";
import {
	processEvent,
	resolveRoute,
	shouldCache,
} from "../../../src/lib/provider/event-pipeline.js";
import type { BrowserMessage } from "../../../src/lib/shared-types.js";

describe("resolveRoute", () => {
	it("returns send when viewers exist", () => {
		const result = resolveRoute("delta", "ses_abc", true);
		expect(result).toEqual({ action: "send", sessionId: "ses_abc" });
	});

	it("returns drop with reason when no viewers", () => {
		const result = resolveRoute("tool_result", "ses_abc", false);
		expect(result).toEqual({
			action: "drop",
			reason: "no viewers for session ses_abc",
		});
	});

	it("returns drop when no sessionId", () => {
		const result = resolveRoute("delta", undefined, false);
		expect(result).toEqual({ action: "drop", reason: "no session ID" });
	});

	it("returns drop when sessionId is undefined even when viewed", () => {
		const result = resolveRoute("delta", undefined, true);
		expect(result).toEqual({ action: "drop", reason: "no session ID" });
	});
});

describe("shouldCache", () => {
	it("returns true for chat event types", () => {
		const cacheableTypes = [
			"user_message",
			"delta",
			"thinking_start",
			"thinking_delta",
			"tool_start",
			"tool_result",
			"result",
			"done",
		] as const;
		for (const type of cacheableTypes) {
			expect(shouldCache(type)).toBe(true);
		}
	});

	it("returns false for non-chat event types", () => {
		const nonCacheable = ["message_removed"] as const;
		for (const type of nonCacheable) {
			expect(shouldCache(type)).toBe(false);
		}
	});
});

// processEvent (composed pipeline)

describe("processEvent (composed pipeline)", () => {
	it("composes all decisions for a normal message with viewers", () => {
		const msg: BrowserMessage = { type: "delta", sessionId: "s1", text: "hi" };
		const result = processEvent(msg, "ses_abc", true);
		expect(result.msg).toBe(msg);
		expect(result.route).toEqual({ action: "send", sessionId: "ses_abc" });
		expect(result.cache).toBe(true);
		expect(result.source).toBe("sse");
	});

	it("caches and routes done events", () => {
		const msg: BrowserMessage = { type: "done", sessionId: "s1", code: 0 };
		const result = processEvent(msg, "ses_abc", true);
		expect(result.cache).toBe(true);
		expect(result.route).toEqual({ action: "send", sessionId: "ses_abc" });
		expect(result.source).toBe("sse");
	});

	it("drops events with no sessionId", () => {
		const msg: BrowserMessage = { type: "delta", sessionId: "s1", text: "hi" };
		const result = processEvent(msg, undefined, false);
		expect(result.route).toEqual({ action: "drop", reason: "no session ID" });
		expect(result.cache).toBe(false);
		expect(result.source).toBe("sse");
	});

	it("caches but drops routing when no viewers", () => {
		const msg: BrowserMessage = { type: "delta", sessionId: "s1", text: "hi" };
		const result = processEvent(msg, "ses_abc", false);
		expect(result.cache).toBe(true);
		expect(result.route).toEqual({
			action: "drop",
			reason: "no viewers for session ses_abc",
		});
		expect(result.source).toBe("sse");
	});

	it("does not cache non-cacheable types", () => {
		const msg: BrowserMessage = {
			type: "message_removed",
			sessionId: "ses_abc",
			messageId: "m1",
		};
		const result = processEvent(msg, "ses_abc", true);
		expect(result.cache).toBe(false);
		expect(result.route).toEqual({ action: "send", sessionId: "ses_abc" });
		expect(result.source).toBe("sse");
	});

	it("includes explicit source when provided", () => {
		const msg: BrowserMessage = { type: "done", sessionId: "s1", code: 0 };
		const result = processEvent(msg, "ses_abc", true, "status-poller");
		expect(result.source).toBe("status-poller");
	});
});
