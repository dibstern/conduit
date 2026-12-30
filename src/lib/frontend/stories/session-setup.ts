import type { RootTaskRun } from "../../contracts/root-tasks.js";
import type { SessionGoalChangedPayload } from "../../contracts/stored-event.js";
import type { SessionPermissionMode } from "../../shared-types.js";
import { replaceRoute } from "../stores/router.svelte.js";
import { selection } from "../stores/selection.svelte.js";
import {
	applyFamilyChange,
	findSession,
	sessionState,
} from "../stores/session.svelte.js";
import { applySessionChange } from "../transport/session-subscription.svelte.js";
import type { SessionInfo } from "../types.js";

/** Open a live session for test or story setup; null returns to the session list. */
export function openSessionForSetup(
	sessionId: string | null,
	projectSlug = "myapp",
): void {
	if (sessionId === null) {
		replaceRoute("/");
		return;
	}
	if (
		!sessionState.liveSessions.has(sessionId) &&
		!sessionState.familySessions.some((row) => row.id === sessionId)
	) {
		// A setup snapshot avoids competing with another fixture's feed sequence.
		applySessionChange({
			_tag: "snapshot",
			sequence: 0,
			rows: [
				...sessionState.liveSessions.values(),
				{
					id: sessionId,
					title: sessionId,
					projectSlug,
					accountId: null,
					status: "idle",
				},
			],
		});
	}
	selection.open(sessionId);
}

/** Rewrite one shell session row for test or story setup. */
function editShellRowForSetup(
	sessionId: string,
	edit: (row: SessionInfo) => SessionInfo,
): void {
	applySessionChange({
		_tag: "snapshot",
		sequence: 0,
		rows: [...sessionState.liveSessions.values()].map((row) =>
			row.id === sessionId ? edit(row) : row,
		),
	});
}

/** Set or clear a shell session's goal for test or story setup, on the row it is read from. */
export function setSessionGoalForSetup(
	sessionId: string,
	goalState: SessionGoalChangedPayload | undefined,
): void {
	editShellRowForSetup(sessionId, (row) => ({ ...row, goalState }));
}

/** Set a shell session's permission mode for test or story setup, on the row it is read from. */
export function setSessionPermissionModeForSetup(
	sessionId: string,
	permissionMode: SessionPermissionMode,
): void {
	editShellRowForSetup(sessionId, (row) => ({ ...row, permissionMode }));
}

/** One open background command for test or story setup, as a root's message carries it. */
export const taskForSetup = (
	taskId: string,
	description: string,
	more: Partial<RootTaskRun> = {},
): RootTaskRun => ({
	key: { taskId },
	taskType: "local_bash",
	kind: "shell",
	class: "work",
	description,
	state: "open",
	checking: false,
	paused: false,
	pausedMs: 0,
	backgrounded: true,
	ambient: false,
	openedAt: Date.now(),
	...more,
});

/** Give a listed session open tasks for test or story setup, through the message that carries them. */
export const setSessionTasksForSetup = (
	rootId: string,
	open: readonly RootTaskRun[],
): void =>
	applySessionChange({
		_tag: "roots",
		roots: [{ rootId, open, ended: [], statuses: { [rootId]: "working" } }],
	});

/** Set a session's foreground Run for test or story setup, through the feed that carries its
 *  row: the shell for a root, the family for a child. A session with no row gains a shell row. */
export function setSessionWorkingForSetup(
	sessionId: string,
	working: boolean,
	projectSlug = "myapp",
): void {
	const status = working ? "busy" : "idle";
	const withStatus = (row: SessionInfo): SessionInfo =>
		row.id === sessionId ? { ...row, status } : row;
	const familyOnly =
		!sessionState.liveSessions.has(sessionId) &&
		sessionState.familySessions.some((row) => row.id === sessionId);
	// Setup snapshots avoid competing with another fixture's feed sequence.
	if (familyOnly) {
		applyFamilyChange({
			_tag: "snapshot",
			sequence: 0,
			rows: sessionState.familySessions.map(withStatus),
		});
		return;
	}
	const row: SessionInfo = findSession(sessionId) ?? {
		id: sessionId,
		title: sessionId,
		projectSlug,
		accountId: null,
		status: "idle",
	};
	applySessionChange({
		_tag: "snapshot",
		sequence: 0,
		rows: [
			...[...sessionState.liveSessions.values()].filter(
				(live) => live.id !== sessionId,
			),
			{ ...row, status },
		],
	});
}
