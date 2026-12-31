/**
 * Tool Call End (conduit-test-819ve): the only writer of a tool row's end time, of what ended it,
 * and of its status. A tool call is open while its row has no end time, and an open row has no
 * status. The status records only the tool's own outcome. Callers say what happened. The first
 * cause to arrive in event order ends the row, and a later Outcome only sets its status. It
 * runs inside the projection transaction and returns the message ids it touched, for the caller
 * to stamp.
 *
 * A call's end lands wherever its row lives (conduit-test-819ve.32). A Head Move keeps a row it
 * takes off the head path as a JSON copy in history_off_head and restores the copy as kept, so
 * each verb picks its rows from the head path and the copies together and writes the same end to
 * both. Only head-path messages are returned: a copy is stamped when it is restored.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Fragment } from "effect/sql/Statement";
import type { TasksView } from "../../provider/run-ledger/run-ledger-model.js";
import type { ProjectionContext } from "./projectors-effect.js";

export type ToolCallEnd =
	/** The tool's own outcome; `at` is the receive time, or a snapshot's part end for a row it created. */
	| {
			readonly _tag: "Outcome";
			readonly part: string;
			readonly status: "completed" | "error" | "stopped";
			readonly at: number;
	  }
	/** `tasks`, provider task ids, left `session`'s task list between two Known snapshots of one label. */
	| {
			readonly _tag: "Delisted";
			readonly session: string;
			readonly tasks: readonly string[];
			readonly at: number;
	  }
	/** The runner scope these Runs ran in ended: nothing of theirs can still finish. */
	| {
			readonly _tag: "Lost";
			readonly runs: readonly string[];
			readonly at: number;
	  }
	/** The ledger ended `run`; `liveTasks` is its task list after the end. */
	| {
			readonly _tag: "RunEnded";
			readonly run: string;
			readonly liveTasks: TasksView;
			readonly at: number;
	  }
	/** Session `into` was forked from `from` at `at`, and holds copies of its rows. */
	| {
			readonly _tag: "Forked";
			readonly from: string;
			readonly into: string;
			readonly at: number;
	  };

type Touched = Effect.Effect<readonly string[], SqlError, SqlClient.SqlClient>;

/** What ended a call other than its own outcome. */
type Cause = "run" | "delisted" | "lost";

const touched = (rows: readonly { readonly message_id: string }[]) => [
	...new Set(rows.map(({ message_id }) => message_id)),
];

/** Where a tool row lives, as `p`: `rows` takes further `AND` terms. */
interface Store {
	readonly rows: string;
	readonly id: string;
	readonly session: string;
	readonly column: (
		name:
			| "run_id"
			| "parent_tool_id"
			| "metadata"
			| "background"
			| "call_id"
			| "ended_at",
	) => string;
}

const copyColumn = (name: string) =>
	`CASE WHEN json_valid(p.row_json) THEN json_extract(p.row_json, '$.${name}') END`;

// The unary + keeps SQLite from matching rows by type or source_table, which nearly every row
// shares: it would read the whole table into a temporary index instead of using a run's or
// parent's own index.
const STORES: readonly Store[] = [
	{
		rows: "message_parts p JOIN messages m ON m.id = p.message_id WHERE +p.type = 'tool'",
		id: "p.id",
		session: "m.session_id",
		column: (name) => `p.${name}`,
	},
	// A copy's column reads NULL when its JSON is malformed; run_id and parent_tool_id match the
	// expression indexes of migration 0123.
	{
		rows: `history_off_head p WHERE +p.source_table = 'message_parts' AND ${copyColumn("type")} = 'tool'`,
		id: "p.row_key",
		session: "p.session_id",
		column: copyColumn,
	},
];

/** `path` of a row's metadata, NULL when the metadata is not JSON. */
const metadata = (store: Store, path: string) => {
	const column = store.column("metadata");
	return `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${path}') END`;
};

/**
 * `tree(id, session_id, call_id, ended_at, background)`: the rows `seed` picks and every row under
 * them, in both stores. A row is background when `background` holds for it or a row above it.
 */
const tree = (
	sql: SqlClient.SqlClient,
	seed: (store: Store) => Fragment,
	background: (store: Store) => Fragment = () => sql.literal("0"),
) => {
	const union = (select: (store: Store) => Fragment) =>
		sql.join(" UNION ", false)(STORES.map(select));
	const columns = (store: Store) =>
		sql.literal(
			`${store.id}, ${store.session}, ${store.column("call_id")}, ${store.column("ended_at")}`,
		);
	return sql`tree(id, session_id, call_id, ended_at, background) AS (
		${union((store) => sql`SELECT ${columns(store)}, ${background(store)} FROM ${sql.literal(store.rows)} AND ${seed(store)}`)}
		UNION
		${union(
			(
				store,
			) => sql`SELECT ${columns(store)}, tree.background OR ${background(store)}
				FROM tree, ${sql.literal(`${store.rows} AND ${store.column("parent_tool_id")} = tree.id`)}`,
		)})`;
};

