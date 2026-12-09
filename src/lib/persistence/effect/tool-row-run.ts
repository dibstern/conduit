/**
 * A tool row's place on the Run Ledger (82tn.45): the Run it started under, the folder it ran in
 * and its parent tool. Main's message projector owns the row and its start (CONTRACT.md 5972),
 * and stamps it at insert from the ledger's active Run; its end belongs to Tool Call End.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { StoredEvent } from "../events.js";

/**
 * Stamps a row just inserted with the ledger's active Run (a subagent's row with no Run of its
 * own takes its parent Task row's), the folder its Run was launched in (else the session's
 * latest launch, else the parent row's) and its parent Task row. The arm is last in each write,
 * so its active Run is the one before this event, on a live write and a replay alike. Gap: the
 * contract names no tool folder; CONTEXT.md 200, 411 read it as the Run's Effective Working
 * Directory.
 */
export const stampToolRow = (
	event: Extract<StoredEvent, { type: "tool.started" }>,
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [ledger] = yield* sql<{ active_run_id: string | null }>`
			SELECT active_run_id FROM run_ledger_sessions WHERE session_id = ${event.sessionId}`;
		const runId = ledger?.active_run_id ?? undefined;
		const [parent] = yield* sql<{
			id: string;
			run_id: string | null;
			folder: string | null;
		}>`SELECT p.id, p.run_id, p.folder FROM sessions s
			JOIN messages m ON m.session_id = s.parent_id
			JOIN message_parts p ON p.message_id = m.id
			WHERE s.id = ${event.sessionId} AND p.type = 'tool' AND json_valid(p.metadata)
				AND json_extract(p.metadata, '$.childSessionId') = ${event.sessionId}
			ORDER BY p.created_at DESC LIMIT 1`;
		// From the event log, not the outbox, which a replay never rebuilds (CONTRACT.md 271).
		const [launch] = yield* sql<{ folder: string }>`
			SELECT json_extract(data, '$.folder') AS folder FROM events
			WHERE session_id = ${event.sessionId} AND type = 'run.requested'
				AND sequence < ${event.sequence} AND json_extract(data, '$.folder') IS NOT NULL
			ORDER BY json_extract(data, '$.runId') IS ${runId ?? null} DESC, sequence DESC LIMIT 1`;
		yield* sql`UPDATE message_parts
			SET run_id = ${runId ?? parent?.run_id ?? null},
				folder = ${launch?.folder ?? parent?.folder ?? null},
				parent_tool_id = ${parent?.id ?? null}
			WHERE id = ${event.data.partId}`;
	});
