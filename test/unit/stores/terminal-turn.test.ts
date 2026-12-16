// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { seedSessions } from "./session-fixtures.js";

vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));
vi.mock("../../../src/lib/frontend/stores/ws-notifications.js", () => ({
	triggerNotifications: vi.fn(),
}));

import * as chat from "../../../src/lib/frontend/stores/chat.svelte.js";
import {
	applyTranscriptEnvelope,
	deriveTranscriptMessages,
	type TranscriptEntry,
} from "../../../src/lib/frontend/stores/transcript.svelte.js";
import { triggerNotifications } from "../../../src/lib/frontend/stores/ws-notifications.js";
import {
	openSessionForSetup,
	setSessionWorkingForSetup,
} from "../../../src/lib/frontend/stories/session-setup.js";
import { detailUpserts } from "../../helpers/detail-rows.js";

afterEach(() => {
	vi.clearAllMocks();
	chat.sessionActivity.clear();
	chat.sessionMessages.clear();
	openSessionForSetup(null);
});

function projectedTurn() {
	seedSessions([{ id: "s", title: "test", status: "idle" }]);
	openSessionForSetup("s", "project-a");
	const slot = chat.getOrCreateSessionSlot("s");
	setSessionWorkingForSetup("s", true);
	const empty: TranscriptEntry = {
		project: "test",
		rows: [],
		hwm: null,
		hasMore: false,
		status: { _tag: "live" },
		pending: [],
		pages: new Map(),
		previews: new Map(),
		waiting: new Map(),
		partOrder: new Map(),
	};
	const entry = detailUpserts(
		{
			id: "assistant-x",
			role: "assistant",
			parts: [
				{
					id: "thinking",
					type: "thinking",
					text: "reasoning",
					state: { status: "running" },
				},
				{
					id: "tool",
					type: "tool",
					tool: "Read",
					callID: "call",
					state: { status: "running" },
				},
				{ id: "text", type: "text", text: "answer" },
			],
		},
		1,
	).reduce(applyTranscriptEnvelope, empty);
	slot.messages.messages = deriveTranscriptMessages(entry, []);
	return slot;
}

it.each([
	["idle row", "terminal row", "terminal replay"],
	["idle row", "terminal replay", "terminal row"],
	["terminal row", "idle row", "terminal replay"],
	["terminal row", "terminal replay", "idle row"],
	["terminal replay", "terminal row", "idle row"],
	["terminal replay", "idle row", "terminal row"],
] as const)("one terminal transition: %s, %s, %s", (...order) => {
	const { activity, messages } = projectedTurn();
	const events: Record<(typeof order)[number], () => void> = {
		"idle row": () => setSessionWorkingForSetup("s", false),
		"terminal row": () => chat.applyTerminalTurn(activity),
		"terminal replay": () => chat.applyTerminalTurn(activity),
	};
	const sent = messages.messages;
	events[order[0]]();
	const ended = activity.endedGeneration;
	expect(ended).toBe(activity.turnGeneration);
	// The turn end leaves every part as the server last sent it.
	expect(messages.messages).toBe(sent);
	expect(sent).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ type: "assistant", finalized: false }),
			expect.objectContaining({ type: "thinking", done: false }),
			expect.objectContaining({ type: "tool", status: "running" }),
		]),
	);
	events[order[1]]();
	events[order[2]]();
	expect(activity.endedGeneration).toBe(ended);
	expect(messages.messages).toBe(sent);
});

it("durable terminal replay does not repeat the transition or alert", () => {
	const { activity, messages } = projectedTurn();
	setSessionWorkingForSetup("s", false);
	const sent = messages.messages;
	const ended = activity.endedGeneration;
	setSessionWorkingForSetup("s", false);
	expect(chat.applyTerminalTurn(activity)).toBe(false);
	expect(activity.endedGeneration).toBe(ended);
	expect(messages.messages).toBe(sent);
	expect(triggerNotifications).not.toHaveBeenCalled();
});

it("remembers only eight durable turn IDs", () => {
	const activity = chat.createEmptySessionActivity();
	for (let i = 0; i < 32; i++) {
		activity.turnGeneration++; // a new turn starts
		expect(chat.applyTerminalTurn(activity, { turnId: `turn-${i}` })).toBe(
			true,
		);
	}
	expect(activity.terminalTurnIds.size).toBe(8);
	expect(chat.applyTerminalTurn(activity, { turnId: "turn-31" })).toBe(false);
});
