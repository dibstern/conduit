/**
 * Reads of the Run Ledger's decided log for tests. The log stores each decision's changed records
 * (AMENDMENT-2026-12-09-DECIDED-RECORDS), so a Run's end is the decision that first sets, or
 * changes, its Run record's `ended`. Bind the session id as the one parameter.
 */
export const LEDGER_ENDS_SQL = `
	SELECT run_id AS runId, json_extract(ended, '$.outcome') AS outcome,
		json_extract(ended, '$.reason.tag') AS reason,
		json_extract(ended, '$.reason.forced') AS forced,
		json_extract(ended, '$.reason.code') AS code
	FROM (
		SELECT e.entry_seq, json_extract(c.value, '$.value.runId') AS run_id,
			json_extract(c.value, '$.value.ended') AS ended,
			LAG(json_extract(c.value, '$.value.ended')) OVER (
				PARTITION BY json_extract(c.value, '$.value.runId') ORDER BY e.entry_seq
			) AS was
		FROM run_ledger_entries e, json_each(e.changes_json) c
		WHERE e.session_id = ? AND json_extract(c.value, '$.kind') = 'run'
	)
	WHERE ended IS NOT NULL AND ended IS NOT was
	ORDER BY entry_seq`;
