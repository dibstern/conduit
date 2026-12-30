import { getBrowserClientId } from "../../stores/client-identity.js";
import { serverNow } from "../../stores/clock.svelte.js";
import {
	allowsTool,
	sessionRef,
} from "../../stores/environment-session.svelte.js";
import {
	messageSurfacing,
	sessionJevEnabled,
} from "../../stores/message-surfacing.svelte.js";
import { projectState } from "../../stores/project-state.svelte.js";
import { selection } from "../../stores/selection.svelte.js";
import {
	followFork,
	isSessionPreparing,
	isSessionSnoozed,
	sessionState,
} from "../../stores/session.svelte.js";
import { refreshListedSessions } from "../../stores/session-list.svelte.js";
import { openSnoozePicker } from "../../stores/snooze-picker.svelte.js";
import { confirm, showToast } from "../../stores/ui.svelte.js";
import { toastFailure } from "../../transport/rpc-errors.js";
import { rpc } from "../../transport/ws-rpc-client.js";
import type { SessionInfo } from "../../types.js";
import { copyToClipboard } from "../../utils/clipboard.js";
import { formatSnoozeTime } from "../../utils/format.js";
import { backToSessions, toggleSessionRead } from "../../utils/session-read.js";
import { getSnoozePresets } from "../../utils/snooze.js";
import { getSessionActionState } from "../../utils/swipe.js";
import { deleteAsking } from "./background-tasks.svelte.js";
import { confirmSessionDeletion } from "./session-deletion.js";

export type SessionCommandHost = {
	rename(): void;
	select?(): void;
};

export type SessionCommand = {
	testId: string;
	section: "triage" | "manage" | "danger";
	label: string;
	shortLabel?: string;
	tag?: string;
	detail?: string | null;
	emphasis?: "primary" | undefined;
	icon:
		| "undo"
		| "check"
		| "archive"
		| "moon"
		| "pin-off"
		| "pin"
		| "circle"
		| "circle-dot"
		| "circle-check"
		| "pencil"
		| "git-fork"
		| "copy"
		| "zap"
		| "trash"
		| "trash-2"
		| "share"
		| "settings"
		| "bug";
	keys?: SessionCommandKeys;
	disabledReason?: string | null;
	checked?: boolean;
	danger?: boolean;
	options?: {
		title: string;
		hint: string;
		items: readonly {
			id: string;
			label: string;
			detail?: string;
			icon?: string;
			separated?: boolean;
			selected?: boolean;
			run(returnFocus?: () => HTMLElement | null): void;
		}[];
	};
	run(returnFocus?: () => HTMLElement | null): void;
};
export type SessionCommandEntry = Omit<SessionCommand, "section"> & {
	section: SessionCommand["section"] | "extras";
};

/**
 * Each command's keys, defined once. `key` acts on the focused list row, or on the
 * open session from the transcript; `global` works anywhere with ⌘⇧ (Ctrl+Shift).
 */
export type SessionCommandKeys = {
	key: string;
	global?: string;
	globalAliases?: readonly string[];
};
export const sessionCommandKeys = {
	settle: { key: "s", global: "s", globalAliases: ["e"] },
	snooze: { key: "z" },
	pin: { key: "p" },
	read: { key: "u", global: "u" },
	rename: { key: "r" },
} as const satisfies Record<string, SessionCommandKeys>;

export function globalKeyHint(global: string): string {
	return `⌘⇧${global.toUpperCase()}`;
}

export function sessionCommandKeysHint({
	key,
	global,
}: SessionCommandKeys): string {
	return global ? `${key} · ${globalKeyHint(global)}` : key;
}

type ShortcutEvent = Pick<
	KeyboardEvent,
	"key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "repeat"
>;

