import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";

export const getProjectSessionCounts: Effect.Effect<
	ReadonlyMap<string, number>,
	SqlError,
	SqlClient.SqlClient
> = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{ project_id: string; count: number }>`
		SELECT project_id, COUNT(*) AS count FROM sessions GROUP BY project_id`;
	return new Map(rows.map(({ project_id, count }) => [project_id, count]));
});
