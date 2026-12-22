import { cleanup, fireEvent, render, within } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MessageList from "../../../src/lib/frontend/components/chat/MessageList.svelte";
import { getOrCreateSessionSlot } from "../../../src/lib/frontend/stores/chat.svelte.js";
import { permissionsState } from "../../../src/lib/frontend/stores/permissions.svelte.js";
import { sessionViewState } from "../../../src/lib/frontend/stores/session-view.svelte.js";
import {
	openSessionForSetup,
	setSessionWorkingForSetup,
} from "../../../src/lib/frontend/stories/session-setup.js";
import { seedSessionsWithFamily } from "../stores/session-fixtures.js";

vi.mock(
	"../../../src/lib/frontend/components/chat/HistoryLoader.svelte",
	() => import("../../helpers/Empty.svelte"),
);

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});

afterEach(() => vi.unstubAllGlobals());

describe("MessageList reader follow", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		openSessionForSetup("session-view-first", "project-a");
		getOrCreateSessionSlot("session-view-first").messages.loadLifecycle =
			"ready";
	});

	afterEach(() => {
		cleanup();
		sessionViewState.compact = false;
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	function mountTranscript() {
		const view = render(MessageList);
		flushSync();
		vi.runOnlyPendingTimers();
		const transcript =
			view.container.querySelector<HTMLDivElement>("#messages");
		if (!transcript) throw new Error("Missing transcript");
		Object.defineProperties(transcript, {
			scrollHeight: { value: 2000, configurable: true },
			clientHeight: { value: 500, configurable: true },
		});
		return { ...view, transcript };
	}

	function scrollTo(transcript: HTMLDivElement, top: number) {
		transcript.scrollTop = top;
		transcript.dispatchEvent(new Event("scroll"));
		flushSync();
	}

	it("keeps the phone bar open when shrinking content clamps a detached reader to the bottom", () => {
		sessionViewState.compact = true;
		const { transcript } = mountTranscript();
		scrollTo(transcript, 1440);
		expect(sessionViewState.barOpen).toBe(true);
		Object.defineProperty(transcript, "scrollHeight", { value: 1800 });
		scrollTo(transcript, 1300);
		expect(sessionViewState.barOpen).toBe(true);
	});

	it("closes the phone bar for reader arrival and jump-to-latest, without false detach", async () => {
		sessionViewState.compact = true;
		const { transcript, getByRole, queryByRole } = mountTranscript();
		expect(sessionViewState.barOpen).toBe(true);
		expect(queryByRole("button", { name: /Latest/ })).toBeNull();

		scrollTo(transcript, 200);
		expect(getByRole("button", { name: /Latest/ })).toBeTruthy();
		expect(sessionViewState.barOpen).toBe(true);

		scrollTo(transcript, 1500);
		expect(queryByRole("button", { name: /Latest/ })).toBeNull();
		expect(sessionViewState.barOpen).toBe(false);
		vi.runOnlyPendingTimers();

		scrollTo(transcript, 200);
		sessionViewState.barOpen = true;
		getByRole("button", { name: /Latest/ }).click();
		flushSync();
		await tick();
		flushSync();
		expect(queryByRole("button", { name: /Latest/ })).toBeNull();
		expect(sessionViewState.barOpen).toBe(false);

		// Content growth can leave the programmatic scroll away from the bottom.
		// Its pending event must still be ignored by the controller.
		Object.defineProperty(transcript, "scrollHeight", { value: 3000 });
		sessionViewState.barOpen = true;
		transcript.dispatchEvent(new Event("scroll"));
		flushSync();
		expect(queryByRole("button", { name: /Latest/ })).toBeNull();
		expect(sessionViewState.barOpen).toBe(true);
		// Moving from that written position is user intent, even in this frame.
		scrollTo(transcript, 200);
		expect(getByRole("button", { name: /Latest/ })).toBeTruthy();
		expect(sessionViewState.barOpen).toBe(true);
	});

	it("hides the jump control while loading without closing the phone bar", () => {
		sessionViewState.compact = true;
		const { transcript, getByRole, queryByRole } = mountTranscript();
		scrollTo(transcript, 200);
		expect(getByRole("button", { name: /Latest/ })).toBeTruthy();

		for (const lifecycle of ["empty", "loading"] as const) {
			getOrCreateSessionSlot("session-view-first").messages.loadLifecycle =
				lifecycle;
			flushSync();
			expect(queryByRole("button", { name: /Latest/ })).toBeNull();
			expect(sessionViewState.barOpen).toBe(true);
		}
	});

	it.each([
		"loading",
		"ready",
	] as const)("resets a detached transcript when switching to a %s session", (lifecycle) => {
		sessionViewState.compact = true;
		const { transcript, getByRole, queryByRole } = mountTranscript();
		scrollTo(transcript, 200);
		expect(getByRole("button", { name: /Latest/ })).toBeTruthy();

		getOrCreateSessionSlot("session-view-next").messages.loadLifecycle =
			lifecycle;
		openSessionForSetup("session-view-next", "project-a");
		flushSync();
		expect(queryByRole("button", { name: /Latest/ })).toBeNull();
		expect(sessionViewState.barOpen).toBe(true);
	});

	it("keeps the phone bar open when a turn collapses to fit", async () => {
		sessionViewState.compact = true;
		getOrCreateSessionSlot("session-view-first").messages.messages = [
			{ type: "user", uuid: "collapse-prompt", text: "Check the files" },
			{
				type: "tool",
				uuid: "collapse-tool",
				id: "collapse-tool",
				name: "Read",
				input: { tool: "Read", filePath: "/a.ts" },
				status: "completed",
			},
			{ type: "result", uuid: "collapse-result", cost: 0.01 },
		];
		const { transcript, getByTestId, getByRole, queryByRole } =
			mountTranscript();
		const toggle = getByTestId("surfacing-minimise-toggle");
		if (toggle.getAttribute("aria-expanded") === "false")
			await fireEvent.click(toggle);
		scrollTo(transcript, 200);
		expect(getByRole("button", { name: /Latest/ })).toBeTruthy();
		Object.defineProperty(transcript, "scrollHeight", { value: 500 });
		transcript.scrollTop = 0;
		await fireEvent.click(toggle);
		await tick();
		flushSync();
		expect(queryByRole("button", { name: /Latest/ })).toBeNull();
		expect(sessionViewState.barOpen).toBe(true);
	});

	it.each([
		"assistant",
		"tool",
	])("renders resumed %s activity as working after a result", async (kind) => {
		const slot = getOrCreateSessionSlot("session-view-first");
		setSessionWorkingForSetup("session-view-first", true);
		slot.messages.messages = [
			{ type: "user", uuid: "prompt", text: "Check the files" },
			{
				type: "tool",
				uuid: "first-tool",
				id: "first-tool",
				name: "Read",
				input: { tool: "Read", filePath: "/a.ts" },
				status: "completed",
			},
			{ type: "result", uuid: "first-result", cost: 0.01 },
		];
		const { container } = mountTranscript();
		expect(container.querySelectorAll(".turn-activity")).toHaveLength(1);
		expect(container.textContent).toContain("Worked");
		expect(container.textContent).not.toContain("Working");
		const toggle = within(container).getByTestId("surfacing-minimise-toggle");
		if (toggle.getAttribute("aria-expanded") === "false")
			await fireEvent.click(toggle);

		slot.messages.messages = [
			...slot.messages.messages,
			kind === "assistant"
				? {
						type: "assistant",
						uuid: "continued",
						rawText: "One more check",
						html: "<p>One more check</p>",
						finalized: false,
					}
				: {
						type: "tool",
						uuid: "next-tool",
						id: "next-tool",
						name: "Read",
						input: { tool: "Read", filePath: "/b.ts" },
						status: "running",
					},
		];
		flushSync();
		expect(container.querySelectorAll(".turn-activity")).toHaveLength(1);
		expect(
			container.querySelectorAll(
				'.turn-activity [data-testid="turn-live-head"]',
			),
		).toHaveLength(1);
		expect(container.textContent).toContain("Working");
		expect(container.textContent).toContain(
			kind === "assistant" ? "One more check" : "Running",
		);

		slot.messages.messages = [
			...slot.messages.messages,
			{ type: "result", uuid: "last-result", cost: 0.02 },
		];
		flushSync();
		expect(
			container.querySelector('.turn-activity [data-testid="turn-live-head"]'),
		).toBeNull();
		expect(container.textContent).not.toContain("Working");
		if (kind === "assistant")
			expect(container.querySelector(".result-bar")).toBeNull();
		slot.messages.messages = [];
		setSessionWorkingForSetup("session-view-first", false);
	});
});