/** The command among `entries` that `event` triggers, if any. */
export function findSessionCommandForKey(
	entries: readonly SessionCommand[],
	event: ShortcutEvent,
): SessionCommand | undefined {
	if (event.repeat || event.altKey) return undefined;
	const command = event.metaKey || event.ctrlKey;
	const global = command && event.shiftKey;
	if (!global && (command || event.shiftKey)) return undefined;
	const key = event.key.toLowerCase();
	return entries.find((entry) =>
		global
			? entry.keys?.global === key || entry.keys?.globalAliases?.includes(key)
			: entry.keys?.key === key,
	);
}

/**
 * Runs the command `event` triggers, or shows why it is unavailable. A dialog the
 * command opens returns focus to where the key was pressed.
 */
export function runSessionCommandShortcut(
	event: ShortcutEvent & Pick<KeyboardEvent, "preventDefault" | "target">,
	entries: readonly SessionCommand[],
): void {
	const command = findSessionCommandForKey(entries, event);
	if (!command) return;
	event.preventDefault();
	const origin = event.target;
	if (command.disabledReason)
		showToast(command.disabledReason, { variant: "pinned" });
	else command.run(() => (origin instanceof HTMLElement ? origin : null));
}

// The server routes each call to the session's project.
function rpcInput(session: SessionInfo) {
	return { sessionId: session.id, originId: getBrowserClientId() };
}

// Browse follows the shell; search also needs its server totals refreshed.
function refreshSearch(): void {
	void refreshListedSessions().catch(
		toastFailure("Couldn't refresh session search"),
	);
}

/** Settling, archiving or deleting a session stops its servers (8.7); the controls say how many. */
function stoppedServers(session: SessionInfo) {
	const count = session.servers?.length ?? 0;
	return count === 0 ? undefined : `${count} server${count === 1 ? "" : "s"}`;
}

/** Menu rows read "Settle · stops 2 servers"; a tile is too narrow, so it says "Settle" over a "Stops 2 servers" sub-line. */
function stoppingCopy(verb: string, session: SessionInfo, shortLabel = verb) {
	const servers = stoppedServers(session);
	return {
		label: servers ? `${verb} · stops ${servers}` : verb,
		shortLabel,
		detail: servers ? `Stops ${servers}` : null,
	};
}

async function settle(
	session: SessionInfo,
	settled: boolean,
	returnFocus?: () => HTMLElement | null,
): Promise<boolean> {
	const input = rpcInput(session);
	const returnToList = sessionState.currentId === session.id;
	const servers = stoppedServers(session);
	const worktree =
		session.git?.worktree ??
		Object.values(session.workspace?.worktrees ?? {})[0];
	if (
		settled &&
		!(await confirm(
			{
				title: "Settle this session?",
				itemTitles: [session.title || "New Session"],
				consequences: [
					{
						kind: "move",
						text: returnToList
							? "Moves to Settled, and you go back to your sessions."
							: "Moves to Settled.",
					},
					...(servers
						? [{ kind: "servers" as const, text: `Stops ${servers}.` }]
						: []),
					...(worktree
						? [
								{
									kind: "worktree" as const,
									text: `Its worktree ${worktree.split("/").filter(Boolean).at(-1)} can be removed once merged and clean. The branch is kept.`,
								},
							]
						: []),
				],
			},
			"Settle",
			returnFocus,
		))
	)
		return false;
	try {
		await rpc("SetSessionSettled", { ...input, settled });
		refreshSearch();
		if (settled && returnToList && sessionState.currentId === session.id)
			backToSessions();
		if (settled)
			showToast(
				`Moved “${session.title || "New Session"}” to Settled${servers ? ` · Stopping ${servers}` : ""}`,
				{
					duration: 5000,
					action: {
						label: "Undo",
						run: () => {
							void rpc("SetSessionSettled", { ...input, settled: false })
								.then(refreshSearch)
								.catch(toastFailure("Couldn't undo"));
						},
					},
				},
			);
		return true;
	} catch (error) {
		toastFailure("Couldn't settle session")(error);
		return false;
	}
}

