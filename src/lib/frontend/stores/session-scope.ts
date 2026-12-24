// The project the list is narrowed to, or null for all.
// The URL (`?p=<scope>`) holds the only copy. The chip, the `project:` token,
// browser back and a refresh all read it from there, which is what stops the
// chip and the typed text from ever disagreeing.

import {
	machineFor,
	machines,
	scopedId,
	sessionRef,
} from "./environment-session.svelte.js";
import { projectState } from "./project-state.svelte.js";
import {
	GROUP_PARAM,
	getCurrentSearchParams,
	navigate,
	routerState,
	SCOPE_PARAM,
	STATUS_PARAM,
} from "./router.svelte.js";

export type SessionStatusFilter = "needs-you" | "running" | "unread";
export type SessionGrouping = "status" | "project" | "time";

export function getSessionStatusFilter(): SessionStatusFilter | null {
	const value = getCurrentSearchParams().get(STATUS_PARAM);
	return value === "needs-you" || value === "running" || value === "unread"
		? value
		: null;
}

export function getSessionGrouping(): SessionGrouping {
	const value = getCurrentSearchParams().get(GROUP_PARAM);
	return value === "project" || value === "time" ? value : "status";
}

function setArrangementParam(key: string, value: string | null): void {
	const params = getCurrentSearchParams();
	if (value === null) params.delete(key);
	else params.set(key, value);
	const query = params.toString();
	navigate(query ? `${routerState.path}?${query}` : routerState.path);
}

export function setSessionStatusFilter(
	filter: SessionStatusFilter | null,
): void {
	setArrangementParam(STATUS_PARAM, filter);
}

export function setSessionGrouping(grouping: SessionGrouping): void {
	setArrangementParam(GROUP_PARAM, grouping === "status" ? null : grouping);
}

export function getSessionScope(): string | null {
	const scope = getCurrentSearchParams().get(SCOPE_PARAM);
	if (!scope) return null;
	const [, id, slug] = /^~([a-f0-9-]{36})~([^~]+)$/.exec(scope) ?? [];
	const machine = id && machines.get(id);
	return machine && slug ? scopedId(machine.profile, slug) : scope;
}

function projectLabel(slug: string) {
	return (
		projectState.projects.find((project) => project.slug === slug)?.title ||
		slug
	);
}
export function getSessionScopeLabel(scope: string | null): string {
	if (scope === null) return "All projects";
	const ref = sessionRef(scope);
	if (!ref) return projectLabel(scope);
	return `${machineFor(ref)?.profile.name ?? "Unavailable"} · ${ref.id}`;
}

/** Pushes a history entry, so browser back undoes a scope change. */
export function setSessionScope(scope: string | null): void {
	const ref = sessionRef(scope ?? "");
	setArrangementParam(
		SCOPE_PARAM,
		ref ? `~${ref.environmentId}~${ref.id}` : scope,
	);
}

const SCOPE_TOKEN = /(^|\s)project:(\S+)(\s|$)/i;

/**
 * Lifts a `project:<slug>` token naming a registered project out of the typed
 * text, so the caller can turn it into the chip. A token counts once a space
 * ends it, or on Enter (`submitted`). Until then it is still being typed, and
 * `project:con` must not scope the list to a project called "con" on the way
 * to "conduit". An unknown slug is left in the text, where it reads as the
 * title search it has become.
 */
export function takeScopeToken(
	text: string,
	slugs: readonly string[],
	submitted: boolean,
): { slug: string; text: string } | null {
	const match = SCOPE_TOKEN.exec(text);
	if (!match) return null;
	const [token, lead = "", typed = "", end = ""] = match;
	if (!end && !submitted) return null;
	const slug = slugs.find(
		(known) => known.toLowerCase() === typed.toLowerCase(),
	);
	if (slug === undefined) return null;
	const before = text.slice(0, match.index) + lead;
	const after = text.slice(match.index + token.length);
	return { slug, text: before + after };
}
