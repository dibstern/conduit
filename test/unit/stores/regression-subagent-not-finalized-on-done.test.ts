// @vitest-environment jsdom
// A tool can outlive its turn. `done` used to force-complete every running tool,
// flipping a still-running Task to "Done"; the server's end time alone ends it.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seedSessions } from "./session-fixtures.js";

vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));

import {
	applyTerminalTurn,
	getOrCreateSessionSlot,
	sessionActivity,
	sessionMessages,
} from "../../../src/lib/frontend/stores/chat.svelte.js";
import {
	applyTranscriptEnvelope,
	deriveTranscriptMessages,
	type TranscriptEntry,
} from "../../../src/lib/frontend/stores/transcript.svelte.js";
import { openSessionForSetup } from "../../../src/lib/frontend/stories/session-setup.js";
import { detailUpserts } from "../../helpers/detail-rows.js";

const sessionId = "sub-parent";
beforeEach(() => {
	seedSessions([{ id: sessionId, title: "Parent", status: "idle" }]);
	openSessionForSetup(sessionId, "project-a");
});
afterEach(() => {
	sessionActivity.clear();
	sessionMessages.clear();
	openSessionForSetup(null);
});

function projectTool(name: "Task" | "Read") {
	const slot = getOrCreateSessionSlot(sessionId);
	const entry: TranscriptEntry = {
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
	const projected = detailUpserts(
		{
			id: "assistant",
			role: "assistant",
			parts: [
				{
					id: "tool",
					type: "tool",
					tool: name,
					callID: "call",
					state: {
						status: "running",
						input: {
							_tag: "whole",
							value:
								name === "Task"
									? { subagent_type: "explore" }
									: { path: "foo.ts" },
						},
					},
				},
			],
		},
		1,
	).reduce(applyTranscriptEnvelope, entry);
	slot.messages.messages = deriveTranscriptMessages(projected, []);
	return slot;
}

it.each([
	"Task",
	"Read",
] as const)("keeps a running %s after its parent turn ends", (name) => {
	const slot = projectTool(name);
	applyTerminalTurn(slot.activity, slot.messages);
	expect(
		slot.messages.messages.find((item) => item.type === "tool"),
	).toMatchObject({ name, status: "running" });
});