/** Writes one end to `parts`, on the head path and in off-head copies; status undefined keeps it. */
const write = (
	parts: readonly string[],
	end: {
		readonly at: number | null;
		readonly by: Cause | null;
		readonly status?: "completed" | "error" | "stopped" | null;
		readonly updatedAt?: number;
	},
	ctx: ProjectionContext,
): Touched =>
	Effect.gen(function* () {
		if (parts.length === 0) return [];
		const sql = yield* SqlClient.SqlClient;
		const list = JSON.stringify(parts);
		const keepStatus = end.status === undefined ? 1 : 0;
		const status = end.status ?? null;
		const updatedAt = end.updatedAt ?? null;
		// A bound number is a REAL, which JSON keeps as one; a column's affinity drops it.
		yield* sql`
			UPDATE history_off_head SET row_json = json_set(row_json,
				'$.ended_at', CAST(${end.at} AS INTEGER), '$.ended_by', ${end.by},
				'$.status', CASE WHEN ${keepStatus} THEN json_extract(row_json, '$.status') ELSE ${status} END,
				'$.updated_at', COALESCE(CAST(${updatedAt} AS INTEGER), json_extract(row_json, '$.updated_at')))
			WHERE source_table = 'message_parts' AND row_key IN (SELECT value FROM json_each(${list}))`;
		return touched(
			yield* sql<{ message_id: string }>`
				UPDATE message_parts SET ended_at = ${end.at}, ended_by = ${end.by},
					status = CASE WHEN ${keepStatus} THEN status ELSE ${status} END,
					updated_at = COALESCE(${updatedAt}, updated_at), version = ${ctx.version}
				WHERE id IN (SELECT value FROM json_each(${list}))
				RETURNING message_id`,
		);
	});

/** A part's type, end and cause, on the head path or off it; undefined when no row has its id. */
export const readToolCallEnd = (part: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<{
			type: string | null;
			ended_at: number | null;
			ended_by: Cause | null;
		}>`
			SELECT type, ended_at, ended_by FROM message_parts WHERE id = ${part}
			UNION ALL
			SELECT ${sql.literal(copyColumn("type"))}, ${sql.literal(copyColumn("ended_at"))},
				${sql.literal(copyColumn("ended_by"))}
			FROM history_off_head p WHERE p.source_table = 'message_parts' AND p.row_key = ${part}`;
		return row;
	});

/** Ends the open rows `selected` picks, by `by` at `at`, its last change. */
const endSelected = (
	selected: Effect.Effect<readonly { readonly id: string }[], SqlError>,
	by: Cause,
	at: number,
	ctx: ProjectionContext,
): Touched =>
	Effect.gen(function* () {
		const parts = (yield* selected).map(({ id }) => id);
		return yield* write(parts, { at, by, updatedAt: at }, ctx);
	});

/**
 * Each delisted task's open row and the open rows under it. A nested subagent's task row lives in
 * a session the listing session contains, so the match covers that family.
 */
const delisted = (
	{ session, tasks }: Extract<ToolCallEnd, { _tag: "Delisted" }>,
	sql: SqlClient.SqlClient,
) => sql<{ id: string }>`
	WITH RECURSIVE family(id) AS (
		SELECT ${session}
		UNION
		SELECT s.id FROM sessions s JOIN family ON s.parent_id = family.id
	), ${tree(
		sql,
		(store) => sql`${sql.literal(store.session)} IN (SELECT id FROM family)
			AND ${sql.literal(metadata(store, "$.providerTaskId"))}
				IN (SELECT value FROM json_each(${JSON.stringify(tasks)}))`,
	)}
	SELECT DISTINCT id FROM tree WHERE ended_at IS NULL`;

/** Background rows and pending questions included: no runner is left to end them. */
const lost = (
	{ runs }: Extract<ToolCallEnd, { _tag: "Lost" }>,
	sql: SqlClient.SqlClient,
) => sql<{ id: string }>`
	WITH RECURSIVE ${tree(
		sql,
		(store) =>
			sql`${sql.literal(store.column("run_id"))} IN (SELECT value FROM json_each(${JSON.stringify(runs)}))`,
	)}
	SELECT DISTINCT id FROM tree WHERE ended_at IS NULL`;