async function pin(session: SessionInfo, pinned: boolean) {
	const input = rpcInput(session);
	if (!input) return;
	try {
		await rpc("SetSessionPinned", { ...input, pinned });
		refreshSearch();
		if (pinned)
			showToast(`Pinned “${session.title || "New Session"}” to the top`, {
				duration: 5000,
				action: {
					label: "Undo",
					run: () => {
						void rpc("SetSessionPinned", { ...input, pinned: false })
							.then(refreshSearch)
							.catch(toastFailure("Couldn't undo"));
					},
				},
			});
	} catch (error) {
		toastFailure("Couldn't pin session")(error);
	}
}

async function archive(
	session: SessionInfo,
	archived: boolean,
): Promise<boolean> {
	const input = rpcInput(session);
	if (!input) return false;
	try {
		const servers = stoppedServers(session);
		await rpc("SetSessionArchived", { ...input, archived });
		refreshSearch();
		if (archived && servers) showToast(`Stopping ${servers}`);
		return true;
	} catch (error) {
		toastFailure(
			archived ? "Couldn't archive session" : "Couldn't unarchive session",
		)(error);
		return false;
	}
}

async function autoSettle(session: SessionInfo, disabled: boolean) {
	const input = rpcInput(session);
	if (!input) return;
	const wasSettled = session.settledAt != null;
	const returnToList = sessionState.currentId === session.id;
	try {
		const outlook = await rpc("SetSessionAutoSettle", { ...input, disabled });
		refreshSearch();
		if (
			!wasSettled &&
			!disabled &&
			outlook.kind === "settled" &&
			returnToList &&
			sessionState.currentId === session.id
		)
			backToSessions();
		return outlook;
	} catch (error) {
		toastFailure("Couldn't change auto-settle")(error);
		return undefined;
	}
}

async function rename(session: SessionInfo, title: string) {
	const input = rpcInput(session);
	if (!input) return;
	try {
		await rpc("RenameSession", {
			sessionId: input.sessionId,
			title,
		});
		refreshSearch();
	} catch (error) {
		toastFailure("Couldn't rename session")(error);
	}
}

async function snooze(session: SessionInfo, until: number | null, now: number) {
	const input = rpcInput(session);
	if (!input) return;
	const wasSnoozed = isSessionSnoozed(session, now);
	const previousUntil = session.snoozedUntil ?? null;
	try {
		await rpc("SnoozeSession", { ...input, until });
		refreshSearch();
		showToast(
			until === null
				? `Snoozed “${session.title || "New Session"}” until something happens`
				: `Snoozed “${session.title || "New Session"}” until ${formatSnoozeTime(until, now)}`,
			{
				duration: 5000,
				action: {
					label: "Undo",
					run: () => {
						const undo = wasSnoozed
							? rpc("SnoozeSession", { ...input, until: previousUntil })
							: rpc("UnsnoozeSession", input);
						void undo.then(refreshSearch).catch(toastFailure("Couldn't undo"));
					},
				},
			},
		);
	} catch (error) {
		toastFailure("Couldn't snooze session")(error);
	}
}

async function unsnooze(session: SessionInfo) {
	const input = rpcInput(session);
	if (!input) return;
	try {
		await rpc("UnsnoozeSession", input);
		refreshSearch();
	} catch (error) {
		toastFailure("Couldn't unsnooze session")(error);
	}
}

