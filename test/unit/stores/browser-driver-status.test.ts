// @vitest-environment jsdom
// The Driver toggle and the pinned Browser row both say who drives a tab, and
// the agent only "is driving" while its Run is in progress.

import { describe, expect, it } from "vitest";
import { driverStatusLabel } from "../../../src/lib/frontend/stores/browser-tabs.svelte.js";

describe("driverStatusLabel", () => {
	it("says the agent is driving during a Run", () => {
		expect(driverStatusLabel(true, "Claude", true)).toBe("Claude is driving");
	});

	it("says the agent has control between Runs", () => {
		expect(driverStatusLabel(true, "Claude", false)).toBe("Claude has control");
	});

	it("says you are driving whether or not a Run is in progress", () => {
		expect(driverStatusLabel(false, "Claude", true)).toBe("You're driving");
	});
});
