/**
 * Tool Call End (conduit-test-819ve): the only writer of a tool row's end time, of what ended it,
 * and of its status. A tool call is open while its row has no end time, and an open row has no
 * status. The status records only the tool's own outcome. Callers say what happened. The first
 * cause to arrive in event order ends the row, and a later Outcome only sets its status. It
 * runs inside the projection transaction and returns the message ids it touched, for the caller
 * to stamp.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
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

const touched = (rows: readonly { readonly message_id: string }[]) => [
	...new Set(rows.map(({ message_id }) => message_id)),
];

/**
 * Each delisted task's open row and the open rows under it. A nested subagent's task row lives in
 * a session the listing session contains, so the match covers that family.
 */
const delist = (
	{ session, tasks, at }: Extract<ToolCallEnd, { _tag: "Delisted" }>,
	ctx: ProjectionContext,
): Touched =>
	Effect.gen(function* () {
		if (tasks.length === 0) return [];
		const sql = yield* SqlClient.SqlClient;
		return touched(
			yield* sql<{ message_id: string }>`
				UPDATE message_parts SET ended_at = ${at}, ended_by = 'delisted',
					updated_at = ${at}, version = ${ctx.version}
				WHERE id IN (
					WITH RECURSIVE family(id) AS (
						SELECT ${session}
						UNION
						SELECT s.id FROM sessions s JOIN family ON s.parent_id = family.id
					), tree(id) AS (
						SELECT p.id FROM message_parts p JOIN messages m ON m.id = p.message_id
						WHERE m.session_id IN (SELECT id FROM family) AND p.type = 'tool'
							AND json_valid(p.metadata)
							AND json_extract(p.metadata, '$.providerTaskId')
								IN (SELECT value FROM json_each(${JSON.stringify(tasks)}))
						UNION
						SELECT p.id FROM tree JOIN message_parts p ON p.parent_tool_id = tree.id
					)
					SELECT tree.id FROM tree JOIN message_parts p ON p.id = tree.id
					WHERE p.ended_at IS NULL)
				RETURNING message_id`,
		);
	});

export const endToolCalls = (
	end: ToolCallEnd,
	ctx: ProjectionContext,
): Touched =>
	Effect.gen(function* () {
		if (end._tag === "Delisted") return yield* delist(end, ctx);
		const sql = yield* SqlClient.SqlClient;
		if (end._tag === "Outcome")
			// The caller's own write to this row already advanced updated_at.
			return touched(
				yield* sql<{ message_id: string }>`
					UPDATE message_parts SET status = ${end.status},
						ended_at = COALESCE(ended_at, ${end.at}),
						ended_by = CASE WHEN ended_at IS NULL THEN NULL ELSE ended_by END,
						version = ${ctx.version}
					WHERE id = ${end.part} AND type = 'tool'
					RETURNING message_id`,
			);
		if (end._tag === "Forked") {
			// A copy is its source row's id plus the fork's suffix. It keeps the end its source
			// decided; one still open there has nothing left to end it, so it was lost at the fork,
			// its last change, like any end a cause other than its own outcome writes.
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
		if (end._tag === "Lost")
			// Background rows and pending questions included: no runner is left to end them.
			return touched(
				yield* sql<{ message_id: string }>`
					UPDATE message_parts SET ended_at = ${end.at}, ended_by = 'lost',
						updated_at = ${end.at}, version = ${ctx.version}
					WHERE ended_at IS NULL AND id IN (
						WITH RECURSIVE tree(id) AS (
							SELECT id FROM message_parts WHERE type = 'tool'
								AND run_id IN (SELECT value FROM json_each(${JSON.stringify(end.runs)}))
							UNION
							SELECT p.id FROM tree JOIN message_parts p ON p.parent_tool_id = tree.id
						)
						SELECT id FROM tree)
					RETURNING message_id`,
			);
		// A row is background while the ledger lists its task live, while the ledger cannot tell
		// (8.3, CONTRACT.md 2812-2817), or while Claude marks its agent backgrounded; it and the
		// rows under it then end only by their own outcome.
		const { liveTasks } = end;
		const live = JSON.stringify(
			liveTasks.tag === "live"
				? liveTasks.tasks.map(({ key }) => key.taskId)
				: [],
		);
		const background = sql`COALESCE(json_valid(p.metadata) AND (
			COALESCE(json_extract(p.metadata, '$.backgrounded'), 0) = 1
			OR json_extract(p.metadata, '$.providerTaskId') IN (SELECT value FROM json_each(${live}))
			OR (${liveTasks.tag === "unknown" ? 1 : 0} = 1
				AND json_extract(p.metadata, '$.providerTaskId') IS NOT NULL)), 0)`;
		return touched(
			yield* sql<{ message_id: string }>`
				UPDATE message_parts SET ended_at = ${end.at}, ended_by = 'run',
					updated_at = ${end.at}, version = ${ctx.version}
				WHERE id IN (
					WITH RECURSIVE tree(id, background) AS (
						SELECT p.id, ${background} FROM message_parts p
						WHERE p.run_id = ${end.run} AND p.parent_tool_id IS NULL AND p.type = 'tool'
						UNION
						SELECT p.id, tree.background OR ${background} FROM tree
						JOIN message_parts p ON p.parent_tool_id = tree.id
					)
					SELECT tree.id FROM tree JOIN message_parts p ON p.id = tree.id
					WHERE NOT tree.background AND p.ended_at IS NULL
						-- A question still Pending is its label's, not the Run's (CONTRACT.md 1001-1004):
						-- its row stays open, so it is still answered, recovered and restored.
						AND NOT EXISTS (SELECT 1 FROM pending_approvals pa
							WHERE pa.session_id = (SELECT session_id FROM messages WHERE id = p.message_id)
								AND pa.type = 'question' AND pa.status = 'pending' AND json_valid(pa.details)
								AND json_extract(pa.details, '$.toolUseId') = p.call_id))
				RETURNING message_id`,
		);
	});

/** A resumed background task: its row is running again, with no end, cause or outcome. */
export const reopenToolCall = (part: string, ctx: ProjectionContext): Touched =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		return touched(
			yield* sql<{ message_id: string }>`
				UPDATE message_parts SET ended_at = NULL, ended_by = NULL, status = NULL,
					version = ${ctx.version}
				WHERE id = ${part} AND type = 'tool'
				RETURNING message_id`,
		);
	});
