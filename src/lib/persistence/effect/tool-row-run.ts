/**
 * A tool row's place on the Run Ledger (82tn.45): the Run it started under, the folder it ran in
 * and its parent tool. Main's message projector owns the row and its start (CONTRACT.md 5972),
 * and stamps it at insert from the ledger's active Run; its end belongs to Tool Call End.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { QuietTool } from "../../provider/run-ledger/run-ledger-model.js";
import type { StoredEvent } from "../events.js";

type ParentTask = {
	id: string | null;
	run_id: string | null;
	folder: string | null;
};

const NO_PARENT: ParentTask = { id: null, run_id: null, folder: null };

/** The latest Task row that launched this subagent session: in its parent session, or
 *  in a sibling, since Claude parents a nested subagent to the root, not its launcher.
 *  Claude's Task names the session under `childSessionId`, OpenCode's under `sessionId`. */
const parentTask = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [parent] =
			yield* sql<ParentTask>`SELECT p.id, p.run_id, p.folder FROM sessions s
			JOIN messages m ON m.session_id = s.parent_id
				OR m.session_id IN (SELECT o.id FROM sessions o WHERE o.parent_id = s.parent_id)
			JOIN message_parts p ON p.message_id = m.id
			WHERE s.id = ${sessionId} AND p.type = 'tool' AND json_valid(p.metadata)
				AND COALESCE(json_extract(p.metadata, '$.childSessionId'),
					json_extract(p.metadata, '$.sessionId')) = ${sessionId}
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

/**
 * 5dwwx.32.4: a subagent's step, started at `at`, or its progress, is progress for every open Task
 * row above it, so a Task card dates its quiet from its whole family and names its newest step. A
 * Task's own pings are not progress; its caller leaves them out. Returns the messages written.
 */
export const creditFamily = (
	partId: string,
	at: number,
	step: boolean,
	version: number,
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const written = yield* sql<{ message_id: string }>`
			WITH RECURSIVE ancestors(id) AS (
				SELECT parent_tool_id FROM message_parts WHERE id = ${partId}
				UNION SELECT p.parent_tool_id FROM message_parts p JOIN ancestors a ON p.id = a.id
			)
			UPDATE message_parts
			SET family_progress_at = MAX(COALESCE(family_progress_at, 0), ${at}),
				family_step_id = CASE WHEN ${step ? 1 : 0} THEN ${partId} ELSE family_step_id END,
				version = ${version}
			WHERE id IN (SELECT id FROM ancestors) AND ended_at IS NULL
			RETURNING message_id`;
		return written.map((row) => row.message_id);
	});

/**
 * conduit-test-819ve.26: a thinking part just inserted takes its Run as a tool row does, so its
 * Run's end or its runner scope's end closes it when nothing else does.
 */
export const stampThinkingRun = (sessionId: string, partId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const parent = yield* parentTask(sessionId);
		yield* sql`UPDATE message_parts SET run_id = COALESCE(
				(SELECT active_run_id FROM run_ledger_sessions WHERE session_id = ${sessionId}),
				${parent.run_id})
			WHERE id = ${partId}`;
	});

/**
 * D64 (5dwwx.4): the session's open tool rows for a silence reading, each quiet since its last
 * progress or, without any, its start. A backgrounded row runs beside the Run by design, so it is
 * left out: it neither holds off the model's 2 minutes nor reads as hung. A subagent's rows live in
 * its own session; a Task row names its subagent session (5dwwx.5) under `childSessionId`, or
 * OpenCode's `sessionId`.
 */
export const quietTools = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		return yield* sql<QuietTool & { subagent: string | null }>`
			SELECT p.id AS toolId, COALESCE(p.tool_name, 'Tool') AS name,
				COALESCE(p.started_at, p.created_at) AS startedAt,
				COALESCE(p.last_progress_at, p.started_at, p.created_at) AS quietSince,
				CASE WHEN json_valid(p.metadata) THEN COALESCE(json_extract(p.metadata, '$.childSessionId'),
					json_extract(p.metadata, '$.sessionId')) END AS subagent
			FROM message_parts p JOIN messages m ON m.id = p.message_id
			WHERE m.session_id = ${sessionId} AND p.type = 'tool' AND p.ended_at IS NULL
				AND NOT COALESCE(json_valid(p.metadata)
					AND json_extract(p.metadata, '$.backgrounded') = 1, 0)
			ORDER BY startedAt, p.id`;
	});
