// Each surface owns one committed query. Replacing its groups drops all
// outstanding callbacks together, but paging one source leaves siblings alone.
import type { Machine } from "../transport/environments.svelte.js";
import { failureLine } from "../transport/rpc-errors.js";
import type {
	ListArchivedSessionsResponse,
	ListDaemonSessionsResponse,
} from "../transport/ws-rpc.js";
import { rpc } from "../transport/ws-rpc-client.js";
import type { SessionInfo } from "../types.js";
import {
	localId,
	machineFor,
	machines,
	scopedRow,
	sessionRef,
} from "./environment-session.svelte.js";
import { projectState } from "./project-state.svelte.js";

type Query =
	| {
			kind: "search";
			query: string;
			limit: number;
			roots: boolean;
			includeArchived: boolean;
			scope?: string | null;
			load?: typeof rpc<"ListDaemonSessions">;
	  }
	| { kind: "archive"; load?: typeof rpc<"ListArchivedSessions"> };
type Response = ListDaemonSessionsResponse | ListArchivedSessionsResponse;

function searchPayload(
	query: Extract<Query, { kind: "search" }>,
	cursor: Response["nextCursor"],
) {
	return {
		roots: query.roots,
		limit: query.limit,
		...(query.query ? { search: query.query } : {}),
		...(query.includeArchived ? { includeArchived: true } : {}),
		...(query.scope ? { scope: localId(query.scope) } : {}),
		...(cursor && "updatedAt" in cursor ? { cursor } : {}),
	};
}
export class SearchGroup {
	rows = $state.raw<SessionInfo[]>([]);
	cursor = $state.raw<Response["nextCursor"]>(null);
	settledCounts = $state.raw<ListDaemonSessionsResponse["settledCounts"]>();
	unavailable = $state.raw<string[]>([]);
	private hasNext = $state(false);
	private removed = new Set<string>();
	loading = $state(false);
	error = $state<string>();
	private generation = 0;
	constructor(
		readonly machine: Machine | undefined,
		readonly query: Query,
	) {}
	get label() {
		return this.machine?.profile.name ?? "This machine";
	}
	get more() {
		return this.hasNext;
	}
	get available() {
		return !this.machine || this.machine.phase === "Online";
	}
	get hits() {
		if (!this.available) return [];
		const m = this.machine;
		return m
			? this.rows.map((row) => m.onlineRow(localId(row.id)) ?? row)
			: this.rows;
	}
	get failure() {
		return this.available ? this.error : "Offline";
	}
	cancel() {
		this.generation++;
		this.loading = false;
	}
	remove(id: string) {
		this.removed.add(id);
		this.rows = this.rows.filter((row) => row.id !== id);
	}
	apply(response: Response, replace: boolean) {
		const machine = this.machine;
		const previous = replace ? [] : this.rows;
		const merged = new Map(previous.map((row) => [row.id, row]));
		for (const raw of response.sessions) {
			const row = machine ? scopedRow(machine.profile, raw) : raw;
			if (!this.removed.has(row.id)) merged.set(row.id, row);
		}
		this.rows = Array.from(merged.values());
		this.cursor = response.nextCursor;
		this.hasNext = response.hasMore;
		this.settledCounts =
			"settledCounts" in response ? response.settledCounts : undefined;
		this.unavailable = response.availability
			.filter((p) => !p.available)
			.map((p) => p.projectSlug);
	}
	private list() {
		const { query, machine } = this;
		const cursor = this.cursor;
		if (query.kind === "archive")
			return (query.load ?? rpc)(
				"ListArchivedSessions",
				{
					limit: 50,
					...(cursor && "archivedAt" in cursor ? { cursor } : {}),
				},
				machine,
			);
		const request = searchPayload(query, cursor);
		if (machine) return rpc("ListDaemonSessions", request, machine);
		const projectSlug = projectState.projects[0]?.slug;
		return (query.load ?? rpc)("ListDaemonSessions", {
			...request,
			...(projectSlug ? { projectSlug } : {}),
		});
	}
	async fetch() {
		if (this.loading) return;
		const token = ++this.generation;
		this.loading = true;
		this.error = undefined;
		try {
			if (!this.available)
				throw new DOMException("Offline", "InvalidStateError");
			const response = await this.list();
			if (token === this.generation) this.apply(response, false);
		} catch (error) {
			if (token === this.generation)
				this.error = failureLine(error, "Search unavailable");
		} finally {
			if (token === this.generation) this.loading = false;
		}
	}
}

export class EnvironmentSearch {
	private sources = $state.raw<SearchGroup[]>([]);
	ready: Promise<void> = Promise.resolve();
	get groups() {
		return this.sources.filter(
			(g) => !g.machine || machines.get(g.machine.id) === g.machine,
		);
	}
	get local() {
		return this.sources.find((g) => !g.machine);
	}
	group(machine: Machine) {
		return this.sources.find((g) => g.machine === machine);
	}
	get hits() {
		return this.groups.flatMap((g) => g.hits);
	}
	get failures() {
		return this.groups.filter((g) => g.failure);
	}
	get loading() {
		return this.groups.some((g) => g.loading);
	}
	get hasMore() {
		return this.groups.some((g) => g.more && g.available && !g.error);
	}
	cancel() {
		for (const g of this.sources) g.cancel();
	}
	clear() {
		this.cancel();
		this.sources = [];
	}
	remove(id: string) {
		for (const g of this.sources) g.remove(id);
	}
	next() {
		return this.run(
			this.groups.filter((g) => g.more && g.available && !g.error),
		);
	}
	start(query: Query) {
		this.clear();
		const scope = query.kind === "search" ? query.scope : null;
		let targets: Array<Machine | undefined> = [undefined, ...machines.values()];
		if (scope) {
			const ref = sessionRef(scope);
			const machine = ref && machineFor(ref);
			targets = scope.startsWith("~") && !machine ? [] : [machine];
		}
		this.sources = targets.map((machine) => new SearchGroup(machine, query));
		this.ready = this.run(this.sources);
		return this.ready;
	}
	private async run(groups: SearchGroup[]) {
		await Promise.all(groups.map((source) => source.fetch()));
	}
	seed(response: ListDaemonSessionsResponse, replace: boolean) {
		if (!this.local)
			this.sources = [
				new SearchGroup(undefined, {
					kind: "search",
					query: "",
					roots: true,
					includeArchived: false,
					limit: 30,
				}),
			];
		this.local?.apply(response, replace);
	}
}
export const sidebarSearch = new EnvironmentSearch();
