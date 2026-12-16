// @vitest-environment jsdom
import { seedSessions } from "../stores/session-fixtures.js";
// Full tool content and input drafts arrive through RPC replies.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Hoisted mocks (run before imports)

const { showBannerMock, removeBannerMock, showToastMock } = vi.hoisted(() => ({
	showBannerMock: vi.fn(),
	removeBannerMock: vi.fn(),
	showToastMock: vi.fn(),
}));

// Mock DOMPurify (required by chat.svelte.ts → markdown.ts)
vi.mock("dompurify", () => ({
	default: { sanitize: (html: string) => html },
}));

// Mock ui.svelte.js to capture showBanner/removeBanner calls
vi.mock("../../../src/lib/frontend/stores/ui.svelte.js", () => ({
	uiState: { opencodeConnections: {} },
	showToast: showToastMock,
	showBanner: showBannerMock,
	removeBanner: removeBannerMock,
	setClientCount: vi.fn(),
}));

import {
	chatState,
	clearMessages,
	inputSyncState,
	launchErrors,
	localSends,
	localSendsIn,
	type SessionActivity,
	type SessionMessages,
} from "../../../src/lib/frontend/stores/chat.svelte.js";
import { getBrowserClientId } from "../../../src/lib/frontend/stores/client-identity.js";
import { applyInputDraft } from "../../../src/lib/frontend/stores/input-draft.js";
import { clearInstanceState } from "../../../src/lib/frontend/stores/instance.svelte.js";
import { sessionState } from "../../../src/lib/frontend/stores/session.svelte.js";
import { uiState } from "../../../src/lib/frontend/stores/ui.svelte.js";
import { openSessionForSetup } from "../../../src/lib/frontend/stories/session-setup.js";
import type { ToolMessage } from "../../../src/lib/frontend/types.js";
import { testActivity, testMessages } from "../../helpers/test-session-slot.js";

let _ta: SessionActivity;
let tm: SessionMessages;

beforeEach(() => {
	clearMessages();
	// Set currentId and register session BEFORE creating test slots,
	// so testActivity()/testMessages() register under the correct key ("s1").
	seedSessions([
		...sessionState.sessions.values(),
		{ id: "s1", title: "", status: "idle" },
	]);
	openSessionForSetup("s1", "project-a");
	_ta = testActivity();
	tm = testMessages();
	clearInstanceState();
	inputSyncState.received = null;
	showBannerMock.mockClear();
	removeBannerMock.mockClear();
	showToastMock.mockClear();
	uiState.opencodeConnections = {};
});

afterEach(() => {
	clearMessages();
	_ta = testActivity();
	tm = testMessages();
	clearInstanceState();
	inputSyncState.received = null;
});

describe("input draft follower", () => {
	it.each([
		{ _tag: "promoted", sessionId: "ses-new", text: "hello" },
		{ _tag: "synchronized", attachments: [], promotedSessionId: "ses-new" },
	] as const)("carries a promoted draft's in-flight send into its session on $_tag", (envelope) => {
		const sent = (uuid: string, draftId: string) =>
			localSends.set(uuid, {
				sessionId: null,
				draftId,
				message: { type: "user", uuid, text: "hello" },
				opensSession: true,
			});
		sent("input-1", "draft-1");
		sent("input-2", "draft-2");

		// The sender follows the promotion before CreateSession replies.
		applyInputDraft(envelope, { draft: "draft-1" });

		expect(localSendsIn("ses-new").map((send) => send.message.uuid)).toEqual([
			"input-1",
		]);
		expect(localSends.get("input-2")?.sessionId).toBeNull();
		localSends.clear();
	});

	it("acknowledges own attachment echoes without replacing local text", () => {
		const before = {
			_tag: "ServerTextReceived" as const,
			key: { session: "s1" },
			text: "before",
		};
		inputSyncState.received = before;

		applyInputDraft(
			{
				_tag: "draft",
				attachments: [],
				text: "self echo",
				from: getBrowserClientId(),
			},
			{ session: "s1" },
		);

		expect(inputSyncState.received).toEqual({
			_tag: "ServerTextReceived",
			key: { session: "s1" },
		});
	});

	it("applies drafts from another browser tab", () => {
		applyInputDraft(
			{
				_tag: "draft",
				attachments: [],
				text: "other tab draft",
				from: "browser-tab-b",
			},
			{ session: "s1" },
		);

		expect(inputSyncState.received).toEqual({
			_tag: "ServerTextReceived",
			key: { session: "s1" },
			text: "other tab draft",
		});
	});

	it("shows a draft's launch error until its feed drops it", () => {
		applyInputDraft(
			{
				_tag: "synchronized",
				attachments: [],
				text: "fix it",
				launchError: "branch already exists",
			},
			{ draft: "d1" },
		);
		expect(launchErrors.get("d1")).toBe("branch already exists");

		applyInputDraft(
			{ _tag: "draft", attachments: [], text: "fix it now", from: "tab-b" },
			{ draft: "d1" },
		);
		expect(launchErrors.get("d1")).toBeUndefined();
	});

	it("passes the restored fragment to the composer", () => {
		applyInputDraft(
			{
				_tag: "draft",
				attachments: [],
				text: "refused message\n\nsynced draft",
				restored: "refused message",
			},
			{ session: "s1" },
		);

		expect(inputSyncState.received).toEqual({
			_tag: "ServerTextReceived",
			key: { session: "s1" },
			text: "refused message\n\nsynced draft",
			restored: "refused message",
		});
	});
});
