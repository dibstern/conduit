import { Effect, Fiber, Stream } from "effect";
import { getRuntime, runTransportEffect } from "../transport/runtime.js";
import {
	applySessionChange,
	noteTransportDrop,
	sessionSubscription,
	setShellFeedStatus,
} from "../transport/session-subscription.svelte.js";
import { WsRpcClients } from "../transport/shared-client.js";
import { type FeedStatus, supervise } from "../transport/supervise.js";
import type { SessionInfo } from "../types.js";
import { flushPendingSeen } from "../utils/attention.js";
import { sidebarSearch } from "./environment-search.svelte.js";
import { sessionRef } from "./environment-session.svelte.js";
import { projectState } from "./project-state.svelte.js";
import {
	clockLead,
	getRemoteSessions,
	getRemoteSettledCount,
} from "./remote-sessions.svelte.js";
import { saveShell } from "./saved-shell.js";
import {
	clearSessionSearch,
	DAEMON_SESSION_PAGE_SIZE,
	getFilteredSessions,
	getSettledSessionCount,
	lastChangedAt,
	searchSessions,
	sessionState,
} from "./session.svelte.js";
import { getSessionScope } from "./session-scope.js";
import { accountSnapshotChangedListeners } from "./ws-listeners.js";

/** Paint the device's saved sidebar rows until the live snapshot lands. */
export { drawSavedShell } from "../transport/session-subscription.svelte.js";

type ProjectRef = string;
type SessionRow = SessionInfo;

export interface SearchQuery {
	readonly results: readonly SessionRow[];
	readonly hasMore: boolean;
	readonly loading: boolean;
	readonly ready: Promise<void>;
	loadMore(): Promise<void>;
	clear(): void;
}

export interface SessionListView {
	readonly rows: readonly SessionRow[];
	readonly settledCount: { readonly count: number; readonly exact: boolean };
	readonly settled: boolean;
	readonly status: FeedStatus;
	readonly staleSince: number | null;
	search(query: string): SearchQuery;
	loadMore(project: ProjectRef): Promise<void>;
}

// This store is imported while session.svelte.ts is still initializing.
export const browsePage = $state({ limit: 30 });

const searchQuery: SearchQuery = {
	get results() {
		return sessionState.searchResults ?? [];
	},
	get hasMore() {
		return sidebarSearch.hasMore;
	},
	get loading() {
		return sidebarSearch.loading;
	},
	get ready() {
		return sidebarSearch.ready;
	},
	loadMore: () => sidebarSearch.next(),
	clear: () => clearSessionSearch(),
};

// The count and list read the same array until its dependencies change.
const rows = $derived.by(() => {
	const local = getFilteredSessions();
	const remote = getRemoteSessions();
	if (remote.length === 0) return local;
	const all = [...local, ...remote];
	// Search keeps each computer's own order: hits page in independently, so one
	// combined order would shift rows already on screen.
	if (currentSearchQuery() !== null) return all;
	return all
		.map((row) => ({ row, changedAt: lastChangedAt(row) - clockLead(row.id) }))
		.sort((a, b) => b.changedAt - a.changedAt)
		.map(({ row }) => row);
});
const settledCount = $derived.by(() => {
	const remote = getRemoteSettledCount();
	if (sessionRef(getSessionScope() ?? "")) return remote;
	const local = getSettledSessionCount();
	return {
		count: local.count + remote.count,
		exact: local.exact && remote.exact,
	};
});

export const sessionList: SessionListView = {
	get rows() {
		return rows;
	},
	get settledCount() {
		return settledCount;
	},
	get settled() {
		return (
			sessionSubscription.settled && sessionSubscription.status._tag === "live"
		);
	},
	get status() {
		return sessionSubscription.status;
	},
	get staleSince() {
		const status = sessionSubscription.status;
		return status._tag === "failing" ? status.since : null;
	},
	search(query) {
		if (query.trim()) void searchSessions(query, true);
		else {
			clearSessionSearch();
			browsePage.limit = DAEMON_SESSION_PAGE_SIZE;
		}
		return searchQuery;
	},
	loadMore(_project) {
		if (browsePage.limit < rows.length)
			browsePage.limit += DAEMON_SESSION_PAGE_SIZE;
		return Promise.resolve();
	},
};

let followGeneration = 0;
let shellFiber: Fiber.Fiber<void, unknown> | null = null;
let shellSaveTimer: ReturnType<typeof setTimeout> | undefined;
let following = false;
accountSnapshotChangedListeners.add(({ firstList }) => {
	if (firstList || !following) return;
	stopFollowingSessionList();
	followSessionList();
});
const shellSynchronizedListeners = new Set<() => void>();

export function onShellSynchronized(fn: () => void): () => void {
	shellSynchronizedListeners.add(fn);
	return () => shellSynchronizedListeners.delete(fn);
}

async function stopShell(): Promise<void> {
	clearTimeout(shellSaveTimer);
	shellSaveTimer = undefined;
	const fiber = shellFiber;
	shellFiber = null;
	if (fiber) await runTransportEffect(Fiber.interrupt(fiber));
}

/** The sidebar follows the daemon-wide shell feed for the page's life (m379.5). */
export function followSessionList(): void {
	if (following) return;
	following = true;
	const generation = ++followGeneration;
	let synchronized = false;
	const save = () => {
		if (generation !== followGeneration) return;
		clearTimeout(shellSaveTimer);
		shellSaveTimer = undefined;
		if (synchronized) void saveShell([...sessionSubscription.rows.values()]);
	};
	void stopShell().then(async () => {
		const runtime = await getRuntime();
		if (generation !== followGeneration) return;
		const fiber = runtime.runFork(
			Effect.flatMap(WsRpcClients, (clients) =>
				Effect.flatMap(clients.forProject(""), ({ subscriptions }) =>
					Stream.runForEach(
						supervise(
							subscriptions.shell({
								onTransportDrop: () => {
									if (generation === followGeneration) noteTransportDrop();
								},
							}),
							(status) => {
								if (generation !== followGeneration) return;
								const previous = sessionSubscription.status;
								if (previous._tag === "failing" && status._tag !== "live") {
									if (status._tag === "failing")
										setShellFeedStatus({ ...status, since: previous.since });
									return;
								}
								setShellFeedStatus(status);
							},
						),
						(change) =>
							Effect.sync(() => {
								if (generation !== followGeneration) return;
								applySessionChange(change);
								if (change._tag === "projects") return;
								if (change._tag === "snapshot") {
									synchronized = false;
									clearTimeout(shellSaveTimer);
									shellSaveTimer = undefined;
								}
								if (change._tag === "synchronized") {
									synchronized = true;
									save();
									for (const { slug } of projectState.projects)
										flushPendingSeen(slug);
									for (const listener of shellSynchronizedListeners) listener();
									void refreshListedSessions();
								} else if (synchronized && shellSaveTimer === undefined) {
									shellSaveTimer = setTimeout(save, 3_000);
								}
							}),
					),
				),
			),
		);
		if (generation === followGeneration) shellFiber = fiber;
		else runtime.runFork(Fiber.interrupt(fiber));
	});
}

export function stopFollowingSessionList(): void {
	followGeneration++;
	void stopShell();
	following = false;
	setShellFeedStatus({ _tag: "cold" });
}

export function currentSearchQuery(): SearchQuery | null {
	return sidebarSearch.groups.length === 0 ? null : searchQuery;
}

/** Only paged search needs a fresh read; browse rows follow the shell feed. */
export function refreshListedSessions(): Promise<void> {
	return currentSearchQuery() === null
		? Promise.resolve()
		: sessionList.search(sessionState.searchQuery).ready;
}
