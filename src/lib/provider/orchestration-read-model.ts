import { Data, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import {
	DURABLE_COMMAND_RECEIPT_STATUSES,
	type DurableCommandReceiptStatus,
} from "./orchestration-command-contracts.js";

export type CommandReceiptStatus = DurableCommandReceiptStatus;

class UnknownCommandReceiptStatus extends Data.TaggedError(
	"UnknownCommandReceiptStatus",
)<{
	readonly status: string;
}> {
	get message(): string {
		return `Unknown command receipt status: ${this.status}`;
	}
}

const RECEIPT_STATUS_OF_ROW = `CASE WHEN row.status = 'completed' THEN 'side_effect_completed'
	WHEN row.status IN ('failed', 'cancelled') OR (row.status = 'retryable_failed'
		AND row.effect_type = 'send_turn' AND row.error_code IS NOT NULL) THEN 'side_effect_failed'
	ELSE 'side_effect_requested' END`;

/** The receipt status an outbox row (`row` names it in the query) reads as; see COMMAND_RECEIPTS_AS_READ. */
export const receiptStatusOfOutboxRow = (row: string) =>
	RECEIPT_STATUS_OF_ROW.replaceAll("row.", `${row}.`);

/**
 * `command_receipts` as read, a FROM source: `FROM ${sql.literal(COMMAND_RECEIPTS_AS_READ)} receipt`
 * (5dwwx.42). The command commit stores only the receipt's insert-time disposition. Once the command
 * has an outbox row, its latest (MAX request_sequence) gives the side-effect status and error_code: a
 * completed row reads completed; failed and cancelled read failed; a send's retryable failure reads
 * failed, since Resume dispatches it again, while a control's reads requested, as the reactor retries it.
 * A send requeued for replay (a retryable end with no error_code) reads requested: it has not failed.
 */
export const COMMAND_RECEIPTS_AS_READ = `(SELECT receipt.command_id, receipt.session_id,
	receipt.result_sequence, receipt.error, receipt.created_at, receipt.command_type, receipt.project_key,
	receipt.fingerprint_hash, receipt.fingerprint_version, receipt.accepted_sequence,
	receipt.side_effect_sequence, receipt.updated_at,
	CASE WHEN latest.request_sequence IS NULL THEN receipt.status
		ELSE ${receiptStatusOfOutboxRow("latest")} END AS status,
	CASE WHEN latest.request_sequence IS NULL THEN receipt.error_code ELSE latest.error_code END AS error_code
	FROM command_receipts receipt LEFT JOIN provider_command_outbox latest
		ON latest.command_id = receipt.command_id AND latest.project_key = receipt.project_key
		AND latest.request_sequence = (SELECT MAX(request_sequence) FROM provider_command_outbox
			WHERE command_id = receipt.command_id AND project_key = receipt.project_key))`;

export type CommandTombstoneScopeKind =
	| "project"
	| "session"
	| "turn"
	| "interaction";

export interface CommandReceiptSnapshot {
	readonly projectId: string;
	readonly commandId: string;
	readonly sessionId: string;
	readonly status: CommandReceiptStatus;
	readonly resultSequence?: number;
	readonly error?: string;
	readonly createdAt: number;
}

export interface CommandReadModelSnapshot {
	/** Undefined for the daemon-wide command view. */
	readonly projectId?: string | undefined;
	readonly lastEventSequence: number;
	readonly receipts: ReadonlyMap<string, CommandReceiptSnapshot>;
	readonly tombstones: ReadonlySet<string>;
}

interface CommandReceiptRow {
	readonly project_key: string;
	readonly command_id: string;
	readonly session_id: string;
	readonly status: string;
	readonly result_sequence: number | null;
	readonly error: string | null;
	readonly created_at: number;
}

interface LastSequenceRow {
	readonly last_sequence: number | null;
}

function tombstoneKey(
	scopeKind: CommandTombstoneScopeKind,
	scopeId: string,
	projectId?: string,
): string {
	return projectId === undefined
		? `${scopeKind}:${scopeId}`
		: JSON.stringify([projectId, scopeKind, scopeId]);
}

export function isCommandScopeTombstoned(
	snapshot: CommandReadModelSnapshot,
	scopeKind: CommandTombstoneScopeKind,
	scopeId: string,
	projectId = snapshot.projectId,
): boolean {
	return snapshot.tombstones.has(
		tombstoneKey(
			scopeKind,
			scopeId,
			snapshot.projectId === undefined ? projectId : undefined,
		),
	);
}

function toCommandReceiptStatus(status: string): CommandReceiptStatus {
	if (
		DURABLE_COMMAND_RECEIPT_STATUSES.includes(status as CommandReceiptStatus)
	) {
		return status as CommandReceiptStatus;
	}
	throw new UnknownCommandReceiptStatus({ status });
}

function rowToReceipt(row: CommandReceiptRow): CommandReceiptSnapshot {
	return {
		projectId: row.project_key,
		commandId: row.command_id,
		sessionId: row.session_id,
		status: toCommandReceiptStatus(row.status),
		...(row.result_sequence != null
			? { resultSequence: row.result_sequence }
			: {}),
		...(row.error != null ? { error: row.error } : {}),
		createdAt: row.created_at,
	};
}

export interface CommandReceiptCheck {
	readonly projectId: string;
	readonly status: CommandReceiptStatus;
	readonly fingerprintHash: string | undefined;
	/** Scheme version the stored hash was computed under. Hashes are only
	 * comparable within a version; a mismatch means the stored hash cannot be
	 * trusted to equal a freshly computed one. */
	readonly fingerprintVersion: number | undefined;
}

export class CommandReadModelRepository {
	constructor(
		private readonly sql: SqlClient.SqlClient,
		private readonly projectId?: string,
	) {}

	/**
	 * Narrow point read of a single command receipt for the durable dedupe /
	 * fingerprint-mismatch decision. Returns the durable status and the stored
	 * effective-dispatch fingerprint, or `undefined` if no receipt exists.
	 */
	checkReceipt(
		commandId: string,
	): Effect.Effect<CommandReceiptCheck | undefined, SqlError> {
		return this.sql<{
			readonly project_key: string;
			readonly status: string;
			readonly fingerprint_hash: string | null;
			readonly fingerprint_version: number | null;
		}>`SELECT project_key, status, fingerprint_hash, fingerprint_version FROM ${this.sql.literal(COMMAND_RECEIPTS_AS_READ)} receipt WHERE command_id = ${commandId}`.pipe(
			Effect.map(([row]) =>
				row
					? {
							projectId: row.project_key,
							status: toCommandReceiptStatus(row.status),
							fingerprintHash: row.fingerprint_hash ?? undefined,
							fingerprintVersion: row.fingerprint_version ?? undefined,
						}
					: undefined,
			),
		);
	}

	bootstrap(): Effect.Effect<CommandReadModelSnapshot, SqlError> {
		return Effect.all({
			receiptRows: this.sql<CommandReceiptRow>`
				SELECT project_key, command_id, session_id, status, result_sequence, error, created_at
				FROM ${this.sql.literal(COMMAND_RECEIPTS_AS_READ)} receipt
				WHERE ${this.projectId === undefined ? this.sql`1 = 1` : this.sql`project_key = ${this.projectId}`}
				ORDER BY command_id`,
			lastSequence: this.sql<LastSequenceRow>`
				SELECT MAX(sequence) AS last_sequence FROM events`,
			tombstoneRows: this.sql<{
				readonly project_key: string;
				readonly scope_kind: string;
				readonly scope_id: string;
			}>`SELECT project_key, scope_kind, scope_id FROM provider_command_tombstones
				WHERE ${this.projectId === undefined ? this.sql`1 = 1` : this.sql`project_key = ${this.projectId}`}`,
		}).pipe(
			Effect.map(({ receiptRows, lastSequence, tombstoneRows }) => ({
				projectId: this.projectId,
				lastEventSequence: lastSequence[0]?.last_sequence ?? 0,
				receipts: new Map(
					receiptRows.map((row) => {
						const receipt = rowToReceipt(row);
						return [receipt.commandId, receipt];
					}),
				),
				tombstones: new Set(
					tombstoneRows.map((row) =>
						tombstoneKey(
							row.scope_kind as CommandTombstoneScopeKind,
							row.scope_id,
							this.projectId === undefined ? row.project_key : undefined,
						),
					),
				),
			})),
		);
	}
}
