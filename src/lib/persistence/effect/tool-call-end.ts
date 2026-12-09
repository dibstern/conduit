/**
 * Tool Call End (conduit-test-819ve): the only writer of a tool row's end time and of what ended
 * it. A tool call is open while its row has no end time. Callers say what happened; the first
 * cause to arrive in event order ends the row, and a later Outcome only fills in its status. It
 * runs inside the projection transaction and returns the message ids it touched for the caller
 * to stamp.
 *
 * Until ticket 3 (conduit-test-819ve.3) the projector still writes a row's open phases (started,
 * running, a launch receipt's status), and a Run's end still records `completed`.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { TasksView } from "../../provider/run-ledger/run-ledger-model.js";
import type { ProjectionContext } from "./projectors-effect.js";

export type ToolCallEnd =
	/** The tool's own outcome; `at` is the provider's time, else the receive time. */
	| {
			readonly _tag: "Outcome";
			readonly part: string;
			readonly status: "completed" | "error" | "stopped";
			readonly at: number;
	  }
	/** The ledger ended `run`; `liveTasks` is its task list after the end. */
	| {
			readonly _tag: "RunEnded";
			readonly run: string;
			readonly liveTasks: TasksView;
			readonly at: number;
	  };

type Touched = Effect.Effect<readonly string[], SqlError, SqlClient.SqlClient>;

const touched = (rows: readonly { readonly message_id: string }[]) => [
	...new Set(rows.map(({ message_id }) => message_id)),
];

export const endToolCalls = (
	end: ToolCallEnd,
	ctx: ProjectionContext,
): Touched =>
	Effect.gen(function* () {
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
				UPDATE message_parts SET status = 'completed', ended_at = ${end.at}, ended_by = 'run',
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
						-- An OpenCode snapshot can finish a row without ending it; the Run leaves it be.
						AND p.status IN ('started', 'running')
						-- A question still Pending is its label's, not the Run's (CONTRACT.md 1001-1004):
						-- its row stays open, so it is still answered, recovered and restored.
						AND NOT EXISTS (SELECT 1 FROM pending_approvals pa
							WHERE pa.session_id = (SELECT session_id FROM messages WHERE id = p.message_id)
								AND pa.type = 'question' AND pa.status = 'pending' AND json_valid(pa.details)
								AND json_extract(pa.details, '$.toolUseId') = p.call_id))
				RETURNING message_id`,
		);
	});

/** A resumed background task: its row is running again, with no end or cause. */
export const reopenToolCall = (part: string, ctx: ProjectionContext): Touched =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		return touched(
			yield* sql<{ message_id: string }>`
				UPDATE message_parts SET ended_at = NULL, ended_by = NULL, status = 'running',
					version = ${ctx.version}
				WHERE id = ${part} AND type = 'tool'
				RETURNING message_id`,
		);
	});
