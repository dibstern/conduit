import { receiptStatusOfOutboxRow } from "../../src/lib/provider/orchestration-read-model.js";

/**
 * A trigger that records in `table` each command whose receipt comes to read one of `statuses`. The
 * receipt's side-effect status is read from its outbox row (5dwwx.42), so the trigger watches that row.
 */
export const recordReceiptReadings = (
	table: string,
	statuses: readonly string[],
) => `CREATE TRIGGER record_${table} AFTER UPDATE ON provider_command_outbox
	WHEN (${receiptStatusOfOutboxRow("NEW")}) IN (${statuses.map((status) => `'${status}'`).join(", ")})
		AND (${receiptStatusOfOutboxRow("NEW")}) IS NOT (${receiptStatusOfOutboxRow("OLD")})
	BEGIN INSERT INTO ${table} VALUES (NEW.command_id); END;`;
