// Every session the server has told us about, and the one door changes come
// through. The session store is a view over this; it holds no copy of its own.
//
// The split against `subscription-state.ts` is deliberate: the applier is pure
// and Svelte-free so it can be driven as a function (ni8.5 T-14), and this
// module is the imperative half that reassigns reactive state — the shape the
// notification reducer established.

import type { Stream } from "effect";
import {
	applyListedRoots,
	keepListedRoots,
	type ListedRoots,
} from "../../root-tasks.js";
import {
	clearSessionChatState,
	followSessionTurn,
} from "../stores/chat.svelte.js";
import { followSessionModelSettings } from "../stores/discovery.svelte.js";
import { followSessionResumes } from "../stores/handoff-review.svelte.js";
import { applyShellProjects } from "../stores/project.svelte.js";
import type { SavedShell } from "../stores/saved-shell.js";
import {
	leaveDeletedSession,
	sessionState,
	settleReadMarks,
} from "../stores/session.svelte.js";
import { deleteTurn } from "../stores/turn.svelte.js";
import type { SessionInfo } from "../types.js";
import type { WsRpcSubscriptions } from "./shared-client.js";
import {
	type Change,
	emptySubscription,
	reduce,
	type SubscriptionState,
} from "./subscription-state.js";
import type { FeedStatus } from "./supervise.js";

/**
 * One thing `subscriptions.shell()` delivers, typed off the subscription
 * itself rather than restated.
 */
export type ShellEnvelope = Stream.Success<
	ReturnType<WsRpcSubscriptions["shell"]>
>;

const identify = (session: SessionInfo): string => session.id;

// `$state.raw`, not `$state`: the applier replaces the state whole and never
// mutates it, so a deep proxy would cost work to track writes that cannot
// happen.
let applied = $state.raw<SubscriptionState<SessionInfo>>(emptySubscription());
let roots = $state.raw<ListedRoots>(new Map());
let savedShell = $state.raw<ReadonlyMap<string, SessionInfo> | null>(null);

/** Provisional rows only: no versions, synchronization or live row side effects. */
export function drawSavedShell(record: SavedShell): void {
	if (
		applied.floor !== undefined ||
		applied.versions.size > 0 ||
		applied.settled
	)
		return;
	savedShell = new Map(record.rows.map((row) => [row.id, row]));
}

let feedStatus = $state<FeedStatus>({ _tag: "cold" });
let transportFailureSince = $state<number | null>(null);

export function setShellFeedStatus(status: FeedStatus): void {
	feedStatus = status;
	if (status._tag === "cold") transportFailureSince = null;
}

export function noteTransportDrop(): void {
	transportFailureSince ??= Date.now();
}

/** Settled reactive state. Envelope vocabulary does not travel past here. */
export const sessionSubscription = {
	/** Confirmed rows only; saved shell rows never place a session. */
	get liveRows(): ReadonlyMap<string, SessionInfo> {
		return applied.rows;
	},
	/** Live rows, or the device's provisional rows before the first snapshot. */
	get rows(): ReadonlyMap<string, SessionInfo> {
		return savedShell ?? applied.rows;
	},
	/** What the list last said of each listed root's tasks. */
	get roots(): ListedRoots {
		return roots;
	},
	/** Whether the server has said we hold everything. ni8.5.20/T-11 keys the
	 *  switching state off this. */
	get settled(): boolean {
		return applied.settled;
	},
	get status(): FeedStatus {
		return transportFailureSince === null
			? feedStatus
			: {
					_tag: "failing",
					since: transportFailureSince,
					lastError: "Connection lost",
				};
	},
};

/** The rows a change brings. */
const arrivals = (change: Change<SessionInfo>): readonly SessionInfo[] =>
	change._tag === "snapshot"
		? change.rows
		: change._tag === "upsert"
			? [change.item]
			: [];

/**
 * Apply one change to the session map. The only writer.
 *
 * Project and root frames carry no version and leave the row cursor alone.
 */
export function applySessionChange(change: ShellEnvelope): void {
	if (change._tag === "projects") {
		applyShellProjects(change);
		return;
	}
	if (change._tag === "roots") {
		roots = applyListedRoots(roots, change.roots);
		return;
	}
	if (change._tag === "synchronized") transportFailureSince = null;
	const next = reduce(applied, change, identify);
	if (next === applied) return;
	// An archived root or one that gained a parent only leaves the list; one that is gone, or a
	// child that is, comes marked deleted, live or on catch-up.
	if (change._tag === "remove" && change.deleted === true) {
		deleteTurn(change.id);
		leaveDeletedSession(change);
		clearSessionChatState(change.id);
	}
	// Snapshot omissions can be archives. Only an explicit deletion may clear
	// chat state; the independent family subscription still owns open sessions.
	for (const row of arrivals(change)) {
		const previous = applied.rows.get(row.id);
		// The viewed session's model settings follow its row, so a switch made in
		// another tab, or by the provider, lands in this tab's pickers.
		if (row.id === sessionState.currentId)
			followSessionModelSettings(row, previous);
		followSessionTurn(row.id, row, previous);
		followSessionResumes(row, previous);
	}
	applied = next;
	roots = keepListedRoots(roots, (id) => next.rows.has(id));
	savedShell = null;
	settleReadMarks(next.rows);
}

/** Clear the daemon shell when resetting the browser's session state. */
export function resetSessionSubscription(): void {
	applied = emptySubscription();
	roots = new Map();
	savedShell = null;
	feedStatus = { _tag: "cold" };
	transportFailureSince = null;
}
