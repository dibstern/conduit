import { getBrowserClientId } from "../../stores/client-identity.js";
import { isSessionSnoozed } from "../../stores/session.svelte.js";
import { refreshListedSessions } from "../../stores/session-list.svelte.js";
import { confirm, showToast } from "../../stores/ui.svelte.js";
import { toastFailure } from "../../transport/rpc-errors.js";
import { rpc } from "../../transport/ws-rpc-client.js";
import type { SessionInfo } from "../../types.js";
import { formatSnoozeTime } from "../../utils/format.js";

type BulkSelection = {
	eligible: SessionInfo[];
	selectedCount: number;
	oncomplete: () => void;
};

type SessionWrite = { sessionId: string; originId: string };

const writeBulkChange = (
	kind: "settle" | "pin" | "unread",
	session: SessionWrite,
	on: boolean,
) => {
	if (kind === "settle")
		return rpc("SetSessionSettled", { ...session, settled: on });
	if (kind === "pin")
		return rpc("SetSessionPinned", { ...session, pinned: on });
	return on
		? rpc("MarkSessionUnread", session)
		: rpc("MarkSessionRead", session);
};

function hasWorktree(session: SessionInfo): boolean {
	return Boolean(
		session.git?.worktree ||
			Object.keys(session.workspace?.worktrees ?? {}).length > 0,
	);
}

function settleConsequences(eligible: SessionInfo[]) {
	const serverSessions = eligible.filter((session) => session.servers?.length);
	const servers = serverSessions.reduce(
		(count, session) => count + (session.servers?.length ?? 0),
		0,
	);
	return [
		{ kind: "move" as const, text: "They move to Settled." },
		...(servers
			? [
					{
						kind: "servers" as const,
						text: `Stops ${servers} servers in ${serverSessions.length} sessions.`,
					},
				]
			: []),
		...(eligible.some(hasWorktree)
			? [
					{
						kind: "worktree" as const,
						text: "Their worktrees can be removed once merged and clean. Branches are kept.",
					},
				]
			: []),
	];
}

function confirmSettle(eligible: SessionInfo[]): Promise<boolean> {
	return confirm(
		{
			title: `Settle ${eligible.length} sessions?`,
			itemTitles: eligible.map((session) => session.title || "New Session"),
			consequences: settleConsequences(eligible),
		},
		`Settle ${eligible.length}`,
	);
}

/** Writes every session, refreshes the list, and returns the writes that landed. */
async function writeAll<T>(
	input: T[],
	write: (session: T) => Promise<unknown>,
	oncomplete: () => void,
): Promise<T[]> {
	const results = await Promise.allSettled(input.map(write));
	void refreshListedSessions();
	oncomplete();
	return input.filter((_, index) => results[index]?.status === "fulfilled");
}

async function undoAll<T>(
	changed: T[],
	revert: (session: T) => Promise<unknown>,
): Promise<void> {
	const results = await Promise.allSettled(changed.map(revert));
	void refreshListedSessions();
	const failed = results.find((result) => result.status === "rejected");
	if (failed) toastFailure("Couldn't undo")(failed.reason);
}

/** Toasts the outcome, with an Undo that reverts each changed session. */
function toastWithUndo<T>(
	message: string,
	changed: T[],
	revert: (session: T) => Promise<unknown>,
): void {
	showToast(message, {
		duration: 5000,
		...(changed.length > 0
			? {
					action: {
						label: "Undo",
						run: () => {
							void undoAll(changed, revert);
						},
					},
				}
			: {}),
	});
}

const sessionCount = (count: number) =>
	`${count} ${count === 1 ? "session" : "sessions"}`;

/** "Verb N sessions", or "Verb N of M sessions" when some writes failed. */
const countMessage = (verb: string, count: number, total: number) =>
	count === total
		? `${verb} ${sessionCount(count)}`
		: `${verb} ${count} of ${sessionCount(total)}`;

const skippedSuffix = (skipped: number) =>
	skipped ? `, ${skipped} skipped` : "";

function changeMessage(
	kind: "settle" | "pin" | "unread",
	on: boolean,
	count: number,
	total: number,
): string {
	const verb = {
		settle: "Settled",
		pin: on ? "Pinned" : "Unpinned",
		unread: "Marked",
	}[kind];
	const unreadSuffix = kind === "unread" ? (on ? " unread" : " read") : "";
	return countMessage(verb, count, total) + unreadSuffix;
}

/** Sets `kind` to `on` for each eligible session, with an Undo that sets it back. */
export async function runBulkChange(
	kind: "settle" | "pin" | "unread",
	{ eligible, selectedCount, oncomplete }: BulkSelection,
	on: boolean,
): Promise<void> {
	if (kind === "settle" && on && !(await confirmSettle(eligible))) return;
	const input = eligible.map((session) => ({
		sessionId: session.id,
		originId: getBrowserClientId(),
	}));
	const changed = await writeAll(
		input,
		(session) => writeBulkChange(kind, session, on),
		oncomplete,
	);
	toastWithUndo(
		changeMessage(kind, on, changed.length, input.length) +
			skippedSuffix(selectedCount - eligible.length),
		changed,
		(session) => writeBulkChange(kind, session, !on),
	);
}

type SnoozeWrite = SessionWrite & {
	wasSnoozed: boolean;
	previousUntil: number | null;
};

const restoreSnooze = ({
	sessionId,
	originId,
	wasSnoozed,
	previousUntil,
}: SnoozeWrite) =>
	wasSnoozed
		? rpc("SnoozeSession", { sessionId, originId, until: previousUntil })
		: rpc("UnsnoozeSession", { sessionId, originId });

function snoozeUntilSuffix(
	count: number,
	until: number | null,
	now: number,
): string {
	if (count === 0) return "";
	return until === null
		? " until something happens"
		: ` until ${formatSnoozeTime(until, now)}`;
}

export async function runBulkSnooze(
	{ eligible, selectedCount, oncomplete }: BulkSelection,
	until: number | null,
	now: number,
): Promise<void> {
	const input: SnoozeWrite[] = eligible.map((session) => ({
		sessionId: session.id,
		originId: getBrowserClientId(),
		wasSnoozed: isSessionSnoozed(session, now),
		previousUntil: session.snoozedUntil ?? null,
	}));
	const changed = await writeAll(
		input,
		({ sessionId, originId }) =>
			rpc("SnoozeSession", { sessionId, originId, until }),
		oncomplete,
	);
	toastWithUndo(
		countMessage("Snoozed", changed.length, input.length) +
			snoozeUntilSuffix(changed.length, until, now) +
			skippedSuffix(selectedCount - eligible.length),
		changed,
		restoreSnooze,
	);
}