async function remove(
	session: SessionInfo,
	returnFocus?: () => HTMLElement | null,
): Promise<boolean> {
	const title = session.title || "New Session";
	const input = rpcInput(session);
	if (!input) return false;
	let targets: Awaited<ReturnType<typeof confirmSessionDeletion>>;
	try {
		targets = await confirmSessionDeletion(
			[input],
			`Delete "${title}"? This session and its history will be permanently removed.`,
			returnFocus,
		);
	} catch {
		showToast("Couldn't inspect worktrees. The session was kept.", {
			variant: "warn",
		});
		return false;
	}
	const target = targets?.[0];
	if (!target) return false;
	let result: Awaited<ReturnType<typeof deleteAsking>>;
	try {
		result = await deleteAsking(target);
	} catch (error) {
		toastFailure(`Couldn't delete "${title}"`, "warn")(error);
		return false;
	}
	if (!result) return false;
	refreshSearch();
	const servers = stoppedServers(session);
	if (servers) showToast(`Stopping ${servers}`);
	if (result.worktreeWarnings?.length)
		showToast(`Session deleted. ${result.worktreeWarnings.join("; ")}`, {
			variant: "warn",
		});
	return true;
}

function fork(session: SessionInfo, targetProjectSlug?: string) {
	const input = rpcInput(session);
	if (!input) return;
	const from = selection.scope;
	void rpc("ForkSession", {
		...input,
		...(targetProjectSlug && { targetProjectSlug }),
	})
		.then((response) => followFork(from, response))
		.catch(toastFailure("Failed to fork session"));
}

const preparingReason = (session: SessionInfo) =>
	isSessionPreparing(session) ? "Preparing its worktree" : null;

/** Every other project, when there is one: the fork starts there, seeded with this transcript. */
function forkInto(session: SessionInfo): SessionCommand[] {
	const targets = projectState.projects.filter(
		(project) => project.slug !== session.projectSlug,
	);
	if (targets.length === 0) return [];
	return [
		{
			testId: "session-ctx-fork-into",
			label: "Fork into",
			section: "manage",
			icon: "git-fork",
			disabledReason: preparingReason(session),
			options: {
				title: "Fork into",
				hint: "pick a project",
				items: targets.map((project) => ({
					id: project.slug,
					label: project.title,
					icon: "folder",
					run: () => fork(session, project.slug),
				})),
			},
			// Only its options act; the tile and the menu header open them.
			run: () => undefined,
		},
	];
}

async function copyResume(session: SessionInfo) {
	const ok = await copyToClipboard(`opencode --session ${session.id}`);
	if (ok) showToast("Copied resume command");
	else
		showToast("Failed to copy — clipboard unavailable", { variant: "error" });
}

function commitTomorrow(session: SessionInfo) {
	const now = serverNow();
	const tomorrow = getSnoozePresets(now).find(
		(preset) => preset.id === "tomorrow",
	);
	if (tomorrow) void snooze(session, tomorrow.until, now);
}

export const sessionCommandActions = {
	settle,
	archive,
	remove,
	pin,
	autoSettle,
	rename,
	snooze,
	unsnooze,
	commitTomorrow,
	markRead: toggleSessionRead,
};

export function getSettleCommand(
	session: SessionInfo,
	now: number,
): SessionCommand {
	const actions = getSessionActionState(session, now);
	const copy =
		session.settledAt != null
			? { label: "Un-settle", detail: null }
			: stoppingCopy("Settle", session);
	return {
		testId:
			session.settledAt != null ? "session-ctx-unsettle" : "session-ctx-settle",
		...copy,
		section: "triage",
		icon: session.settledAt != null ? "undo" : "check",
		keys: sessionCommandKeys.settle,
		disabledReason: actions.settleDisabledReason,
		detail: actions.settleDisabledReason ?? copy.detail,
		emphasis: !actions.pinned && !actions.settled ? "primary" : undefined,
		run: (returnFocus) => {
			void settle(session, !actions.settled, returnFocus);
		},
	};
}

export function getPinCommand(session: SessionInfo): SessionCommand {
	const pinned = session.pinnedAt != null;
	return {
		testId: pinned ? "session-ctx-unpin" : "session-ctx-pin",
		label: pinned ? "Unpin" : "Pin to top",
		shortLabel: pinned ? "Unpin" : "Pin",
		section: "triage",
		icon: pinned ? "pin-off" : "pin",
		keys: sessionCommandKeys.pin,
		emphasis: pinned ? "primary" : undefined,
		run: () => {
			void pin(session, !pinned);
		},
	};
}

