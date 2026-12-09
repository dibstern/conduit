// A move of the conversation back to a sent user message, at most one per tab. An edit takes
// over the composer with its own draft; the session's synced composer draft is never written,
// so whatever was typed there is still there after the edit ends.

import { toastFailure } from "../transport/rpc-errors.js";
import { type FilesPlan, planFiles, resendFrom } from "./head-moves.svelte.js";
import { showToast } from "./ui.svelte.js";

/** What Send found the agent did to the files after the message, when that needs an answer. */
export type FilesQuestion = Extract<FilesPlan, { kind: "changed" | "refused" }>;

/** An answer to the files question. */
export type FilesAnswer = "back" | "keep" | "restore" | "branch";

export interface MessageMove {
	readonly sessionId: string;
	readonly messageId: string;
	/** When the message was sent, for the composer's "Editing your message from" strip. */
	readonly sentAt: number | undefined;
	draft: string;
	sending: boolean;
	/** Set while Send asks about the files. */
	files: FilesQuestion | undefined;
}

export const messageMove = $state<{ current: MessageMove | undefined }>({
	current: undefined,
});

export function startMessageMove(
	sessionId: string,
	message: { messageId: string; createdAt?: number | undefined },
	draft: string,
): void {
	messageMove.current = {
		sessionId,
		messageId: message.messageId,
		sentAt: message.createdAt,
		draft,
		sending: false,
		files: undefined,
	};
}

/** Ends the move; `notice` says why when the user did not end it. */
export function cancelMessageMove(notice?: string): void {
	messageMove.current = undefined;
	if (notice) showToast(notice);
}

/** Rewinds to before the message and sends the draft from there. When the agent changed files
 *  after the message, or they can't go back, it asks first; otherwise only the conversation
 *  goes back. A failed send keeps the draft for another try. */
export async function sendMessageMove(): Promise<void> {
	const move = messageMove.current;
	const text = move?.draft.trim();
	if (!move || move.sending || move.files || !text) return;
	move.sending = true;
	let plan: FilesPlan;
	try {
		plan = await planFiles(move.sessionId, move.messageId, text);
	} catch (error) {
		if (messageMove.current !== move) return;
		move.sending = false;
		return toastFailure("Could not move the conversation.", "warn")(error);
	}
	if (messageMove.current !== move) return;
	// The plan says what happened to the files; a conversation-only preview can miss a folder
	// that was never captured.
	if (plan.kind === "changed" || plan.kind === "refused") {
		move.files = plan;
		move.sending = false;
	} else
		await land(
			move,
			resendFrom(move.sessionId, move.messageId, text, false),
			plan.kind === "unavailable" ? plan.reason : undefined,
		);
}

export async function answerFilesQuestion(answer: FilesAnswer): Promise<void> {
	const move = messageMove.current;
	const files = move?.files;
	if (!move || !files) return;
	move.files = undefined;
	if (answer === "back") return;
	if (answer === "branch") {
		if (files.kind === "refused") files.branch?.();
		messageMove.current = undefined;
		return;
	}
	await land(
		move,
		answer === "restore" && files.kind === "changed"
			? files.restore()
			: resendFrom(move.sessionId, move.messageId, move.draft.trim()),
	);
}

/** Waits for the move; once it lands, says `notice` and ends the edit. */
async function land(
	move: MessageMove,
	moved: Promise<boolean>,
	notice?: string,
): Promise<void> {
	move.sending = true;
	const landed = await moved;
	if (landed && notice) showToast(notice);
	if (messageMove.current !== move) return;
	if (landed) messageMove.current = undefined;
	else move.sending = false;
}
