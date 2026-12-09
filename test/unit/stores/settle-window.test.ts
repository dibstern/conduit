// The Settle window, through the session store's interface. Failure modes,
// written before the code:
// 1. A task leaves the live list: it is settling, then not after the window.
// 2. A task leaves, comes back, then leaves again: the first timer must not end
//    the second window early.
// 3. The row switches to checking: nothing enters settling.
// 4. A check ends without a task: that task settles like any other.
// 5. Two rows in quick succession don't restart a window already running.
// 6. Removing the session, or switching away, leaves no timers running.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearSessionState,
	resetSessionFamily,
	rootTasks,
	SETTLE_WINDOW_MS,
} from "../../../src/lib/frontend/stores/session.svelte.js";
import type { BackgroundTask } from "../../../src/lib/shared-types.js";
import {
	applyFamilyFeedChange,
	applySessionRemoved,
	applySessionUpsert,
	seedFamilySessions,
	seedSessions,
} from "./session-fixtures.js";

const sh: BackgroundTask = {
	id: "sh",
	type: "local_bash",
	description: "sleep 40",
	firstSeenAt: 0,
};
const row = (fields: Record<string, unknown> = {}) => ({
	id: "s",
	title: "Session",
	...fields,
});
const settling = (id = "s") => [...rootTasks(id).settling];

beforeEach(() => {
	vi.useFakeTimers();
	clearSessionState();
	seedSessions([row({ backgroundTasks: [sh] })]);
});

afterEach(() => {
	clearSessionState();
	vi.useRealTimers();
});

describe("the Settle window", () => {
	it("holds a task that left the live list, then lets it go (1)", () => {
		applySessionUpsert(row());
		expect(settling()).toEqual(["sh"]);
		vi.advanceTimersByTime(SETTLE_WINDOW_MS - 1);
		expect(settling()).toEqual(["sh"]);
		vi.advanceTimersByTime(1);
		expect(settling()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("gives a task that came back and left again a whole new window (2)", () => {
		applySessionUpsert(row());
		vi.advanceTimersByTime(2_000);
		applySessionUpsert(row({ backgroundTasks: [sh] }));
		expect(settling()).toEqual([]);
		applySessionUpsert(row());
		vi.advanceTimersByTime(SETTLE_WINDOW_MS - 1);
		expect(settling()).toEqual(["sh"]);
		vi.advanceTimersByTime(1);
		expect(settling()).toEqual([]);
	});

	it("adds nothing when the row switches to checking (3)", () => {
		applySessionUpsert(row({ tasksChecking: true, staleTasks: [sh] }));
		expect(settling()).toEqual([]);
		expect(rootTasks("s").stale).toEqual([sh]);
		applySessionUpsert(row({ tasksChecking: true }));
		expect(settling()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("settles a task the check ended without (4)", () => {
		applySessionUpsert(row({ tasksChecking: true, staleTasks: [sh] }));
		applySessionUpsert(row());
		expect(settling()).toEqual(["sh"]);
		vi.advanceTimersByTime(SETTLE_WINDOW_MS);
		expect(settling()).toEqual([]);
	});

	it("does not restart a window on the next row (5)", () => {
		applySessionUpsert(row());
		vi.advanceTimersByTime(2_000);
		applySessionUpsert(row({ title: "Renamed" }));
		expect(settling()).toEqual(["sh"]);
		vi.advanceTimersByTime(SETTLE_WINDOW_MS - 2_000);
		expect(settling()).toEqual([]);
	});

	it("leaves no timer once the session is removed or left (6)", () => {
		applySessionUpsert(row());
		expect(vi.getTimerCount()).toBe(1);
		applySessionRemoved("s");
		expect(vi.getTimerCount()).toBe(0);
		expect(settling()).toEqual([]);

		seedSessions([row({ backgroundTasks: [sh] })]);
		applySessionUpsert(row());
		clearSessionState();
		expect(vi.getTimerCount()).toBe(0);

		// A child or archived session lives only in its family feed.
		seedFamilySessions([
			row({ id: "f", parentID: "s", backgroundTasks: [sh] }),
		]);
		applyFamilyFeedChange({
			_tag: "upsert",
			item: row({ id: "f", parentID: "s" }),
		});
		expect(settling("f")).toEqual(["sh"]);
		resetSessionFamily();
		expect(vi.getTimerCount()).toBe(0);
		expect(settling("f")).toEqual([]);
	});
});
