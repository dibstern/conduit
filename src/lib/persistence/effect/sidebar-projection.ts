// Upkeep of the sidebar table (conduit-test-y7eo.2). The session and approval
// projectors name the sessions whose families they may have changed, and the
// projection runner and the commit seam's direct stamps call `refreshSidebar`
// once per transaction with all of them. Each family is found through the
// stored `root_id`, so a refresh reads the touched families and nothing else,
// once: its cost is the family's size, not that times the commit's events.

import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { sessionRunOwnersQuery } from "../../provider/session-run-settlement.js";
import type {
	PendingApprovalCountRow,
	SessionRow,
} from "../read-model-types.js";
import {
	changeSidebarRow,
	type SidebarRow,
	SidebarRowSchema,
} from "../sidebar-row.js";
import {
	pendingApprovalCountsByType,
	sessionRowsToSessionInfoList,
} from "./read-query-effect.js";

const decodeRow = Schema.decodeUnknownSync(
	Schema.fromJsonString(SidebarRowSchema),
);
const encodeRow = Schema.encodeSync(Schema.fromJsonString(SidebarRowSchema));

/** What a family member contributes to its root's row. */
export type FamilyMember = Pick<
	SessionRow,
	"id" | "parent_id" | "side_thread" | "unread" | "status" | "project_id"
>;

/**
 * Recompute the sidebar rows of the families `sessionIds` belong to, and of
 * any of them that held a row before this write: a session deleted, or a root
 * that gained a parent, names the family it left. A candidate that is not a
 * top-level session now leaves a tombstone, its row with no content at this
 * version, so a device resuming from before sees it go (conduit-test-y7eo.3).
 * A named session that no longer exists, child or root, leaves one at this
 * version, which reads as deleted while it stays gone. Rows that did not
 * visibly change are left as they are.
 */
export const refreshSidebar = (
	sessionIds: readonly string[],
	version: number,
	projectIds?: readonly string[],
): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		if (sessionIds.length === 0) return false;
		const sql = yield* SqlClient.SqlClient;
		const ids = JSON.stringify(sessionIds);
		const tombstones = yield* sql`
			INSERT INTO session_sidebar (session_id, version, last_activity, row)
			SELECT value, ${version}, 0, NULL FROM json_each(${ids})
			WHERE value NOT IN (SELECT id FROM sessions)
			ON CONFLICT (session_id) DO UPDATE SET
				version = excluded.version, row = NULL
			RETURNING session_id`;
		let writtenRows = tombstones.length;
		const candidates = yield* sql<{ root_id: string }>`
			SELECT root_id FROM sessions
			WHERE id IN (SELECT value FROM json_each(${ids}))
			AND root_id IS NOT NULL
			UNION SELECT value FROM json_each(${ids})`;
		const roots = JSON.stringify(candidates.map((row) => row.root_id));
		const [top, family, approvals, stored] = yield* readFamilies(
			sql,
			roots,
			projectIds,
		);
		const next = sidebarRows(top, family, approvals, version, projectIds);
		const hasRunOwnership = yield* runOwnershipExists(sql, top);
		const storedRows = new Map(
			stored.map((row) => [row.session_id, decodeRow(row.row)]),
		);
		for (const { root_id: rootId } of candidates) {
			const projected = next.get(rootId);
			if (projected === undefined) {
				if (storedRows.has(rootId)) {
					const cleared = yield* sql`
						UPDATE session_sidebar SET row = NULL, version = ${version}
						WHERE session_id = ${rootId} RETURNING session_id`;
					writtenRows += cleared.length;
				}
				continue;
			}
			const root = top.find(({ id }) => id === rootId);
			const row = hasRunOwnership
				? yield* withRetainedSteers(sql, root, projected)
				: projected;
			if (changeSidebarRow(storedRows.get(rootId), row).changed)
				writtenRows += (yield* storeRow(sql, rootId, row, root?.project_id))
					.length;
		}
		return writtenRows > 0;
	});

/** Whole rows for the roots alone; the rest of the family only rolls up. */
const readFamilies = (
	sql: SqlClient.SqlClient,
	roots: string,
	projectIds: readonly string[] | undefined,
) =>
	Effect.all([
		sql<SessionRow>`
			SELECT * FROM sessions
			WHERE id IN (SELECT value FROM json_each(${roots}))
			AND parent_id IS NULL`,
		// Early migrations run this before sessions.project_id exists.
		sql<FamilyMember>`
			SELECT id, parent_id, side_thread, unread, status
			${projectIds === undefined ? sql.literal("") : sql`, project_id`} FROM sessions
			WHERE root_id IN (SELECT value FROM json_each(${roots}))`,
		sql<PendingApprovalCountRow>`
			SELECT a.session_id, a.type, COUNT(*) AS pending_count
			FROM pending_approvals a JOIN sessions s ON s.id = a.session_id
			WHERE a.status = 'pending'
			AND (a.type <> 'question' OR COALESCE(json_extract(a.details, '$.delivery'), '') <> 'async')
			AND s.root_id IN (SELECT value FROM json_each(${roots}))
			${projectIds === undefined ? sql.literal("") : sql`AND s.project_id IN ${sql.in(projectIds)}`}
			GROUP BY a.session_id, a.type`,
		sql<{ session_id: string; row: string }>`
			SELECT session_id, row FROM session_sidebar
			WHERE session_id IN (SELECT value FROM json_each(${roots}))
			AND row IS NOT NULL`,
	]);

