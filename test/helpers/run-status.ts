/**
 * A session's busy or idle as conduit derives it (openRuns, session-activity.ts): the Run Ledger's
 * active Run, or a subagent child's own open Run. Sessions store no status (5dwwx.38), so a test
 * reading a store selects this over the unaliased `sessions` row in scope.
 */
export const RUN_STATUS = `CASE WHEN EXISTS (SELECT 1 FROM run_ledger_sessions ledger
	WHERE ledger.session_id = sessions.id AND ledger.active_run_id IS NOT NULL)
	OR (sessions.parent_id IS NOT NULL AND sessions.side_thread = 0 AND EXISTS (
		SELECT 1 FROM provider_runs run
		WHERE run.session_id = sessions.id AND run.status IN ('pending', 'running')))
	THEN 'busy' ELSE 'idle' END`;

/** One session's busy or idle, bound to its id. */
export const RUN_STATUS_OF_SESSION = `SELECT ${RUN_STATUS} AS status FROM sessions WHERE id = ?`;

/**
 * The status the provider last reported for the `sessions` row in scope: its latest session.status
 * event. For sessions whose work opens no Run conduit tracks (a Cursor background child, an OpenCode
 * turn seen only as a busy report), this is what the provider said, not conduit's busy.
 */
export const REPORTED_STATUS = `(SELECT json_extract(reported.data, '$.status') FROM events reported
	WHERE reported.session_id = sessions.id AND reported.type = 'session.status'
	ORDER BY reported.sequence DESC LIMIT 1)`;
