// Replay of QuestionAnswering.tla's composer-draft guards in the real InputArea. check.sh
// copies this file to test/unit/components/ and deletes it after the run. Each test is titled
// with the Break it guards: it passes at the sync commit and fails with that break applied.
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import InputArea from "../../../src/lib/frontend/components/input/InputArea.svelte";
import {
	getOrCreateSessionActivity,
	handleInputSyncReceived,
} from "../../../src/lib/frontend/stores/chat.svelte.js";
import {
	applyApprovalEnvelope,
	clearAll,
} from "../../../src/lib/frontend/stores/permissions.svelte.js";
import {
	openSessionForSetup,
	setSessionWorkingForSetup,
} from "../../../src/lib/frontend/stories/session-setup.js";
import { connectionState } from "../../../src/lib/frontend/transport/connection-status.svelte.js";
import { rpc } from "../../../src/lib/frontend/transport/ws-rpc-client.js";

vi.mock(
	"../../../src/lib/frontend/transport/ws-rpc-client.js",
	async (original) => ({
		...(await original<
			typeof import("../../../src/lib/frontend/transport/ws-rpc-client.js")
		>()),
		rpc: vi.fn(() => Promise.resolve({ ok: true })),
	}),
);

const sessionId = "verify-question-answering";
const calls = (tag: string) =>
	vi
		.mocked(rpc)
		.mock.calls.flatMap(([name, payload]) =>
			name === tag ? [payload as Record<string, unknown>] : [],
		);

beforeEach(() => {
	vi.useFakeTimers();
	vi.mocked(rpc)
		.mockReset()
		.mockImplementation(() => Promise.resolve({ ok: true, sessionId }));
	clearAll();
	openSessionForSetup(sessionId, "test");
	connectionState.status = "connected";
	getOrCreateSessionActivity(sessionId);
	setSessionWorkingForSetup(sessionId, false);
	handleInputSyncReceived({ key: { session: sessionId }, initial: true });
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		callback(0);
		return 0;
	});
	Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
	cleanup();
	clearAll();
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	openSessionForSetup(null);
	connectionState.status = "";
});

// Parks "parked" in the composer, docks a blocking question and types "a" in its Answer box.
async function typeAnswerOverParkedDraft() {
	render(InputArea);
	const message = screen.getByRole("textbox", {
		name: "Message",
	}) as HTMLTextAreaElement;
	message.value = "parked";
	await fireEvent.input(message);
	await vi.advanceTimersByTimeAsync(300);
	applyApprovalEnvelope({
		_tag: "upsert",
		item: {
			_tag: "question",
			sessionId,
			toolId: "que-1",
			questions: [
				{
					question: "Where?",
					header: "target",
					options: [],
					multiSelect: false,
					custom: true,
				},
			],
		},
		sequence: 1,
	});
	await tick();
	await fireEvent.input(screen.getByLabelText("Your answer"), {
		target: { value: "a" },
	});
	await vi.advanceTimersByTimeAsync(300);
}
async function composerAfterTheQuestionLeaves() {
	applyApprovalEnvelope({ _tag: "remove", id: "que-1", sequence: 2 });
	await tick();
	return (
		screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement
	).value;
}

it("shared-box: typing in the Answer box leaves the parked composer draft alone", async () => {
	await typeAnswerOverParkedDraft();
	expect(calls("SyncInputDraft").map(({ text }) => text)).toEqual(["parked"]);
	expect(await composerAfterTheQuestionLeaves()).toBe("parked");
});

// The server side of this send is finding F1 (messages-and-drafts.test.ts); here no draft is pushed.
it("clear-on-send: Send as a message instead leaves the parked composer draft alone", async () => {
	await typeAnswerOverParkedDraft();
	await fireEvent.click(screen.getByRole("button", { name: "Answer options" }));
	await fireEvent.click(
		await screen.findByRole("menuitem", { name: /Send as a message instead/ }),
	);
	await vi.advanceTimersByTimeAsync(300);
	expect(calls("input.submit")).toEqual([
		expect.objectContaining({ text: "a" }),
	]);
	expect(await composerAfterTheQuestionLeaves()).toBe("parked");
});
