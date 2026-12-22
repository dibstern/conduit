import { sep } from "node:path";
import { Effect, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
	type SessionWorktreeOwnership,
	type SessionWorktreeOwnershipSnapshot,
	SessionWorktreeOwnershipSnapshotSchema,
} from "../../contracts/session-workspace.js";
import { SessionWorkspaceChangedPayloadSchema } from "../../contracts/stored-event.js";

const decodeJson = Schema.decodeUnknownResult(
	Schema.fromJsonString(Schema.Unknown),
);
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const decodeSnapshot = Schema.decodeUnknownResult(
	SessionWorktreeOwnershipSnapshotSchema,
);
const decodeWorkspaceChanged = Schema.decodeUnknownResult(
	SessionWorkspaceChangedPayloadSchema,
);

type Conflict = Extract<
	SessionWorktreeOwnershipSnapshot,
	{ _tag: "Conflict" }
>["reason"];

const parseJson = (data: string) => {
	const parsed = decodeJson(data);
	return Result.isSuccess(parsed) ? parsed.success : undefined;
};

/** A deletion marker's snapshot; a malformed one refuses ownership but keeps its string paths. */
const markerSnapshot = (data: string): SessionWorktreeOwnershipSnapshot => {
	const parsed = parseJson(data);
	const raw = isRecord(parsed) ? parsed["worktreeOwnership"] : undefined;
	const decoded = decodeSnapshot(raw);
	if (Result.isSuccess(decoded)) return decoded.success;
	const paths =
		isRecord(raw) && Array.isArray(raw["discoveryPaths"])
			? raw["discoveryPaths"]
			: [];
	return {
		_tag: "Conflict",
		reason: "malformed",
		discoveryPaths: [
			...new Set(
				paths.filter((path): path is string => typeof path === "string"),
			),
		],
	};
};

/** A Conduit launch's mapped checkouts, even when the rest of its payload is malformed. */
const launchedPaths = (raw: unknown): string[] =>
	isRecord(raw) &&
	(raw["cause"] === "launch" || raw["cause"] === "new-worktree") &&
	raw["origin"] === "conduit" &&
	isRecord(raw["worktrees"])
		? Object.values(raw["worktrees"]).filter(
				(path): path is string => typeof path === "string",
			)
		: [];

const sameCheckout = (
	previous: SessionWorktreeOwnership,
	owned: SessionWorktreeOwnership,
) => previous.folder === owned.folder && previous.head === owned.head;

/** A rename must follow a known checkout; a relaunch may not move one. */
const ownershipConflict = (
	cause: string,
	previous: SessionWorktreeOwnership | undefined,
	owned: SessionWorktreeOwnership,
): Conflict | undefined => {
	if (cause === "branch-rename")
		return previous && sameCheckout(previous, owned)
			? undefined
			: "branch-rename";
	return previous &&
		!(sameCheckout(previous, owned) && previous.branchName === owned.branchName)
		? "launch"
		: undefined;
};

/** Ownership folded from a session's launches and branch renames, in order. */
class OwnershipFold {
	readonly discoveryPaths = new Set<string>();
	readonly ownership = new Map<string, SessionWorktreeOwnership>();
	readonly legacy = new Map<string, string>();
	modern = false;
	conflict: Conflict | undefined;

	apply(data: string): void {
		const raw = parseJson(data);
		for (const path of launchedPaths(raw)) this.discoveryPaths.add(path);
		const decoded = decodeWorkspaceChanged(raw);
		if (Result.isFailure(decoded)) {
			this.conflict = "malformed";
			return;
		}
		const { cause, ownership, worktrees } = decoded.success;
		if (ownership === undefined) {
			for (const [folder, path] of Object.entries(worktrees))
				this.legacy.set(folder, path);
			return;
		}
		this.modern = true;
		for (const owned of ownership) {
			this.conflict ??= ownershipConflict(
				cause,
				this.ownership.get(owned.path),
				owned,
			);
			this.ownership.set(owned.path, owned);
		}
	}

	snapshot(): SessionWorktreeOwnershipSnapshot {
		const discoveryPaths = [...this.discoveryPaths];
		if (this.conflict)
			return { _tag: "Conflict", reason: this.conflict, discoveryPaths };
		return this.modern
			? {
					_tag: "Owned",
					ownership: [...this.ownership.values()],
					discoveryPaths,
				}
			: {
					_tag: "Legacy",
					worktrees: Object.fromEntries(this.legacy),
					discoveryPaths,
				};
	}
}

