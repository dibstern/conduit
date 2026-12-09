// A move of the conversation back to a sent user message, at most one per tab: an edit, which
// takes over the composer with its own draft, or a regenerate or rewind from a reply's menu. The
// session's synced composer draft is never written, so whatever was typed there is still there
// after an edit ends.

import { toastFailure } from "../transport/rpc-errors.js";
import { type FilesPlan, planFiles, rewindTo } from "./head-moves.svelte.js";
import { showToast } from "./ui.svelte.js";

/** An answer to the files question. */
export type FilesAnswer = "back" | "keep" | "restore" | "branch";

export interface MessageMove {
	/** An edit sends its draft, a regenerate sends the message again, a rewind sends nothing. */
	readonly kind: "edit" | "regenerate" | "rewind";
	readonly sessionId: string;
	readonly messageId: string;
	/** When the message was sent, for the composer's "Editing your message from" strip. */
	readonly sentAt: number | undefined;
	draft: string;
	sending: boolean;
	/** Set while the move asks about the files. */
	files: FilesPlan | undefined;
}

export const messageMove = $state<{ current: MessageMove | undefined }>({
	current: undefined,
});

function begin(
	kind: MessageMove["kind"],
	sessionId: string,
	messageId: string,
	draft: string,
	sentAt?: number,
): MessageMove {
	messageMove.current = {
		kind,
		sessionId,
		messageId,
		sentAt,
		draft,
		sending: false,
		files: undefined,
	};
	return messageMove.current;
}

export function startMessageMove(
	sessionId: string,
	message: { messageId: string; createdAt?: number | undefined },
	draft: string,
): void {
	begin("edit", sessionId, message.messageId, draft, message.createdAt);
}

/** Sends a message again from before it, as a new branch. Returns the move, for the caller to
 *  show its files question. */
export function regenerate(
	sessionId: string,
	messageId: string,
	text: string,
): MessageMove {
	const move = begin("regenerate", sessionId, messageId, text);
	void go(move);
	return move;
}

/** Back to before a message, sending nothing. It always asks first, as its confirmation. */
export function rewind(sessionId: string, messageId: string): MessageMove {
	const move = begin("rewind", sessionId, messageId, "");
	void go(move);
	return move;
}

/** Ends the move; `notice` says why when the user did not end it. */
export function cancelMessageMove(notice?: string): void {
	messageMove.current = undefined;
	if (notice) showToast(notice);
}

/** Rewinds to before the message and sends the edit's draft from there. A failed send keeps the
 *  draft for another try. */
export async function sendMessageMove(): Promise<void> {
	const move = messageMove.current;
	if (!move || move.sending || move.files || !move.draft.trim()) return;
	await go(move);
}

const resendOf = (move: MessageMove): string | undefined =>
	move.kind === "rewind" ? undefined : move.draft.trim();

/** Asks when the agent changed files after the message or they can't go back, and a rewind
 *  always asks; otherwise only the conversation goes back. */
async function go(move: MessageMove): Promise<void> {
	move.sending = true;
	let plan: FilesPlan;
	try {
		plan = await planFiles(move.sessionId, move.messageId, resendOf(move));
	} catch (error) {
		if (messageMove.current !== move) return;
		settle(move, false);
		return toastFailure("Could not move the conversation.", "warn")(error);
	}
	if (messageMove.current !== move) return;
	// The plan says what happened to the files; a conversation-only preview can miss a folder
	// that was never captured.
	if (
		move.kind === "rewind" ||
		plan.kind === "changed" ||
		plan.kind === "refused"
	) {
		move.files = plan;
		move.sending = false;
	} else
		await land(
			move,
			rewindTo(move.sessionId, move.messageId, resendOf(move)),
			plan.kind === "unavailable" ? plan.reason : undefined,
		);
}

export async function answerFilesQuestion(answer: FilesAnswer): Promise<void> {
	const move = messageMove.current;
	const files = move?.files;
	if (!move || !files) return;
	move.files = undefined;
	if (answer === "keep" || answer === "restore")
		return land(
			move,
			answer === "restore" && files.kind === "changed"
				? files.restore()
				: rewindTo(move.sessionId, move.messageId, resendOf(move)),
		);
	if (answer === "branch" && files.kind === "refused") files.branch?.();
	// Back returns to an edit's draft; a regenerate or rewind has nothing to go back to.
	if (answer === "branch" || move.kind !== "edit")
		messageMove.current = undefined;
}

/** Waits for the move; once it lands, says `notice` and ends the move. */
async function land(
	move: MessageMove,
	moved: Promise<boolean>,
	notice?: string,
): Promise<void> {
	move.sending = true;
	const landed = await moved;
	if (landed && notice) showToast(notice);
	settle(move, landed);
}

/** A failed edit keeps its draft for another try; anything else ends the move. */
function settle(move: MessageMove, landed: boolean): void {
	if (messageMove.current !== move) return;
	if (landed || move.kind !== "edit") messageMove.current = undefined;
	else move.sending = false;
}