/**
 * A row is background when its adapter marked it (ADR-0017), while the ledger lists its task live,
 * or while the ledger cannot tell (8.3, CONTRACT.md 2812-2817); it and the rows under it then end
 * only by their own outcome.
 */
const runEnded = (
	{ run, liveTasks }: Extract<ToolCallEnd, { _tag: "RunEnded" }>,
	sql: SqlClient.SqlClient,
) => {
	const live = JSON.stringify(
		liveTasks.tag === "live"
			? liveTasks.tasks.map(({ key }) => key.taskId)
			: [],
	);
	const unknown = liveTasks.tag === "unknown" ? 1 : 0;
	return sql<{ id: string }>`
		WITH RECURSIVE ${tree(
			sql,
			(store) =>
				sql`${sql.literal(store.column("run_id"))} = ${run} AND ${sql.literal(store.column("parent_tool_id"))} IS NULL`,
			(store) => {
				const task = sql.literal(metadata(store, "$.providerTaskId"));
				return sql`COALESCE(${sql.literal(store.column("background"))} IS 1
					OR ${task} IN (SELECT value FROM json_each(${live}))
					OR (${unknown} = 1 AND ${task} IS NOT NULL), 0)`;
			},
		)}
		SELECT DISTINCT id FROM tree
		WHERE NOT background AND ended_at IS NULL
			-- A question still Pending is its label's, not the Run's (CONTRACT.md 1001-1004):
			-- its row stays open, so it is still answered, recovered and restored.
			AND NOT EXISTS (SELECT 1 FROM pending_approvals pa
				WHERE pa.session_id = tree.session_id AND pa.type = 'question' AND pa.status = 'pending'
					AND json_valid(pa.details) AND json_extract(pa.details, '$.toolUseId') = tree.call_id)`;
};

/** The first end stands; the outcome sets only the status. */
const endWithOutcome = (
	{ part, status, at }: Extract<ToolCallEnd, { _tag: "Outcome" }>,
	ctx: ProjectionContext,
): Touched =>
	Effect.gen(function* () {
		// The caller's own write to a head row already advanced updated_at.
		const row = yield* readToolCallEnd(part);
		if (row?.type !== "tool") return [];
		return yield* write(
			[part],
			row.ended_at === null
				? { at, by: null, status }
				: { at: row.ended_at, by: row.ended_by, status },
			ctx,
		);
	});

export const endToolCalls = (
	end: ToolCallEnd,
	ctx: ProjectionContext,
): Touched =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		switch (end._tag) {
			case "Outcome":
				return yield* endWithOutcome(end, ctx);
			case "Delisted":
				return end.tasks.length === 0
					? []
					: yield* endSelected(delisted(end, sql), "delisted", end.at, ctx);
			case "Lost":
				return end.runs.length === 0
					? []
					: yield* endSelected(lost(end, sql), "lost", end.at, ctx);
			case "RunEnded":
				return yield* endSelected(runEnded(end, sql), "run", end.at, ctx);
			case "Forked": {
				// A copy is its source row's id plus the fork's suffix. It keeps the end its source
				// decided; one still open there has nothing left to end it, so it was lost at the
				// fork, its last change, like any end a cause other than its own outcome writes. A
				// fork's copies are inserted on its head path.
				const suffix = `_${end.into}`;
				return touched(
					yield* sql<{ message_id: string }>`
						UPDATE message_parts AS copy SET status = source.status,
							ended_at = COALESCE(source.ended_at, ${end.at}),
							ended_by = CASE WHEN source.ended_at IS NULL THEN 'lost' ELSE source.ended_by END,
							updated_at = CASE WHEN source.ended_at IS NULL THEN ${end.at} ELSE copy.updated_at END,
							version = ${ctx.version}
						FROM message_parts AS source
						WHERE copy.type = 'tool' AND copy.ended_at IS NULL
							AND copy.message_id IN (SELECT id FROM messages WHERE session_id = ${end.into})
							AND substr(copy.id, -length(${suffix})) = ${suffix}
							AND source.id = substr(copy.id, 1, length(copy.id) - length(${suffix}))
							AND source.message_id IN (SELECT id FROM messages WHERE session_id = ${end.from})
						RETURNING message_id`,
				);
			}
		}
	});

/** A resumed background task: its row is running again, with no end, cause or outcome. */
export const reopenToolCall = (part: string, ctx: ProjectionContext): Touched =>
	Effect.gen(function* () {
		const row = yield* readToolCallEnd(part);
		if (row?.type !== "tool") return [];
		return yield* write([part], { at: null, by: null, status: null }, ctx);
	});
