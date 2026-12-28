// Routes: /auth, /setup, / (session list), /draft/:draftId, /s/:sessionId.

import {
	localId,
	machines,
	scopedId,
	sessionRef,
} from "./environment-session.svelte.js";

export const ENVIRONMENT_PARAM = "env";
export function routeMachine() {
	const env = getCurrentSearchParams().get(ENVIRONMENT_PARAM);
	return env === null ? undefined : machines.get(env);
}
export function unavailableEnvironment() {
	const env = getCurrentSearchParams().get(ENVIRONMENT_PARAM);
	if (env === null) return;
	const machine = machines.get(env);
	if (!machine) return "Pair this machine to open this link.";
	if (machine.phase !== "Online")
		return `${machine.profile.name} · ${machine.phase}`;
	return undefined;
}
function routeId(id: string) {
	const machine = routeMachine();
	return machine ? scopedId(machine.profile, id) : id;
}
export type Route =
	| { page: "auth" }
	| { page: "setup" }
	| { page: "chat"; sessionId?: string; draft?: true; draftId?: string };

export interface RouteTransition {
	from: string;
	to: string;
	timestamp: number;
}

const MAX_TRANSITION_LOG = 50;

/** Split a path into its pathname and raw search string, discarding the hash. */
function splitPath(path: string): { pathname: string; search: string } {
	const hashIndex = path.indexOf("#");
	const pathWithoutHash = hashIndex === -1 ? path : path.slice(0, hashIndex);
	const queryIndex = pathWithoutHash.indexOf("?");
	if (queryIndex === -1) {
		return { pathname: pathWithoutHash, search: "" };
	}

	const pathname = pathWithoutHash.slice(0, queryIndex);
	const query = pathWithoutHash.slice(queryIndex + 1);
	return { pathname, search: query ? `?${query}` : "" };
}

/** The sidebar's project scope (`?p=<scope>`). Read and written through
 *  stores/session-scope.ts; declared here because navigation has to carry it. */
export const SCOPE_PARAM = "p";
/** The project a draft will be created in; separate from the list scope. */
export const DRAFT_PROJECT_PARAM = "project";
export const STATUS_PARAM = "status";
export const GROUP_PARAM = "group";
/** The Diff pane's selection: its scope (`?diff=`) and the file it was last
 *  asked to reveal. Read and written through stores/diff-selection.ts; declared
 *  here because arriving at a session reads it to choose the pane. */
export const DIFF_SCOPE_PARAM = "diff";
export const DIFF_PATH_PARAM = "diffPath";
export const DIFF_FOLDER_PARAM = "diffFolder";
export const DIFF_REVEAL_PARAM = "diffReveal";

/**
 * Keeps sidebar list parameters across a move to another page that names no query of its
 * own. Every session switch, new session and project hop navigates to a bare
 * path, and on desktop the list stays on screen through all of them: dropping
 * these there would silently change the list the user just arranged. A
 * same-page navigation is taken literally, which is how clearing a parameter
 * works.
 */
function carryScope(pathname: string, search: string): string {
	if (
		search ||
		pathname === routerState.path ||
		getCurrentSearchParams().has(ENVIRONMENT_PARAM)
	)
		return search;
	const current = new URLSearchParams(routerState.search);
	const carried = new URLSearchParams();
	for (const key of [SCOPE_PARAM, STATUS_PARAM, GROUP_PARAM]) {
		const value = current.get(key);
		if (value) carried.set(key, value);
	}
	return carried.size ? `?${carried}` : "";
}

// Transition log (dev-mode route debugging)
// Records {from, to, timestamp} for each route change so developers can
// trace "how did I end up on this page?" in the browser console.

const transitionLog: RouteTransition[] = [];

/** Starting a new Draft always allocates an independent key. */
export function getNewDraftId(): string {
	return crypto.randomUUID();
}

function recordTransition(from: string, to: string): void {
	transitionLog.push({ from, to, timestamp: Date.now() });
	if (transitionLog.length > MAX_TRANSITION_LOG) {
		transitionLog.shift();
	}
}

/** Return a copy of the transition log. */
export function getTransitionLog(): RouteTransition[] {
	return transitionLog.slice();
}

/** Clear all recorded transitions. */
export function clearTransitionLog(): void {
	transitionLog.length = 0;
}

export const routerState = $state({
	path: typeof window !== "undefined" ? window.location.pathname : "/",
	search: typeof window !== "undefined" ? window.location.search : "",
	sessionNotFound: false,
});

// These compute from routerState.path on each call.
// Components should wrap in $derived() for reactive caching:
//   const route = $derived(getCurrentRoute());