/**
 * The one command that moves this session along: Unpin while it is pinned (a
 * pinned session can't be settled), otherwise Settle or Un-settle.
 */
export function getPrimaryCommand(
	session: SessionInfo,
	now: number,
): SessionCommand {
	return session.pinnedAt != null
		? getPinCommand(session)
		: getSettleCommand(session, now);
}

function currentSnoozePreset(session: SessionInfo, now: number) {
	return getSnoozePresets(session.snoozedAt ?? now).find(
		(preset) =>
			preset.until === (session.snoozedUntil ?? null) ||
			(preset.until != null &&
				session.snoozedUntil != null &&
				Math.abs(preset.until - session.snoozedUntil) < 60_000),
	)?.id;
}

/** What another computer lets a paired browser do; the rest only its own server accepts. */
const PAIRED_COMMANDS = new Set([
	"session-ctx-settle",
	"session-ctx-unsettle",
	"session-ctx-snooze",
	"session-ctx-unsnooze",
	"session-ctx-pin",
	"session-ctx-unpin",
	"session-ctx-mark-read",
	"session-ctx-mark-unread",
	"session-ctx-archive",
	"session-ctx-select",
]);

function pairedCommands(id: string, items: SessionCommand[]): SessionCommand[] {
	if (!allowsTool(id, "interactive")) return [];
	// Deleting first inspects the session's worktrees, which needs file access.
	const files = allowsTool(id, "files");
	return items.filter(
		({ testId }) =>
			PAIRED_COMMANDS.has(testId) || (files && testId === "session-ctx-delete"),
	);
}

