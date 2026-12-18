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

/** Credits `at` to the open Task `taskId` and each open Task above it, naming `stepId` as their
 *  newest step if given and it started no earlier than the one they name, and passing over a Task
 *  with family progress after `staleBefore`. */
const creditTasks = (
	taskId: string,
	at: number,
	version: number,
	{
		stepId,
		staleBefore,
	}: { stepId: string | null; staleBefore: number | null },
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const written = yield* sql<{ message_id: string }>`
			WITH RECURSIVE ancestors(id) AS (
				SELECT ${taskId}
				UNION SELECT p.parent_tool_id FROM message_parts p JOIN ancestors a ON p.id = a.id
			)
			UPDATE message_parts
			SET family_progress_at = MAX(COALESCE(family_progress_at, 0), ${at}),
				family_step_id = CASE WHEN COALESCE((SELECT COALESCE(s.started_at, s.created_at)
						FROM message_parts s WHERE s.id = message_parts.family_step_id), 0)
					<= (SELECT COALESCE(s.started_at, s.created_at) FROM message_parts s WHERE s.id = ${stepId})
					THEN ${stepId} ELSE family_step_id END,
				version = ${version}
			WHERE id IN (SELECT id FROM ancestors) AND ended_at IS NULL
				AND (${staleBefore} IS NULL OR COALESCE(family_progress_at, 0) <= ${staleBefore})
			RETURNING message_id`;
		return written.map((row) => row.message_id);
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
		const [own] = yield* sql<{ parent_tool_id: string | null }>`
			SELECT parent_tool_id FROM message_parts WHERE id = ${partId}`;
		return own?.parent_tool_id
			? yield* creditTasks(own.parent_tool_id, at, version, {
					stepId: step ? partId : null,
					staleBefore: null,
				})
			: [];
	});

/**
 * 5dwwx.32.10: when Task row `taskId` first names its subagent, it adopts the subagent's tool rows
 * stamped before that (parent_tool_id NULL), and its family takes their newest progress, as
 * quietTools reads it, as if the link had come first. Returns the messages written.
 */
export const adoptSubagentRows = (taskId: string, version: number) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const subagent = sql.literal(TASK_SUBAGENT_SQL);
		const adopted = yield* sql<{
			id: string;
			step: string;
			stepAt: number;
			at: number;
		}>`
			SELECT p.id, COALESCE(s.id, p.id) AS step, COALESCE(s.started_at, s.created_at, 0) AS stepAt,
				CASE WHEN ${subagent} IS NULL
					THEN COALESCE(p.last_progress_at, p.started_at, p.created_at)
					ELSE MAX(COALESCE(p.started_at, p.created_at), COALESCE(p.family_progress_at, 0))
				END AS at
			FROM message_parts p JOIN messages m ON m.id = p.message_id
				LEFT JOIN message_parts s ON s.id = COALESCE(p.family_step_id, p.id)
			WHERE m.session_id = (SELECT ${subagent} FROM message_parts p WHERE p.id = ${taskId})
				AND p.type = 'tool' AND p.parent_tool_id IS NULL
			ORDER BY stepAt DESC`;
		const [newest] = adopted;
		if (newest === undefined) return [];
		yield* sql`UPDATE message_parts SET parent_tool_id = ${taskId}
			WHERE id IN ${sql.in(adopted.map((row) => row.id))}`;
		return yield* creditTasks(
			taskId,
			Math.max(...adopted.map((row) => row.at)),
			version,
			{ stepId: newest.step, staleBefore: null },
		);
	});

/** The card reads quiet in whole minutes, so output crediting its family this often never does. */
const OUTPUT_CREDIT_MS = 30_000;

/**
 * 5dwwx.32.7: a subagent's text or thinking, at `at`, is progress for every open Task row above it,
 * though not a step to name. A stream credits a Task only once its family has been quiet for
 * OUTPUT_CREDIT_MS, so it rewrites the Task and re-stamps its message twice a minute, not per delta.
 */
export const creditFamilyOutput = (
	sessionId: string,
	at: number,
	version: number,
) =>
	Effect.gen(function* () {
		const task = yield* parentTask(sessionId);
		return task.id === null
			? []
			: yield* creditTasks(task.id, at, version, {
					stepId: null,
					staleBefore: at - OUTPUT_CREDIT_MS,
				});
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

/** The subagent session a tool row `p` names, if it is a Task row (5dwwx.5): Claude's
 *  `childSessionId`, OpenCode's `sessionId`. A Task row's own tool.running is a ping. */
export const TASK_SUBAGENT_SQL = `CASE WHEN json_valid(p.metadata) THEN COALESCE(
	json_extract(p.metadata, '$.childSessionId'), json_extract(p.metadata, '$.sessionId')) END`;

/**
 * 5dwwx.32.8: each Task row above subagent session `sessionId`, with the session it lives in and
 * the subagent it names. Claude parents a nested subagent to the root, so these, not its session
 * row's parent_id, name the child on the path to each session above it.
 */
export const taskChain = (sessionId: string) =>
	Effect.gen(function* () {
		const task = yield* parentTask(sessionId);
		if (task.id === null) return [];
		const sql = yield* SqlClient.SqlClient;
		return yield* sql<{ session_id: string; subagent: string }>`
			WITH RECURSIVE chain(id) AS (
				SELECT ${task.id}
				UNION SELECT p.parent_tool_id FROM message_parts p JOIN chain c ON p.id = c.id
					WHERE p.parent_tool_id IS NOT NULL)
			SELECT m.session_id, ${sql.literal(TASK_SUBAGENT_SQL)} AS subagent FROM chain c
				JOIN message_parts p ON p.id = c.id JOIN messages m ON m.id = p.message_id`;
	});

/**
 * D64 (5dwwx.4): the session's open tool rows for a silence reading, each quiet since its last
 * progress or, without any, its start. A background row (ADR-0017) runs beside the Run by design, so it is
 * left out: it neither holds off the model's 2 minutes nor reads as hung. A subagent's rows live in
 * its own session. A Task row's own progress is only pings, so it is quiet since its family's
 * progress (5dwwx.32.1), which nested subagents credit through the Task rows above them.
 */
export const quietTools = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const subagent = sql.literal(TASK_SUBAGENT_SQL);
		return yield* sql<
			Omit<QuietTool, "subagent"> & { subagent: string | null }
		>`
			SELECT p.id AS toolId, COALESCE(p.tool_name, 'Tool') AS name,
				COALESCE(p.started_at, p.created_at) AS startedAt,
				CASE WHEN ${subagent} IS NULL
					THEN COALESCE(p.last_progress_at, p.started_at, p.created_at)
					ELSE MAX(COALESCE(p.started_at, p.created_at), COALESCE(p.family_progress_at, 0))
				END AS quietSince,
				${subagent} AS subagent
			FROM message_parts p JOIN messages m ON m.id = p.message_id
			WHERE m.session_id = ${sessionId} AND p.type = 'tool' AND p.ended_at IS NULL
				AND p.background = 0
			ORDER BY startedAt, p.id`;
	});