/** Parse current pathname into a typed Route. */
export function getCurrentRoute(): Route {
	const path = routerState.path;

	if (/^\/auth\/?$/.test(path)) {
		return { page: "auth" };
	}
	if (path === "/setup" || path === "/setup/") {
		return { page: "setup" };
	}

	if (unavailableEnvironment()) return { page: "chat" };
	// A draft is a session that does not exist yet: created on first send.
	if (path === "/new" || path === "/new/") {
		return { page: "chat", draft: true };
	}
	const draftMatch = path.match(/^\/draft\/([^/]+)\/?$/);
	if (draftMatch?.[1]) {
		return { page: "chat", draft: true, draftId: routeId(draftMatch[1]) };
	}

	// Legacy session links remain readable until App normalizes the address.
	const sessionMatch = path.match(/^(?:\/p\/[^/]+)?\/s\/([^/]+)\/?$/);
	if (sessionMatch) {
		const sessionId = sessionMatch[1];
		if (sessionId === undefined) return { page: "chat" };
		return {
			page: "chat",
			sessionId: routeId(sessionId),
		};
	}

	return { page: "chat" };
}

/** Replace old bookmarks and unknown paths without adding a history entry. */
export function normalizeRoute(): void {
	const path = routerState.path;
	const params = getCurrentSearchParams();
	const retiredScope = params.get(SCOPE_PARAM)?.startsWith("/group/");
	if (retiredScope) params.delete(SCOPE_PARAM);
	const search = retiredScope
		? params.size
			? `?${params}`
			: ""
		: routerState.search;
	if (path === "/new" || path === "/new/") {
		replaceRoute(`/draft/${getNewDraftId()}${search || "?"}`);
		return;
	}
	const legacySession = path.match(/^\/p\/[^/]+\/s\/([^/]+)\/?$/);
	if (legacySession) {
		replaceRoute(`/s/${legacySession[1]}${search || "?"}`);
		return;
	}
	const legacyProject = path.match(/^\/p\/([^/]+)\/?$/);
	if (legacyProject?.[1]) {
		params.set(SCOPE_PARAM, legacyProject[1]);
		replaceRoute(`/?${params}`);
		return;
	}
	if (!/^\/(?:(?:s|draft)\/[^/]+\/?|auth\/?|setup\/?)?$/.test(path)) {
		replaceRoute(`/${search || "?"}`);
	} else if (search !== routerState.search) {
		replaceRoute(`${path}${search || "?"}`);
	}
}

/** Get the current session ID from the URL (null if not present). */
export function getCurrentSessionId(): string | null {
	const route = getCurrentRoute();
	return route.page === "chat" ? (route.sessionId ?? null) : null;
}

/** Get the current URL search parameters. */
export function getCurrentSearchParams(): URLSearchParams {
	return new URLSearchParams(routerState.search);
}

/**
 * Get the href for a session link (for use in `<a>` elements).
 * Session addresses are independent of their owning project.
 */
export function getSessionHref(sessionId: string): string {
	const ref = sessionRef(sessionId);
	if (!ref) return `/s/${sessionId}`;
	const params = new URLSearchParams({ env: ref.environmentId });
	const current = getCurrentSearchParams();
	if (
		current.get(ENVIRONMENT_PARAM) === ref.environmentId &&
		current.has(SCOPE_PARAM)
	)
		params.set(SCOPE_PARAM, current.get(SCOPE_PARAM) ?? "");
	return `/s/${ref.id}?${params}`;
}

export function getDraftHref(draftId: string, projectSlug: string): string {
	const params = getCurrentSearchParams();
	const ref = sessionRef(projectSlug);
	if (ref) params.set(ENVIRONMENT_PARAM, ref.environmentId);
	else params.delete(ENVIRONMENT_PARAM);
	params.set(DRAFT_PROJECT_PARAM, localId(projectSlug));
	return `/draft/${encodeURIComponent(localId(draftId))}?${params}`;
}

/** Whether this history entry was pushed from the app's session-list route. */
export function previousHistoryEntryIsSessionList(): boolean {
	if (typeof window === "undefined") return false;
	const state: unknown = window.history.state;
	return (
		typeof state === "object" &&
		state !== null &&
		"conduitFrom" in state &&
		state.conduitFrom === "/"
	);
}

/** Shared transition logic for navigate/replaceRoute. */
function applyRoute(
	path: string,
	historyMethod: "pushState" | "replaceState",
): void {
	const { pathname, search: requestedSearch } = splitPath(path);
	const search = path.split("#", 1)[0]?.includes("?")
		? requestedSearch
		: carryScope(pathname, requestedSearch);
	if (pathname === routerState.path && search === routerState.search) return;
	const from = routerState.path + routerState.search;
	const to = pathname + search;
	// A push records the page it left so SessionBar back can use history.back();
	// a replace keeps that record.
	const state: unknown =
		historyMethod === "pushState"
			? { conduitFrom: routerState.path }
			: window.history.state;
	window.history[historyMethod](state, "", to);
	routerState.path = pathname;
	routerState.search = search;
	recordTransition(from, to);
}

/** Navigate to a new path using pushState. */
export function navigate(path: string): void {
	applyRoute(path, "pushState");
}

/** Replace current path without adding to history. */
export function replaceRoute(path: string): void {
	applyRoute(path, "replaceState");
}

if (typeof window !== "undefined") {
	window.addEventListener("popstate", () => {
		routerState.path = window.location.pathname;
		routerState.search = window.location.search;
	});
}