describe("MessageList pending questions", () => {
	// The Question dock answers every one, blocking or async, so no card shows.
	const pendingQuestion = (sessionId: string, text: string) => ({
		toolId: `que_${sessionId}`,
		sessionId,
		delivery: "async" as const,
		questions: [text, "And then?"].map((question) => ({
			question,
			header: "Choice",
			options: [],
			multiSelect: false,
		})),
	});

	beforeEach(() => {
		seedSessionsWithFamily([
			{ id: "root-a", title: "A", status: "idle" },
			{ id: "child-a", title: "A child", status: "idle", parentID: "root-a" },
		]);
		getOrCreateSessionSlot("root-a").messages.loadLifecycle = "ready";
		getOrCreateSessionSlot("root-b").messages.loadLifecycle = "ready";
		permissionsState.pendingQuestions = [
			pendingQuestion("root-a", "Question from A?"),
			pendingQuestion("child-a", "Question from A's child?"),
		];
	});

	afterEach(() => {
		cleanup();
		permissionsState.pendingQuestions = [];
		seedSessionsWithFamily([]);
	});

	it("leaves the viewed family's questions to the dock, with no card", () => {
		openSessionForSetup("root-a", "project-a");
		const { container } = render(MessageList);
		flushSync();
		expect(container.textContent).not.toContain("Question from A?");
		expect(container.textContent).not.toContain("Question from A's child?");
	});

	it("hides another family's questions after switching to an unrelated root", () => {
		// Optimistic switch: the old family is still loaded when B renders.
		openSessionForSetup("root-b", "project-a");
		const { container } = render(MessageList);
		flushSync();
		expect(container.textContent).not.toContain("Question from A");

		seedSessionsWithFamily([{ id: "root-b", title: "B", status: "idle" }]);
		flushSync();
		expect(container.textContent).not.toContain("Question from A");
	});
});
