/**
 * A tool row's place on the Run Ledger (82tn.45): the Run it started under, the folder it ran in
 * and its parent tool. Main's message projector owns the row and its start (CONTRACT.md 5972),
 * and stamps it at insert from the ledger's active Run; its end belongs to Tool Call End.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { StoredEvent } from "../events.js";

type ParentTask = {
	id: string | null;
	run_id: string | null;
	folder: string | null;
};

const NO_PARENT: ParentTask = { id: null, run_id: null, folder: null };

/** The latest Task row in the parent session that launched this subagent session. */
const parentTask = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [parent] =
			yield* sql<ParentTask>`SELECT p.id, p.run_id, p.folder FROM sessions s
			JOIN messages m ON m.session_id = s.parent_id
			JOIN message_parts p ON p.message_id = m.id
			WHERE s.id = ${sessionId} AND p.type = 'tool' AND json_valid(p.metadata)
				AND json_extract(p.metadata, '$.childSessionId') = ${sessionId}
			ORDER BY p.created_at DESC LIMIT 1`;
		return parent ?? NO_PARENT;
	});

/** The folder `runId` was launched in before `sequence`, else the session's latest launch's. */
const launchFolder = (
	sessionId: string,
	sequence: number,
	runId: string | null,
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// From the event log, not the outbox, which a replay never rebuilds (CONTRACT.md 271).
		const [launch] = yield* sql<{ folder: string }>`
			SELECT json_extract(data, '$.folder') AS folder FROM events
			WHERE session_id = ${sessionId} AND type = 'run.requested'
				AND sequence < ${sequence} AND json_extract(data, '$.folder') IS NOT NULL
			ORDER BY json_extract(data, '$.runId') IS ${runId} DESC, sequence DESC LIMIT 1`;
		return launch?.folder ?? null;
	});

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
		const runId = ledger?.active_run_id ?? null;
		const parent = yield* parentTask(event.sessionId);
		const folder = yield* launchFolder(event.sessionId, event.sequence, runId);
		yield* sql`UPDATE message_parts
			SET run_id = ${runId ?? parent.run_id},
				folder = ${folder ?? parent.folder},
				parent_tool_id = ${parent.id}
			WHERE id = ${event.data.partId}`;
	});
