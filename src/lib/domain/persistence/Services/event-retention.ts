import { Context, Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import {
	readSessionWorktreeOwnershipSnapshot,
	UNFINISHED_WORKSPACE_INTENT_SQL,
	WORKTREE_CLEANUP_PATHS_SQL,
} from "../../../persistence/effect/session-worktree-ownership.js";
import { PersistenceProjectTag } from "./persistence-service.js";

export interface DrainReport {
	/** Touched deleted sessions whose reclaimable history is now exhausted. */
	readonly sessionsFreed: number;
	readonly eventsFreed: number;
	/** Logical bytes in the deleted rows' text columns, without page reclamation. */
	readonly bytesFreed: number;
	readonly held: readonly {
		readonly sessionId: string;
		readonly holderSessionIds: readonly string[];
		readonly bound: number;
	}[];
	readonly orphans: readonly string[];
	readonly pointerKept: number;
}

export class EventRetentionTag extends Context.Service<
	EventRetentionTag,
	{ readonly drain: () => Effect.Effect<DrainReport, SqlError> }
>()("EventRetention") {}

// Separate branches preserve the partial expression indexes' exact predicates.
// json_valid keeps malformed rows out of the indexes (json_extract would throw on
// them); replay cannot read such a row as naming S, so it cannot hold S either.
// A fork may live in another project, so a forkedFrom hold counts in every project.
export const EVENT_RETENTION_HOLD_SQL = `
	SELECT session_id AS holder_session_id, MAX(sequence) AS bound FROM (
		SELECT session_id, sequence FROM events
		WHERE project_id = ? AND type IN ('session.created', 'session.forked')
			AND json_valid(data) AND json_extract(data, '$.parentId') = ? AND session_id <> ?
		UNION ALL
		SELECT session_id, sequence FROM events
		WHERE type = 'session.created'
			AND json_valid(data) AND json_extract(data, '$.forkedFrom') = ? AND session_id <> ?
	) GROUP BY session_id ORDER BY session_id`;

export const makeEventRetention = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const { projectId } = yield* PersistenceProjectTag;

	// Cleanup failures remain queryable audit receipts after history reclamation.
	const retainedMetadata = sql`
		e.type = 'session.provider_cleanup_failed'`;

	const candidates = () => sql<{ session_id: string }>`
		SELECT DISTINCT marker.session_id FROM events marker
		WHERE marker.project_id = ${projectId} AND marker.type = 'session.deleted'
			AND json_extract(marker.data, '$.sessionId') = marker.session_id
			AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = marker.session_id)
			AND EXISTS (
				SELECT 1 FROM events e
				WHERE e.project_id = ${projectId} AND e.session_id = marker.session_id
					AND (e.type <> 'session.deleted'
						OR json_extract(e.data, '$.sessionId') IS NOT e.session_id)
					AND NOT (${retainedMetadata})
			) ORDER BY marker.session_id`;
	const holders = (sessionId: string) =>
		sql.unsafe<{ holder_session_id: string; bound: number }>(
			EVENT_RETENTION_HOLD_SQL,
			[projectId, sessionId, sessionId, sessionId, sessionId],
		);

	const drain = Effect.fn("EventRetention.drain")(function* () {
		const freedSessions = new Set<string>();
		let eventsFreed = 0;
		let bytesFreed = 0;
		let passFreed: number;
		do {
			passFreed = 0;
			for (const { session_id: sessionId } of yield* candidates()) {
				// A held prefix cannot free anything. Avoid taking SQLite's write
				// lock for it on every pass; each real batch still rechecks below.
				const holding = yield* holders(sessionId);
				const bound = Math.max(0, ...holding.map((row) => row.bound));
				const reclaimable = yield* sql`SELECT 1 FROM events e
					WHERE e.project_id = ${projectId} AND e.session_id = ${sessionId}
						AND e.sequence > ${bound}
						AND (e.type <> 'session.deleted'
							OR json_extract(e.data, '$.sessionId') IS NOT e.session_id)
						AND NOT (${retainedMetadata})
					LIMIT 1`;
				if (reclaimable.length === 0) continue;
				while (true) {
					const deleted = yield* sql.withTransaction(
						Effect.gen(function* () {
							// The read-model and Workspace Intent checks can only block deletion: Session
							// Workspace's recovery still needs an unfinished intent. The marker remains
							// the only positive evidence that this session is dead.
							const eligible = yield* sql<{ missing_ownership: number }>`
								SELECT json_type(data, '$.worktreeOwnership') IS NULL AS missing_ownership FROM events
								WHERE project_id = ${projectId} AND session_id = ${sessionId}
									AND type = 'session.deleted'
									AND json_extract(data, '$.sessionId') = session_id
									AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = ${sessionId})
									AND NOT EXISTS (SELECT 1 FROM events reserved
										WHERE reserved.session_id = ${sessionId}
											AND ${sql.literal(UNFINISHED_WORKSPACE_INTENT_SQL)})`;
							if (eligible.length === 0) return [];
							if (eligible.some((marker) => marker.missing_ownership !== 0)) {
								// Capture older markers before reclaiming their launch/rename evidence.
								const ownership = yield* readSessionWorktreeOwnershipSnapshot(
									projectId,
									sessionId,
								).pipe(Effect.provideService(SqlClient.SqlClient, sql));
								if (ownership) {
									const paths = yield* sql.unsafe<{ path: string }>(
										`SELECT DISTINCT path FROM (${WORKTREE_CLEANUP_PATHS_SQL}) WHERE session_id = ?`,
										[projectId, sessionId],
									);
									const snapshot = {
										...ownership,
										discoveryPaths: [
											...new Set([
												...ownership.discoveryPaths,
												...paths.map(({ path }) => path),
											]),
										],
									};
									yield* sql`UPDATE events
										SET data = json_set(data, '$.worktreeOwnership', json(${JSON.stringify(snapshot)}))
										WHERE project_id = ${projectId} AND session_id = ${sessionId}
											AND type = 'session.deleted'
											AND json_extract(data, '$.sessionId') = session_id
											AND json_type(data, '$.worktreeOwnership') IS NULL`;
								}
							}
							const holding = yield* holders(sessionId);
							const bound = Math.max(0, ...holding.map((row) => row.bound));
							return yield* sql<{ sequence: number; bytes: number }>`
								DELETE FROM events WHERE project_id = ${projectId} AND session_id = ${sessionId}
									AND sequence IN (
										SELECT e.sequence FROM events e
										WHERE e.project_id = ${projectId} AND e.session_id = ${sessionId}
											AND e.sequence > ${bound}
											AND (e.type <> 'session.deleted'
												OR json_extract(e.data, '$.sessionId') IS NOT e.session_id)
											AND NOT (${retainedMetadata})
										-- A finished intent keeps its evidence while its reservation remains, or recovery undoes it again.
										AND NOT (e.type IN ('session.workspace_changed', 'session.workspace_undone')
											AND EXISTS (SELECT 1 FROM events reserved
												WHERE reserved.session_id = e.session_id AND reserved.sequence < e.sequence
													AND reserved.type IN ('session.workspace_reserved', 'session.launch_reserved')))
										AND NOT EXISTS (
											SELECT 1 FROM message_parts part
												JOIN messages message ON message.id = part.message_id
												JOIN sessions live ON live.id = message.session_id
											WHERE part.result_event_seq = e.sequence
											)
										ORDER BY e.sequence DESC LIMIT 500
									)
								RETURNING sequence, length(CAST(event_id AS BLOB))
									+ length(CAST(session_id AS BLOB)) + length(CAST(type AS BLOB))
									+ length(CAST(data AS BLOB)) + length(CAST(metadata AS BLOB))
									+ length(CAST(provider AS BLOB))
									+ COALESCE(length(CAST(project_id AS BLOB)), 0) AS bytes`;
						}),
					);
					if (deleted.length === 0) break;
					freedSessions.add(sessionId);
					passFreed += deleted.length;
					eventsFreed += deleted.length;
					bytesFreed += deleted.reduce((sum, row) => sum + row.bytes, 0);
					yield* Effect.yieldNow;
				}
			}
		} while (passFreed > 0);

		const held: DrainReport["held"][number][] = [];
		let pointerKept = 0;
		for (const { session_id: sessionId } of yield* candidates()) {
			const holding = yield* holders(sessionId);
			const bound = Math.max(0, ...holding.map((row) => row.bound));
			if (holding.length > 0)
				held.push({
					sessionId,
					holderSessionIds: holding.map((row) => row.holder_session_id),
					bound,
				});
			const [pointers] = yield* sql<{ count: number }>`
				SELECT COUNT(*) AS count FROM events e
				WHERE e.project_id = ${projectId} AND e.session_id = ${sessionId}
					AND e.sequence > ${bound}
					AND (e.type <> 'session.deleted'
						OR json_extract(e.data, '$.sessionId') IS NOT e.session_id)
					AND NOT (${retainedMetadata})
					AND EXISTS (
						SELECT 1 FROM message_parts part
						JOIN messages message ON message.id = part.message_id
						JOIN sessions live ON live.id = message.session_id
						WHERE part.result_event_seq = e.sequence
					)`;
			pointerKept += pointers?.count ?? 0;
		}
		// Cold, every session.created row is a scattered page read: ~350ms in one
		// statement on a 4.8GB store. Page by sequence and yield between pages.
		const orphans = new Set<string>();
		let after = 0;
		while (true) {
			const page = yield* sql<{
				sequence: number;
				session_id: string;
				orphan: number | null;
			}>`
				SELECT created.sequence, created.session_id,
					created.project_id = ${projectId}
					AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = created.session_id)
					AND NOT EXISTS (
						SELECT 1 FROM events marker
						WHERE marker.project_id = ${projectId} AND marker.session_id = created.session_id
							AND marker.type = 'session.deleted'
							AND json_extract(marker.data, '$.sessionId') = marker.session_id
					) AS orphan
				FROM events created INDEXED BY idx_events_type
				WHERE created.type = 'session.created' AND created.sequence > ${after}
				ORDER BY created.sequence LIMIT 128`;
			for (const row of page) if (row.orphan) orphans.add(row.session_id);
			const last = page.at(-1);
			if (last === undefined) break;
			after = last.sequence;
			yield* Effect.yieldNow;
		}
		const [freed] = yield* sql<{ count: number }>`
			SELECT COUNT(*) AS count FROM json_each(${JSON.stringify([...freedSessions])}) touched
			WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE id = touched.value)
				AND EXISTS (
					SELECT 1 FROM events marker
					WHERE marker.project_id = ${projectId} AND marker.session_id = touched.value
						AND marker.type = 'session.deleted'
						AND json_extract(marker.data, '$.sessionId') = marker.session_id
				)
				AND NOT EXISTS (
					SELECT 1 FROM events e
					WHERE e.project_id = ${projectId} AND e.session_id = touched.value
						AND (e.type <> 'session.deleted'
							OR json_extract(e.data, '$.sessionId') IS NOT e.session_id)
						AND NOT (${retainedMetadata})
				)`;
		return {
			sessionsFreed: freed?.count ?? 0,
			eventsFreed,
			bytesFreed,
			held,
			orphans: [...orphans].sort(),
			pointerKept,
		};
	});
	return { drain };
});
