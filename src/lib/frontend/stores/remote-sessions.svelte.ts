// Sessions on paired computers, as the sidebar lists them beside this
// server's own.
import type { Machine } from "../transport/environments.svelte.js";
import type { SessionInfo } from "../types.js";
import { clock } from "./clock.svelte.js";
import {
	type SearchGroup,
	sidebarSearch,
} from "./environment-search.svelte.js";
import {
	allowsTool,
	computerName,
	localId,
	machineFor,
	machines,
	scopedRow,
	sessionRef,
} from "./environment-session.svelte.js";
import {
	inSettledGroup,
	sessionMatchesStatus,
	sessionState,
	withReadMark,
} from "./session.svelte.js";
import { getSessionScope, getSessionStatusFilter } from "./session-scope.js";

export interface SessionComputer {
	readonly id: string;
	readonly name: string;
	/** Its address, which tells two computers with the same name apart. */
	readonly host: string;
	/** Offline rows are the last ones this browser received. */
	readonly access: "interactive" | "read-only" | "offline";
}

const machineOf = (id: string) => {
	const ref = sessionRef(id);
	return ref && machineFor(ref);
};

/** The paired computer a session runs on, or undefined for this server. */
export function sessionComputer(id: string): SessionComputer | undefined {
	const machine = machineOf(id);
	if (!machine) return;
	return {
		id: machine.id,
		name: computerName(machine),
		host: new URL(machine.profile.origin).host,
		access:
			machine.phase !== "Online"
				? "offline"
				: allowsTool(id, "interactive")
					? "interactive"
					: "read-only",
	};
}

/** How far a session's clock runs ahead of this server's, in milliseconds. */
export function clockLead(id: string): number {
	const machine = machineOf(id);
	return machine ? machine.clock.offset - clock.offset : 0;
}

export function machinesInScope(): Machine[] {
	const scope = getSessionScope();
	if (scope === null) return [...machines.values()];
	const machine = machineOf(scope);
	return machine ? [machine] : [];
}

function sessionsOn(machine: Machine): SessionInfo[] {
	const scope = getSessionScope();
	const page = sidebarSearch.group(machine);
	const query = sessionState.searchQuery.toLowerCase().trim();
	const rows = page
		? // An unarchived hit missing from the feed was hidden or removed since.
			page.hits.filter(
				(row) =>
					row.archivedAt !== undefined || machine.rows.has(localId(row.id)),
			)
		: Array.from(machine.rows.values(), (row) =>
				scopedRow(machine.profile, row),
			).filter((row) => row.title.toLowerCase().includes(query));
	return rows
		.filter(
			(row) => !row.parentID && (scope === null || row.projectSlug === scope),
		)
		.map(withReadMark);
}

/** Root sessions on every paired computer in scope, one computer after another. */
export function getRemoteSessions(): SessionInfo[] {
	return machinesInScope().flatMap(sessionsOn);
}

/** A computer's own total for a paged search, which only counts every status. */
function searchedTotal(page: SearchGroup): number | undefined {
	if (!page.available || getSessionStatusFilter() !== null) return;
	const scope = getSessionScope();
	return page.settledCounts
		?.filter((entry) => !scope || entry.projectSlug === localId(scope))
		.reduce((sum, entry) => sum + entry.count, 0);
}

function settledOn(machine: Machine): { count: number; exact: boolean } {
	const page = sidebarSearch.group(machine);
	const total = page && searchedTotal(page);
	if (total !== undefined) return { count: total, exact: true };
	const status = getSessionStatusFilter();
	return {
		count: sessionsOn(machine).filter(
			(row) =>
				inSettledGroup(row) &&
				(status === null || sessionMatchesStatus(row, status)),
		).length,
		exact: !page?.more && !page?.failure,
	};
}

export function getRemoteSettledCount(): { count: number; exact: boolean } {
	const counts = machinesInScope().map(settledOn);
	return {
		count: counts.reduce((sum, { count }) => sum + count, 0),
		exact: counts.every(({ exact }) => exact),
	};
}
