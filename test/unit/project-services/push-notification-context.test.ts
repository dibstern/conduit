// Tests for resolveNotifications with the sessionId parameter for
// cross-session notification payloads. Push payload context is covered in
// push-notification-done.test.ts.

import { describe, expect, it } from "vitest";
import { resolveNotifications } from "../../../src/lib/provider/notification-policy.js";
import type { BrowserMessage } from "../../../src/lib/shared-types.js";

describe("resolveNotifications with sessionId", () => {
	it("includes sessionId in alert when route drops", () => {
		const result = resolveNotifications(
			{
				type: "done",
				sessionId: "s1",
				code: 0,
				alertId: "turn-1:done",
			} as BrowserMessage,
			{ action: "drop", reason: "no viewers" },
			false,
			"sess-456",
		);

		expect(result.broadcastCrossSession).toBe(true);
		expect(result.alert).toBeDefined();
		expect(result.alert?.sessionId).toBe("sess-456");
	});

	it("omits sessionId from alert when not provided", () => {
		const result = resolveNotifications(
			{
				type: "done",
				sessionId: "s1",
				code: 0,
				alertId: "turn-1:done",
			} as BrowserMessage,
			{ action: "drop", reason: "no viewers" },
			false,
		);

		expect(result.broadcastCrossSession).toBe(true);
		expect(result.alert).toBeDefined();
		expect(result.alert).not.toHaveProperty("sessionId");
	});

	it("does not include sessionId when route sends (no cross-session payload)", () => {
		const result = resolveNotifications(
			{
				type: "done",
				sessionId: "s1",
				code: 0,
				alertId: "turn-1:done",
			} as BrowserMessage,
			{ action: "send", sessionId: "s1" },
			false,
			"sess-789",
		);

		expect(result.sendPush).toBe(true);
		expect(result.broadcastCrossSession).toBe(false);
		expect(result.alert).toBeUndefined();
	});
});
