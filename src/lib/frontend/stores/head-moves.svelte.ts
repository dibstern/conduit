// Head moves from the transcript (82tn.51): the Head Log dialog's open state, and the one
// preview-then-commit path every move control uses. Components name the move; the wire's
// intent stays here, out of their vocabulary.
import { FilesRefused } from "../../contracts/limit-recovery.js";
import type { MoveIntent } from "../../contracts/ws-rpc.js";
import { failureLine, toastFailure } from "../transport/rpc-errors.js";
import { rpc } from "../transport/ws-rpc-client.js";
import { getBrowserClientId } from "./client-identity.js";
import { selection } from "./selection.svelte.js";
import { followFork, sessionState } from "./session.svelte.js";
import { showToast } from "./ui.svelte.js";

/** The session whose Head Log dialog is open, if any. */
export const headLog = $state<{ sessionId: string | undefined }>({
	sessionId: undefined,
});

export type { HeadFork, HeadLogEntry } from "../../contracts/ws-rpc.js";

/** Back to before a message, sending nothing: the rewind dialog's move, with the files there
 *  too when `withFiles` (82tn.53). The dialog has already said whether the files there are kept,
 *  so the move does not say it again. */
export const rewindTo = (
	sessionId: string,
	messageId: string,
	withFiles = false,
): Promise<boolean> =>
	moveHead(
		sessionId,
		withFiles
			? { _tag: "rewind", messageId, withFiles }
			: { _tag: "rewind", messageId },
		{ saysFiles: false },
	);

/** A path the agent changed after a message, folder-prefixed when the move spans several
 *  folders. */
export type FileChange = {
	path: string;
	change: "added" | "modified" | "deleted";
};

/** What going back to before a message would do to the files (82tn.53): nothing; these
 *  changes, which `restore` takes back with the conversation; refused, with `branch` into a new
 *  worktree when one can start there (82tn.54); or unavailable, so only the conversation can go
 *  back. */
export type FilesPlan =
	| { kind: "none" }
	| { kind: "changed"; changes: FileChange[]; restore: () => Promise<boolean> }
	| { kind: "refused"; reason: string; branch?: () => void }
	| { kind: "unavailable"; reason: string };

/** Previews going back to before a message with the files, sending `resend` from there if
 *  given. Restore commits the previewed move, so it lands what the plan showed. A failure that
 *  is not about the files rejects. */
export async function planFiles(
	sessionId: string,
	messageId: string,
	resend?: string,
): Promise<FilesPlan> {
	const intent: MoveIntent = {
		_tag: "rewind",
		messageId,
		...(resend === undefined ? {} : { resend }),
		withFiles: true,
	};
	try {
		const { moveId, restore } = await rpc("PreviewHeadMove", {
			sessionId,
			intent,
		});
		const folders = restore?.folders ?? [];
		// The Restore Plan says what the restore does to each path; the agent did the opposite.
		const undone = {
			added: "deleted",
			modified: "modified",
			deleted: "added",
		} as const;
		const changes = folders.flatMap(({ directory, changes }) =>
			changes.map(({ path, change }) => ({
				path: folders.length > 1 ? `${directory}/${path}` : path,
				change: undone[change],
			})),
		);
		return changes.length === 0
			? { kind: "none" }
			: {
					kind: "changed",
					changes,
					restore: () => moveHead(sessionId, intent, { moveId }),
				};
	} catch (error) {
		if (!(error instanceof FilesRefused)) throw error;
		const reason = failureLine(error, "The files could not be checked.");
		if (error.reason === "pruned" || error.reason === "not_available")
			return { kind: "unavailable", reason };
		if (error.reason !== "other_session" && error.reason !== "changed")
			return { kind: "refused", reason };
		// A branch starts where the rewind would land, which only the planner knows. The
		// conversation-only preview names it.
		const branchFrom = await rpc("PreviewHeadMove", {
			sessionId,
			intent: { _tag: "rewind", messageId },
		}).then(
			(preview) => preview.branchFrom,
			() => undefined,
		);
		return branchFrom === undefined
			? { kind: "refused", reason }
			: {
					kind: "refused",
					reason,
					branch: () => branchIntoWorktree(sessionId, branchFrom),
				};
	}
}

/** A fork from before a message into a new worktree holding the files kept there (82tn.54);
 *  the conversation here stays where it is. */
export const branchIntoWorktree = (sessionId: string, messageId: string) => {
	const from = selection.scope;
	void rpc("ForkSession", {
		sessionId,
		originId: getBrowserClientId(),
		messageId,
		files: true,
	})
		.then((response) => followFork(from, response))
		.catch(toastFailure("Could not branch into a worktree."));
};

/** Back to before a message, sending `resend` from there: edit-and-resend, or regenerate.
 *  `saysFiles` false when the caller already knows what happened to the files there. */
export const resendFrom = (
	sessionId: string,
	messageId: string,
	resend: string,
	saysFiles = true,
): Promise<boolean> =>
	moveHead(sessionId, { _tag: "rewind", messageId, resend }, { saysFiles });

/** Back to where the move before `moveId` left the conversation; the undo is a new entry. */
export const undoMove = (sessionId: string, moveId: string): Promise<boolean> =>
	moveHead(sessionId, { _tag: "undo", moveId });

/** To another branch's tip. */
export const switchBranch = (
	sessionId: string,
	nodeId: string,
): Promise<boolean> => moveHead(sessionId, { _tag: "switch", nodeId });

/** Previews and commits one move with the preview's id, so another device confirming the same
 *  proposal lands the same move; a move previewed already commits that preview's id. Resolves whether it landed; a refusal is toasted while the
 *  session is still the one shown. */
async function moveHead(
	sessionId: string,
	intent: MoveIntent,
	{
		saysFiles = true,
		moveId: previewed,
	}: {
		saysFiles?: boolean;
		/** The id of a preview already shown, whose files were available. */
		moveId?: string;
	} = {},
): Promise<boolean> {
	try {
		const { moveId, files } =
			previewed === undefined
				? await rpc("PreviewHeadMove", { sessionId, intent })
				: { moveId: previewed, files: "available" };
		await rpc("CommitHeadMove", { sessionId, intent, moveId });
		// Conversation-only moves go into pruned history; only the files there are gone.
		if (saysFiles && files === "pruned")
			showToast("Files from this point were pruned.");
		if (saysFiles && files === "not_available")
			showToast("Files from this point are not available.");
		return true;
	} catch (error) {
		if (sessionState.currentId === sessionId)
			toastFailure("Could not move the conversation.", "warn")(error);
		return false;
	}
}