export function getSessionCommands(
	session: SessionInfo,
	now: number,
	host: SessionCommandHost,
	snoozePlacement: "center" | "sheet",
): SessionCommand[] {
	const actions = getSessionActionState(session, now);
	const items: SessionCommand[] = [];
	// The server records snoozedAt after the client chooses the preset's time.
	const snoozePreset = actions.snoozed
		? currentSnoozePreset(session, now)
		: undefined;
	items.push(getSettleCommand(session, now), {
		testId: "session-ctx-auto-settle",
		label: "Auto-settle when idle",
		shortLabel: "Auto-settle",
		section: "triage",
		icon: "zap",
		checked: session.autoSettleDisabled !== true,
		run: () => {
			void autoSettle(session, session.autoSettleDisabled !== true);
		},
	});
	if (actions.snoozeVisible) {
		items.push({
			testId: "session-ctx-snooze",
			label: actions.snoozed ? "Change snooze…" : "Snooze…",
			shortLabel: "Snooze",
			section: "triage",
			icon: "moon",
			...(actions.snoozed ? {} : { keys: sessionCommandKeys.snooze }),
			disabledReason: actions.snoozeDisabledReason,
			detail:
				actions.snoozeDisabledReason ??
				(actions.snoozed
					? session.snoozedUntil == null
						? "No timer"
						: `until ${formatSnoozeTime(session.snoozedUntil, now)}`
					: null),
			run: (returnFocus) =>
				openSnoozePicker(session, snoozePlacement, returnFocus),
			options: {
				title: "Snooze until",
				hint: "slide to a time, let go",
				items: [
					...getSnoozePresets(now)
						.filter((preset) => preset.id !== "indefinite")
						.map((preset) => ({
							id: preset.id,
							label: preset.label,
							selected: preset.id === snoozePreset,
							detail: formatSnoozeTime(preset.until, now),
							run: () => {
								void snooze(session, preset.until, now);
							},
						})),
					{
						id: "pick",
						selected: actions.snoozed && snoozePreset === undefined,
						label: "Pick a date & time…",
						icon: "pencil",
						detail: "›",
						separated: true,
						run: (returnFocus) =>
							openSnoozePicker(session, snoozePlacement, returnFocus, true),
					},
					{
						id: "indefinite",
						selected: actions.snoozed && session.snoozedUntil == null,
						label: "Until something happens",
						run: () => {
							void snooze(session, null, now);
						},
					},
				],
			},
		});
		if (actions.snoozed)
			items.push({
				testId: "session-ctx-unsnooze",
				label: "Unsnooze",
				section: "triage",
				icon: "undo",
				keys: sessionCommandKeys.snooze,
				run: () => {
					void unsnooze(session);
				},
			});
	}
	items.push(getPinCommand(session));
	if (!actions.settled && !actions.snoozed)
		items.push({
			testId: session.unread
				? "session-ctx-mark-read"
				: "session-ctx-mark-unread",
			label: session.unread ? "Mark read" : "Mark unread",
			shortLabel: session.unread ? "Read" : "Unread",
			section: "triage",
			icon: session.unread ? "circle" : "circle-dot",
			keys: sessionCommandKeys.read,
			run: () => {
				void toggleSessionRead(session);
			},
		});
	items.push({
		testId: "session-ctx-archive",
		...(session.archivedAt != null
			? { label: "Unarchive" }
			: stoppingCopy("Archive", session)),
		section: "triage",
		icon: "archive",
		run: () => {
			void archive(session, session.archivedAt == null);
		},
	});
	const status = messageSurfacing.status;
	if (status.key.source !== "none" && !status.key.rejected) {
		const jevOn = sessionJevEnabled(session);
		const setJev = (jev: "on" | "off" | null) => {
			const input = rpcInput(session);
			if (!input) return;
			void rpc("SetSessionJev", { ...input, jev })
				.then(refreshSearch)
				.catch(toastFailure("Couldn't change Jev"));
		};
		items.push({
			testId: "session-ctx-jev",
			label: "Jev",
			section: "manage",
			icon: "zap",
			detail:
				session.jev == null
					? `Default · ${jevOn ? "on" : "off"}`
					: jevOn
						? "On"
						: "Off",
			options: {
				title: "Jev",
				hint: "For this session",
				items: (["on", "off", null] as const).map((jev) => ({
					id: `jev-${jev ?? "default"}`,
					icon: jev === "on" ? "zap" : jev === "off" ? "circle" : "settings",
					label:
						jev === null
							? `Default (${status.enabled ? "on" : "off"})`
							: jev === "on"
								? "On"
								: "Off",
					selected: (session.jev ?? null) === jev,
					run: () => setJev(jev),
				})),
			},
			// A tap on the phone tile flips Jev; holding it offers Default too.
			run: () => setJev(jevOn ? "off" : "on"),
		});
	}
	items.push(
		...(host.select
			? [
					{
						testId: "session-ctx-select",
						label: "Select",
						section: "manage" as const,
						icon: "circle-check" as const,
						run: host.select,
					},
				]
			: []),
		{
			testId: "session-ctx-rename",
			label: "Rename",
			section: "manage",
			icon: "pencil",
			keys: sessionCommandKeys.rename,
			run: host.rename,
		},
		{
			testId: "session-ctx-fork",
			label: "Fork",
			section: "manage",
			icon: "git-fork",
			disabledReason: preparingReason(session),
			run: () => fork(session),
		},
		...forkInto(session),
		{
			testId: "session-ctx-copy-resume",
			label: "Copy resume command",
			shortLabel: "Copy resume",
			section: "manage",
			icon: "copy",
			run: () => {
				void copyResume(session);
			},
		},
		{
			testId: "session-ctx-delete",
			...stoppingCopy("Delete", session, "Delete…"),
			section: "danger",
			icon: "trash",
			danger: true,
			run: (returnFocus) => {
				void remove(session, returnFocus);
			},
		},
	);
	return sessionRef(session.id) ? pairedCommands(session.id, items) : items;
}
