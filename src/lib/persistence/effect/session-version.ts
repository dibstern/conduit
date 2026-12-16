import { Effect } from "effect";
import type { SqlClient } from "effect/sql";

/**
 * The one writer of `sessions.version`, the read-model clock a subscription
 * watches. Projectors call it with their event's version; a commit-seam
 * `stamp` body calls it with the version it was handed, for the session rows
 * it changed. A body that only announces sessions whose row did not change
 * (a part's read state, a registration) leaves their version alone.
 * Returns the ids it stamped: missing rows, and rows outside `projectId`
 * when given, are skipped.
 */
export const stampSessionVersions = (
	sql: SqlClient.SqlClient,
	sessionIds: readonly string[],
	version: number,
	projectId?: string,
) =>
	sessionIds.length === 0
		? Effect.succeed<readonly string[]>([])
		: sql<{ id: string }>`UPDATE sessions SET version = ${version}
			WHERE id IN (SELECT value FROM json_each(${JSON.stringify(sessionIds)}))
			${projectId === undefined ? sql.literal("") : sql`AND project_id = ${projectId}`}
			RETURNING id`.pipe(
				Effect.map((rows): readonly string[] => rows.map(({ id }) => id)),
			);