/** Migration backfills also refresh rows before run ownership exists. */
const runOwnershipExists = (
	sql: SqlClient.SqlClient,
	top: readonly SessionRow[],
) =>
	top.some((root) => root.status !== "idle")
		? sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'provider_runs'`.pipe(
				Effect.map((rows) => rows.length > 0),
			)
		: Effect.succeed(false);

/**
 * The stored row's session status holds no busy (8.1, 2734: the view says it at read time), so
 * the projected row's own status gates the retained-steer read.
 */
const withRetainedSteers = (
	sql: SqlClient.SqlClient,
	root: SessionRow | undefined,
	row: SidebarRow,
) =>
	Effect.gen(function* () {
		if (root === undefined || root.status === "idle") return row;
		const stop = yield* sessionRunOwnersQuery(sql, root.id, {
			confirmedStop: true,
			excludeRetainedSteers: true,
		});
		return stop.owners.length === 0 && stop.retainedSteers
			? { ...row, onlyRetainedSteers: true }
			: row;
	});

/** Migration 0039 also uses this upkeep before project_id exists. */
const storeRow = (
	sql: SqlClient.SqlClient,
	rootId: string,
	row: SidebarRow,
	projectId: string | null | undefined,
) => {
	const project =
		projectId === undefined
			? {
					column: sql.literal(""),
					value: sql.literal(""),
					update: sql.literal(""),
				}
			: {
					column: sql`, project_id`,
					value: sql`, ${projectId}`,
					update: sql`, project_id = excluded.project_id`,
				};
	return sql`
		INSERT INTO session_sidebar (session_id, version, last_activity, row ${project.column})
		VALUES (${rootId}, ${row.version}, ${row.lastActivity}, ${encodeRow(row)} ${project.value})
		ON CONFLICT (session_id) DO UPDATE SET
			version = excluded.version,
			last_activity = excluded.last_activity,
			row = excluded.row ${project.update} RETURNING session_id`;
};

/** Reapply registration filtering after imports may have rebuilt whole families. */
export const refreshCrossProjectSidebar = (projectIds: readonly string[]) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql.withTransaction(
			Effect.gen(function* () {
				const roots = yield* sql<{
					id: string;
				}>`SELECT DISTINCT root.id FROM sessions root
					JOIN sessions member ON member.root_id = root.id
					WHERE root.parent_id IS NULL AND root.project_id IN ${sql.in(projectIds)}
					AND member.project_id IS NOT root.project_id`;
				if (roots.length === 0) return;
				const [counter] = yield* sql<{
					value: number;
				}>`SELECT value FROM read_model_counter WHERE id = 1`;
				const version = (counter?.value ?? 0) + 1;
				yield* refreshSidebar(
					roots.map(({ id }) => id),
					version,
					projectIds,
				);
				// An unchanged restart must not move the durable read frontier.
				yield* sql`UPDATE read_model_counter SET value = ${version} WHERE id = 1
					AND EXISTS (SELECT 1 FROM session_sidebar WHERE version = ${version})`;
			}),
		);
	});

/**
 * Store the top-level parent of a session whose parent was just written, for
 * it and everything beneath it. Returns the sessions whose families the write
 * can have changed: its own, the one it left, and its own row if it was
 * top-level and no longer is.
 *
 * The top is found by walking up, as the migration's backfill walks down, so
 * both agree on a session whose chain never reaches a top-level one: an orphan
 * (its parent is missing) or a member of a parent cycle has no root, and no
 * family shows it, as the full session list does not.
 * When supplied, `version` stamps every row whose root changes.
 */
export const rerootSession = (
	sessionId: string,
	version?: number,
): Effect.Effect<readonly string[], SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<{ root_id: string | null; next: string | null }>`
			WITH RECURSIVE up(id, parent_id) AS (
				SELECT id, parent_id FROM sessions WHERE id = ${sessionId}
				UNION
				SELECT s.id, s.parent_id FROM sessions s JOIN up ON s.id = up.parent_id
			)
			SELECT root_id, (SELECT id FROM up WHERE parent_id IS NULL) AS next
			FROM sessions WHERE id = ${sessionId}`;
		if (row === undefined) return [];
		if (row.root_id !== row.next)
			yield* sql`
				WITH RECURSIVE subtree(id) AS (
					SELECT ${sessionId}
					UNION
					SELECT child.id FROM sessions child
					JOIN subtree ON child.parent_id = subtree.id
				)
				UPDATE sessions SET root_id = ${row.next}${version === undefined ? sql.literal("") : sql`, version = ${version}`}
				WHERE id IN (SELECT id FROM subtree) AND root_id IS NOT ${row.next}`;
		return row.root_id === null ? [sessionId] : [sessionId, row.root_id];
	});

/**
 * Persistence-private: only the commit seam announces overlays. Move each root's
 * range marker without changing its content or recency. Tombstones stay gone.
 */
export const overlaySidebar = (
	sessionIds: readonly string[],
	version: number,
) =>
	Effect.gen(function* () {
		if (sessionIds.length === 0) return false;
		const sql = yield* SqlClient.SqlClient;
		const moved = yield* sql`UPDATE session_sidebar AS sidebar SET
			version = ${version}, row = json_set(sidebar.row, '$.version', ${version})
			WHERE session_id IN (SELECT root_id FROM sessions
				WHERE id IN (SELECT value FROM json_each(${JSON.stringify(sessionIds)})))
			AND row IS NOT NULL AND version <> ${version}
			RETURNING session_id`;
		return moved.length > 0;
	});

/**
 * The sidebar row of every session in `roots`, whose whole families `family`
 * must hold. Pure: the same roll-up the full session list computes.
 */
export const sidebarRows = (
	roots: readonly SessionRow[],
	family: readonly FamilyMember[],
	approvals: readonly PendingApprovalCountRow[],
	version: number,
	projectIds?: readonly string[],
): ReadonlyMap<string, SidebarRow> => {
	const contributingSessionIds = contributingIds(family, projectIds);
	const parentMap = new Map(
		family.flatMap((row) =>
			row.parent_id === null ? [] : [[row.id, row.parent_id] as const],
		),
	);
	const sideThreadIds = new Set(
		family.flatMap((row) => (row.side_thread === 1 ? [row.id] : [])),
	);
	const pending = pendingApprovalCountsByType(approvals);
	const items = sessionRowsToSessionInfoList(roots, {
		contributingSessionIds,
		parentMap,
		sideThreadIds,
		unreadSessionIds: new Set(
			family.flatMap((row) => (row.unread === 1 ? [row.id] : [])),
		),
		pendingQuestionCounts: pending.questions,
		pendingPermissionCounts: pending.permissions,
	});
	const members = membersByActivityRoot(
		family,
		contributingSessionIds,
		sideThreadIds,
		parentMap,
	);
	return new Map(
		roots.flatMap((root, index) => {
			const row = rootRow(root, items[index], version, members.get(root.id));
			return row === undefined ? [] : [[root.id, row] as const];
		}),
	);
};

/** Members from a registered project alone, when the refresh names the registered ones. */
const contributingIds = (
	family: readonly FamilyMember[],
	projectIds: readonly string[] | undefined,
) => {
	if (projectIds === undefined) return undefined;
	const registered = new Set(projectIds);
	return new Set(
		family
			.filter((row) => row.project_id != null && registered.has(row.project_id))
			.map(({ id }) => id),
	);
};

/** A session's activity stops at the first side thread above it. */
const activityRoot = (
	id: string,
	sideThreadIds: ReadonlySet<string>,
	parentMap: ReadonlyMap<string, string>,
): string => {
	const seen = new Set<string>();
	let at = id;
	while (!sideThreadIds.has(at) && !seen.has(at)) {
		seen.add(at);
		const parent = parentMap.get(at);
		if (parent === undefined) return at;
		at = parent;
	}
	return at;
};

const membersByActivityRoot = (
	family: readonly FamilyMember[],
	contributing: ReadonlySet<string> | undefined,
	sideThreadIds: ReadonlySet<string>,
	parentMap: ReadonlyMap<string, string>,
) => {
	const members = new Map<string, string[]>();
	for (const row of family) {
		if (contributing && !contributing.has(row.id)) continue;
		const root = activityRoot(row.id, sideThreadIds, parentMap);
		const group = members.get(root);
		if (group === undefined) members.set(root, [row.id]);
		else group.push(row.id);
	}
	return members;
};

/**
 * Older migrations build this projection before archive columns exist. An archived root leaves
 * a tombstone while its session still exists.
 */
const rootRow = (
	root: SessionRow,
	item: ReturnType<typeof sessionRowsToSessionInfoList>[number] | undefined,
	version: number,
	members: string[] | undefined,
): SidebarRow | undefined => {
	if (root.archived_at != null || item === undefined) return undefined;
	const {
		updatedAt: _updatedAt,
		snoozedAt: _snoozedAt,
		snoozedUntil: _snoozedUntil,
		wokenAt: _wokenAt,
		wokeBecause: _wokeBecause,
		...session
	} = item;
	return {
		version,
		lastActivity: root.updated_at,
		members: (members ?? []).sort(),
		snooze: {
			snoozed_at: root.snoozed_at,
			snoozed_until: root.snoozed_until,
			woken_at: root.woken_at,
			woken_reason: root.woken_reason,
		},
		session,
	};
};
