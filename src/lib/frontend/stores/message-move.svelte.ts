// A move of the conversation back to a sent user message, at most one per tab. An edit takes
// over the composer with its own draft; the session's synced composer draft is never written,
// so whatever was typed there is still there after the edit ends.

import { resendFrom } from "./head-moves.svelte.js";
import { showToast } from "./ui.svelte.js";

export interface MessageMove {
	readonly sessionId: string;
	readonly messageId: string;
	/** When the message was sent, for the composer's "Editing your message from" strip. */
	readonly sentAt: number | undefined;
	draft: string;
	sending: boolean;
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
	};
}

/** Ends the move; `notice` says why when the user did not end it. */
export function cancelMessageMove(notice?: string): void {
	messageMove.current = undefined;
	if (notice) showToast(notice);
}

/** Rewinds to before the message and sends the draft from there, keeping the files as they are.
 *  A failed send keeps the draft for another try. */
export async function sendMessageMove(): Promise<void> {
	const move = messageMove.current;
	const text = move?.draft.trim();
	if (!move || move.sending || !text) return;
	move.sending = true;
	const sent = await resendFrom(move.sessionId, move.messageId, text);
	if (messageMove.current !== move) return;
	if (sent) messageMove.current = undefined;
	else move.sending = false;
}