/** The latest own snapshot is authoritative, including empty ownership and refusal. */
export const readSessionWorktreeOwnershipSnapshot = (
	projectId: string,
	sessionId: string,
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [marker] = yield* sql<{ data: string }>`SELECT data FROM events
			WHERE project_id = ${projectId} AND session_id = ${sessionId} AND type = 'session.deleted'
				AND CASE WHEN json_valid(data) THEN json_extract(data, '$.sessionId') = session_id ELSE 0 END
				AND json_type(data, '$.worktreeOwnership') IS NOT NULL
			ORDER BY sequence DESC LIMIT 1`;
		if (marker) return markerSnapshot(marker.data);
		const events = yield* sql<{ data: string }>`SELECT data FROM events
			WHERE project_id = ${projectId} AND session_id = ${sessionId} AND type = 'session.workspace_changed'
				AND (CASE WHEN json_valid(data) THEN
					(json_extract(data, '$.cause') IN ('launch', 'new-worktree') AND json_extract(data, '$.origin') = 'conduit')
					OR json_extract(data, '$.cause') = 'branch-rename' ELSE 1 END)
			ORDER BY sequence`;
		if (events.length === 0) return undefined;
		const fold = new OwnershipFold();
		for (const { data } of events) fold.apply(data);
		return fold.snapshot();
	});

/** Shared discovery relation; paths never authorize removal. Bind the project id once. */
export const WORKTREE_CLEANUP_PATHS_SQL = `
	WITH worktree_events AS (
		SELECT session_id, type, CASE WHEN json_valid(data) THEN data ELSE '{}' END AS data, sequence FROM events
		WHERE project_id = ? AND type IN ('session.workspace_changed', 'session.deleted',
			'session.workspace_reserved', 'session.launch_reserved')
	)
	SELECT DISTINCT events.session_id, mapping.value AS path
	FROM worktree_events AS events, json_each(events.data, '$.worktrees') AS mapping
	WHERE events.type = 'session.workspace_changed'
		AND json_extract(events.data, '$.cause') IN ('launch', 'new-worktree')
		AND json_extract(events.data, '$.origin') = 'conduit' AND mapping.type = 'text'
	UNION
	SELECT events.session_id, mapping.value AS path
	FROM worktree_events AS events, json_each(events.data, '$.worktreeOwnership.discoveryPaths') AS mapping
	WHERE events.type = 'session.deleted' AND json_extract(events.data, '$.sessionId') = events.session_id
		AND mapping.type = 'text'
	UNION
	SELECT events.session_id, json_extract(mapping.value, '$.path') AS path
	FROM worktree_events AS events, json_each(events.data, '$.intent.worktree.checkouts') AS mapping
	WHERE events.type IN ('session.workspace_reserved', 'session.launch_reserved')
		AND json_type(mapping.value, '$.path') = 'text'`;

/**
 * Matches `reserved`, a Workspace Intent that may have made something outside the store and was
 * neither recorded by its own ready commit nor undone. A closure, rename or other move meanwhile
 * finishes nothing; a stored move without a cause predates them and does. Stored
 * `session.launch_reserved` count.
 */
export const UNFINISHED_WORKSPACE_INTENT_SQL = `
	reserved.type IN ('session.workspace_reserved', 'session.launch_reserved')
	AND json_extract(reserved.data, '$.intent.kind') IN ('scratch', 'new-worktree')
	AND NOT EXISTS (SELECT 1 FROM events later
		WHERE later.session_id = reserved.session_id AND later.sequence > reserved.sequence
			AND (later.type = 'session.workspace_undone'
				OR (later.type = 'session.workspace_changed'
					AND CASE WHEN json_valid(later.data)
						THEN coalesce(json_extract(later.data, '$.cause') IN ('launch', 'new-worktree'), 1)
						ELSE 1 END)))`;

/** A claim is live while a folder still maps into its checkout; a closure or a move away retires it. */
export const liveOwnership = (
	ownership: readonly SessionWorktreeOwnership[],
	directories: readonly string[],
) =>
	ownership.filter((owned) =>
		directories.some(
			(directory) =>
				directory === owned.path || directory.startsWith(`${owned.path}${sep}`),
		),
	);

// Several project folders can share one checkout and its single ownership row.
export const recordedOwnershipForFolder = (
	ownership: readonly SessionWorktreeOwnership[],
	folder: string,
	directory: string,
) =>
	ownership.find(
		(owned) =>
			owned.folder === folder ||
			directory === owned.path ||
			directory.startsWith(`${owned.path}${sep}`),
	);
