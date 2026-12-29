import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import * as Migrator from "effect/sql/Migrator";
import type { SqlError } from "effect/sql/SqlError";
import { SCRATCH_PROJECT_SLUG } from "../../contracts/scratch-project.js";
import { evolve } from "../../session/new-worktree.js";
import {
	ATTACHMENT_STORE_MIGRATION,
	BACKFILL_COMPACTION_MESSAGES_MIGRATION,
	COMPACT_REDUNDANT_EVENTS_MIGRATION,
	CURRENT_EVENT_STORE_MIGRATION,
	DAEMON_STORE_IMPORTS_MIGRATION,
	DROP_ACTIVITIES_MIGRATION,
	DROP_EVENTS_SESSION_FK_MIGRATION,
	DURABLE_PROVIDER_COMMANDS_MIGRATION,
	EVENTS_FORKED_FROM_INDEX_MIGRATION,
	EVENTS_PARENT_ID_INDEX_MIGRATION,
	EVENTS_PROVIDER_IDENTITY_INDEXES_MIGRATION,
	EVENTS_SESSION_TYPE_INDEX_MIGRATION,
	EVENTS_UNSTAMPED_INDEX_MIGRATION,
	FORK_POINT_TIMESTAMP_MIGRATION,
	GOAL_CHECK_METADATA_MIGRATION,
	INPUT_DRAFTS_MIGRATION,
	LEGACY_FORKS_MIGRATION,
	MESSAGE_PART_METADATA_MIGRATION,
	MESSAGE_PART_READ_MIGRATION,
	MESSAGE_PART_SURFACING_MIGRATION,
	MESSAGE_PART_VERSIONS_MIGRATION,
	MESSAGE_PARTS_COMPACTION_TYPE_MIGRATION,
	MESSAGE_PARTS_FILE_TYPE_MIGRATION,
	MESSAGE_PARTS_RESULT_EVENT_SEQ_INDEX_MIGRATION,
	MESSAGE_TOMBSTONES_MIGRATION,
	MESSAGES_BACKFILLED_MIGRATION,
	MESSAGES_COMPLETED_AT_MIGRATION,
	MESSAGES_CONTEXT_TOKENS_MIGRATION,
	MESSAGES_CONTEXT_WINDOW_MIGRATION,
	MESSAGES_INPUT_ID_MIGRATION,
	MESSAGES_STEERED_MIGRATION,
	PAGE_PREVIEWS_MIGRATION,
	PAGES_MIGRATION,
	PENDING_APPROVALS_VERSION_MIGRATION,
	PENDING_INPUTS_MIGRATION,
	PROJECT_PROVENANCE_MIGRATION,
	PROJECT_TREE_DATA_MIGRATION,
	PROJECTION_FAILURES_MIGRATION,
	PROMPT_PROVIDER_REFERENCE_MIGRATION,
	PROVIDER_CONTROL_PROCESS_MIGRATION,
	READ_MODEL_COUNTER_MIGRATION,
	READ_MODEL_VERSION_MIGRATION,
	READ_STATE_TO_TURN_ENDS_MIGRATION,
	readMigrationSql,
	SENT_ALERTS_MIGRATION,
	SESSION_ATTENTION_MIGRATION,
	SESSION_CASCADE_DELETES_MIGRATION,
	SESSION_DRAFT_DELETE_MIGRATION,
	SESSION_GIT_PUBLICATION_MIGRATION,
	SESSION_GIT_PUBLISHED_MIGRATION,
	SESSION_GOALS_MIGRATION,
	SESSION_PICK_BACKFILL_MIGRATION,
	SESSION_PROJECT_SCOPE_MIGRATION,
	SESSION_SIDEBAR_MIGRATION,
	SESSION_SIDEBAR_TOMBSTONES_MIGRATION,
	SESSIONS_ARCHIVED_MIGRATION,
	SESSIONS_AUTO_SETTLE_MIGRATION,
	SESSIONS_CLAUDE_WORKTREE_STATE_MIGRATION,
	SESSIONS_DIFF_BASE_MIGRATION,
	SESSIONS_FORKED_FROM_MIGRATION,
	SESSIONS_GOAL_STUCK_MIGRATION,
	SESSIONS_HISTORY_COMPLETE_MIGRATION,
	SESSIONS_JEV_MIGRATION,
	SESSIONS_LAST_TURN_END_INPUT_ID_MIGRATION,
	SESSIONS_LAST_TURN_ERROR_MIGRATION,
	SESSIONS_LIMIT_RECOVERY_MIGRATION,
	SESSIONS_LINEAGE_MIGRATION,
	SESSIONS_MARKED_UNREAD_MIGRATION,
	SESSIONS_MODEL_SETTINGS_MIGRATION,
	SESSIONS_PENDING_REWIND_MIGRATION,
	SESSIONS_PERMISSION_MODE_MIGRATION,
	SESSIONS_READ_AT_MIGRATION,
	SESSIONS_RESUMES_MIGRATION,
	SESSIONS_SETTLED_PINNED_MIGRATION,
	SESSIONS_SETTLED_SHELF_INDEX_MIGRATION,
	SESSIONS_SIDE_THREAD_MIGRATION,
	SESSIONS_SNOOZED_MIGRATION,
	SESSIONS_WORKSPACE_HINT_MIGRATION,
	SESSIONS_WORKSPACE_MIGRATION,
	STARTUP_RESTORE_INDEXES_MIGRATION,
	STORE_IDENTITY_MIGRATION,
	SURFACING_MARKS_MIGRATION,
	TOOL_CALL_INDEX_MIGRATION,
	TOOL_RESULT_EVENT_REFS_MIGRATION,
	TURN_MODEL_EXECUTION_MIGRATION,
	TURN_RECAPS_MIGRATION,
	TURN_REQUEST_SETTINGS_MIGRATION,
} from "../schema.js";
import {
	NEVER_CUT_TOOL_NAMES,
	PREVIEW_CODE_POINTS,
} from "../tool-wire-projection.js";
import { convertLegacyLedgers } from "./run-ledger-conversion.js";
import { refreshSidebar, rerootSession } from "./sidebar-projection.js";

export const EFFECT_SQL_MIGRATIONS_TABLE = "effect_sql_migrations";

const baselineMigrationSql = readMigrationSql(CURRENT_EVENT_STORE_MIGRATION);
const messagePartMetadataMigrationSql = readMigrationSql(
	MESSAGE_PART_METADATA_MIGRATION,
);
const durableProviderCommandsMigrationSql = readMigrationSql(
	DURABLE_PROVIDER_COMMANDS_MIGRATION,
);
const dropEventsSessionFkMigrationSql = readMigrationSql(
	DROP_EVENTS_SESSION_FK_MIGRATION,
);
const messagePartsFileTypeMigrationSql = readMigrationSql(
	MESSAGE_PARTS_FILE_TYPE_MIGRATION,
);
const messagePartsCompactionTypeMigrationSql = readMigrationSql(
	MESSAGE_PARTS_COMPACTION_TYPE_MIGRATION,
);
const messagesContextWindowMigrationSql = readMigrationSql(
	MESSAGES_CONTEXT_WINDOW_MIGRATION,
);
const turnModelExecutionMigrationSql = readMigrationSql(
	TURN_MODEL_EXECUTION_MIGRATION,
);
const sessionsPermissionModeMigrationSql = readMigrationSql(
	SESSIONS_PERMISSION_MODE_MIGRATION,
);
const projectionFailuresMigrationSql = readMigrationSql(
	PROJECTION_FAILURES_MIGRATION,
);
const sessionCascadeDeletesMigrationSql = readMigrationSql(
	SESSION_CASCADE_DELETES_MIGRATION,
);
const sessionsReadAtMigrationSql = readMigrationSql(SESSIONS_READ_AT_MIGRATION);
const sessionsLastTurnErrorMigrationSql = readMigrationSql(
	SESSIONS_LAST_TURN_ERROR_MIGRATION,
);
const backfillCompactionMessagesMigrationSql = readMigrationSql(
	BACKFILL_COMPACTION_MESSAGES_MIGRATION,
);

const sessionsSettledPinnedMigrationSql = readMigrationSql(
	SESSIONS_SETTLED_PINNED_MIGRATION,
);
const sessionsSnoozedMigrationSql = readMigrationSql(
	SESSIONS_SNOOZED_MIGRATION,
);
const sessionsAutoSettleMigrationSql = readMigrationSql(
	SESSIONS_AUTO_SETTLE_MIGRATION,
);
const sessionsMarkedUnreadMigrationSql = readMigrationSql(
	SESSIONS_MARKED_UNREAD_MIGRATION,
);
const sessionAttentionMigrationSql = readMigrationSql(
	SESSION_ATTENTION_MIGRATION,
);
const readStateToTurnEndsMigrationSql = readMigrationSql(
	READ_STATE_TO_TURN_ENDS_MIGRATION,
);

const expectedTableColumns = {
	command_receipts: [
		"command_id",
		"session_id",
		"status",
		"result_sequence",
		"error",
		"created_at",
		"command_type",
		"project_key",
		"fingerprint_hash",
		"fingerprint_version",
		"accepted_sequence",
		"side_effect_sequence",
		"error_code",
		"updated_at",
	],
	events: [
		"sequence",
		"event_id",
		"session_id",
		"stream_version",
		"type",
		"data",
		"metadata",
		"provider",
		"created_at",
		"project_id",
	],
	input_drafts: [
		"draft_key",
		"project_id",
		"kind",
		"text",
		"updated_at",
		"promoted_session_id",
	],
	message_parts: [
		"id",
		"message_id",
		"type",
		"text",
		"tool_name",
		"call_id",
		"input",
		"result",
		"duration",
		"status",
		"sort_order",
		"created_at",
		"updated_at",
		"metadata",
	],
	messages: [
		"id",
		"session_id",
		"turn_id",
		"role",
		"text",
		"cost",
		"tokens_in",
		"tokens_out",
		"tokens_cache_read",
		"tokens_cache_write",
		"is_streaming",
		"is_inherited",
		"last_applied_seq",
		"created_at",
		"updated_at",
		"context_window",
	],
	pending_approvals: [
		"id",
		"session_id",
		"turn_id",
		"type",
		"status",
		"tool_name",
		"input",
		"decision",
		"always",
		"created_at",
		"resolved_at",
	],
	projection_failures: [
		"id",
		"projector_name",
		"event_sequence",
		"event_type",
		"session_id",
		"error",
		"failed_at",
	],
	projector_cursors: ["projector_name", "last_applied_seq", "updated_at"],
	provider_command_interactions: [
		"project_key",
		"session_id",
		"interaction_id",
		"turn_id",
		"kind",
		"status",
		"request_sequence",
		"result_sequence",
		"created_at",
		"updated_at",
		"tombstoned_at",
		"tombstone_reason",
		"retain_until",
	],
	provider_command_meta: [
		"project_key",
		"last_applied_sequence",
		"schema_version",
		"rebuilt_at",
	],
	provider_command_outbox: [
		"request_sequence",
		"command_id",
		"project_key",
		"session_id",
		"provider_id",
		"effect_type",
		"payload_json",
		"status",
		"attempt_count",
		"result_sequence",
		"error_code",
		"next_attempt_at",
		"requested_at",
		"updated_at",
	],
	provider_command_sessions: [
		"project_key",
		"session_id",
		"provider_id",
		"provider_kind",
		"provider_session_id",
		"status",
		"active_turn_id",
		"last_sequence",
		"created_at",
		"updated_at",
		"tombstoned_at",
		"tombstone_reason",
		"retain_until",
	],
	provider_command_tombstones: [
		"project_key",
		"scope_kind",
		"scope_id",
		"session_id",
		"turn_id",
		"causation_command_id",
		"event_sequence",
		"reason_code",
		"tombstoned_at",
		"retain_until",
		"details_json",
	],
	provider_command_turns: [
		"project_key",
		"session_id",
		"turn_id",
		"command_id",
		"status",
		"user_message_id",
		"assistant_message_id",
		"side_effect_sequence",
		"result_sequence",
		"error_code",
		"created_at",
		"updated_at",
		"tombstoned_at",
		"tombstone_reason",
		"retain_until",
	],
	provider_state: ["session_id", "key", "value"],
	session_providers: [
		"id",
		"session_id",
		"provider",
		"provider_sid",
		"status",
		"activated_at",
		"deactivated_at",
	],
	sessions: [
		"id",
		"provider",
		"provider_sid",
		"title",
		"status",
		"parent_id",
		"fork_point_event",
		"last_message_at",
		"created_at",
		"updated_at",
		"permission_mode",
		"read_at",
		"last_turn_error_at",
		"settled_at",
		"pinned_at",
		"snoozed_at",
		"snoozed_until",
		"woken_at",
		"woken_reason",
		"unsettled_at",
		"auto_settle_disabled_at",
		"settled_automatically",
		"version",
		"fork_point_timestamp",
		"fork_point_message_id",
		"marked_unread_at",
		"last_turn_end_version",
		"seen_version",
		"pending_rewind_message_id",
		"forked_from",
		"archived_at",
		"archived_automatically",
		"unarchived_at",
	],
	tool_content: ["tool_id", "session_id", "content", "created_at"],
	turns: [
		"id",
		"session_id",
		"state",
		"user_message_id",
		"assistant_message_id",
		"cost",
		"tokens_in",
		"tokens_out",
		"requested_at",
		"started_at",
		"completed_at",
		"requested_model",
		"expected_model",
		"actual_model",
		"effort",
		"context_window",
	],
} as const;

const expectedTableNames = Object.keys(expectedTableColumns)
	.filter((name) => name !== "input_drafts")
	.sort();
const durableProviderCommandTableNames = [
	"provider_command_interactions",
	"provider_command_meta",
	"provider_command_outbox",
	"provider_command_sessions",
	"provider_command_tombstones",
	"provider_command_turns",
] as const;
const durableProviderCommandTableNameSet = new Set<string>(
	durableProviderCommandTableNames,
);
const preProjectionFailuresTableNames = expectedTableNames.filter(
	(name) => name !== "projection_failures",
);
const preDurableProviderCommandTableNames =
	preProjectionFailuresTableNames.filter(
		(name) => !durableProviderCommandTableNameSet.has(name),
	);
// Tables added after the baseline, which the synchronous registry may have
// created before the migrator looks. Treated as allowed extras rather than part
// of any baseline shape, exactly as 0012's `version` columns and their indexes
// are — otherwise every new table would need its own whole-schema variant.
const postBaselineTableNames = new Set<string>([
	// Legacy stores still have this retired projection until migration 56.
	"activities",
	"read_model_counter", // 0013
	"sent_alerts", // 0015
	"message_tombstones", // 0029
	"session_goal_checks", // 0030
	"pending_inputs", // 0041
	"input_drafts", // 0066
]);
const preDurableCommandReceiptColumns =
	expectedTableColumns.command_receipts.slice(0, 6);

const expectedIndexNames = [
	"idx_activities_session_created",
	"idx_activities_session_kind",
	"idx_activities_tone",
	"idx_activities_turn",
	"idx_command_receipts_project",
	"idx_command_receipts_session",
	"idx_events_session_seq",
	"idx_events_session_version",
	"idx_events_type",
	"idx_message_parts_message",
	"idx_messages_session_created",
	"idx_messages_turn",
	"idx_pending_approvals_pending",
	"idx_pending_approvals_session_status",
	"idx_provider_command_outbox_status",
	"idx_provider_command_tombstones_session",
	"idx_provider_command_turns_session",
	"idx_session_providers_active",
	"idx_session_providers_session",
	"idx_sessions_parent",
	"idx_sessions_provider",
	"idx_sessions_updated",
	"idx_tool_content_session",
	"idx_turns_assistant_message",
	"idx_turns_session_requested",
] as const;
const durableProviderCommandIndexNames = [
	"idx_command_receipts_project",
	"idx_provider_command_outbox_status",
	"idx_provider_command_tombstones_session",
	"idx_provider_command_turns_session",
] as const;
const durableProviderCommandIndexNameSet = new Set<string>(
	durableProviderCommandIndexNames,
);
const preDurableProviderCommandIndexNames = expectedIndexNames.filter(
	(name) => !durableProviderCommandIndexNameSet.has(name),
);

const migrationKeyPattern = /^(\d+)_(.+)$/;

function migrationRegistryError(message: string): Migrator.MigrationError {
	return new Migrator.MigrationError({
		kind: "BadState",
		message,
	});
}

function splitSqlStatements(sqlText: string): readonly string[] {
	return sqlText
		.split(/;\s*(?:\r?\n|$)/)
		.map((statement) => statement.trim())
		.filter((statement) => statement.length > 0);
}

/**
 * Columns that post-baseline migrations append to `sessions`, in the order the
 * migrations add them. Keep appending here; nothing else needs to change when a
 * new one lands.
 */
const appendedSessionColumns = [
	"permission_mode",
	"read_at",
	"last_turn_error_at",
	"settled_at",
	"pinned_at",
	"snoozed_at",
	"snoozed_until",
	"woken_at",
	"woken_reason",
	"unsettled_at",
	"auto_settle_disabled_at",
	"settled_automatically",
	"version",
	"fork_point_timestamp",
	"fork_point_message_id",
	"marked_unread_at",
	"last_turn_end_version",
	"seen_version",
	"goal_state",
	"model_id",
	"model_provider",
	"variant",
	"context_window",
	"side_thread",
	"limit_recovery",
	"resumes",
	"root_id",
	"workspace",
	"last_turn_end_input_id",
	"claude_worktree_state",
	"workspace_hint",
	"workspace_hint_sequence",
	"pending_rewind_message_id",
	"project_id",
	"forked_from",
	"archived_at",
	"archived_automatically",
	"unarchived_at",
	"goal_stuck",
	"jev",
	"diff_base",
	"agent",
	"launched_by",
	"launch_kind",
	"launch_started_at",
	"launch_ready_at",
	"launch_branch",
	"worktree_markers",
	"new_worktree",
	"family_version",
] as const;

function sameStrings(
	actual: readonly string[],
	expected: readonly string[],
): boolean {
	if (actual.length !== expected.length) return false;
	return actual.every((value, index) => value === expected[index]);
}

const executeSqlStatements = (
	sqlText: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		for (const statement of splitSqlStatements(sqlText)) {
			yield* sql.unsafe(statement);
		}
	});

const runAddColumnMigrationIfMissing = (
	tableName: string,
	columnName: string,
	sqlText: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql.unsafe<{ name: string }>(
			`PRAGMA table_info(${tableName})`,
		);
		if (columns.some((column) => column.name === columnName)) return;

		yield* executeSqlStatements(sqlText);
	});

const failSchemaMismatch = (
	message: string,
): Effect.Effect<never, Migrator.MigrationError> =>
	Effect.fail(migrationRegistryError(message));

const verifyExistingBaselineSchema: Effect.Effect<
	void,
	SqlError | Migrator.MigrationError,
	SqlClient.SqlClient
> = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const tables = yield* sql<{ name: string }>`
		SELECT name FROM sqlite_master
		WHERE type='table'
			AND name NOT LIKE 'sqlite_%'
			AND name NOT IN ('_migrations', ${EFFECT_SQL_MIGRATIONS_TABLE})
		ORDER BY name`;
	const actualTableNames = tables.map((row) => row.name);
	const baselineTableNames = actualTableNames.filter(
		(name) => !postBaselineTableNames.has(name),
	);
	const knownTableShape =
		sameStrings(baselineTableNames, expectedTableNames) ||
		sameStrings(baselineTableNames, preProjectionFailuresTableNames) ||
		sameStrings(baselineTableNames, preDurableProviderCommandTableNames);
	if (!knownTableShape) {
		return yield* failSchemaMismatch(
			`Existing event-store tables differ from baseline migration. Expected ${expectedTableNames.join(", ")}, got ${actualTableNames.join(", ")}`,
		);
	}

	const indexes = yield* sql<{ name: string }>`
		SELECT name FROM sqlite_master
		WHERE type='index' AND name NOT LIKE 'sqlite_%'
		ORDER BY name`;
	const actualIndexNames = indexes
		.map((row) => row.name)
		.filter((name) => name !== "idx_input_drafts_project");
	const knownIndexShape =
		sameStrings(actualIndexNames, expectedIndexNames) ||
		sameStrings(
			actualIndexNames,
			[
				...expectedIndexNames,
				"idx_sessions_version",
				"idx_messages_version",
			].sort(),
		) ||
		sameStrings(actualIndexNames, preDurableProviderCommandIndexNames);
	if (!knownIndexShape) {
		return yield* failSchemaMismatch(
			`Existing event-store indexes differ from baseline migration. Expected ${expectedIndexNames.join(", ")}, got ${actualIndexNames.join(", ")}`,
		);
	}

	for (const [tableName, expectedColumns] of Object.entries(
		expectedTableColumns,
	)) {
		if (
			(durableProviderCommandTableNameSet.has(tableName) ||
				tableName === "projection_failures" ||
				postBaselineTableNames.has(tableName)) &&
			!actualTableNames.includes(tableName)
		) {
			continue;
		}
		const columns = yield* sql.unsafe<{ name: string }>(
			`PRAGMA table_info(${tableName})`,
		);
		const actualColumns = columns.map((column) => column.name);
		const matchesKnownSchema =
			sameStrings(actualColumns, expectedColumns) ||
			// The pre-provenance event schema lacks the final project_id column.
			(tableName === "events" &&
				sameStrings(actualColumns, expectedColumns.slice(0, -1))) ||
			((tableName === "sessions" || tableName === "messages") &&
				sameStrings(actualColumns, [...expectedColumns, "version"])) ||
			(tableName === "command_receipts" &&
				sameStrings(actualColumns, preDurableCommandReceiptColumns)) ||
			(tableName === "message_parts" &&
				sameStrings(
					actualColumns,
					expectedColumns.filter((column) => column !== "metadata"),
				)) ||
			(tableName === "messages" &&
				sameStrings(
					actualColumns,
					expectedColumns.filter((column) => column !== "context_window"),
				)) ||
			// A database at an older migration level is missing a SUFFIX of the
			// expected columns, because ALTER TABLE ADD COLUMN always appends. So
			// accept any prefix that is short by no more than the number of columns
			// later migrations add. Enumerating which combination is absent instead
			// doubles the branches here every time a column is added, and the
			// non-prefix combinations it admits are unreachable anyway: migrations
			// run in order, so `read_at` cannot exist without `permission_mode`.
			(tableName === "sessions" &&
				sameStrings(
					actualColumns,
					expectedColumns.slice(0, actualColumns.length),
				) &&
				expectedColumns.length - actualColumns.length <=
					appendedSessionColumns.length) ||
			(tableName === "turns" &&
				sameStrings(
					actualColumns,
					expectedColumns.slice(0, actualColumns.length),
				) &&
				expectedColumns.length - actualColumns.length <= 5);
		if (!matchesKnownSchema) {
			return yield* failSchemaMismatch(
				`Existing event-store columns differ for ${tableName}. Expected ${expectedColumns.join(", ")}, got ${actualColumns.join(", ")}`,
			);
		}
	}
});

const runBaselineEventStoreMigration: Effect.Effect<
	void,
	SqlError | Migrator.MigrationError,
	SqlClient.SqlClient
> = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const existingTables = yield* sql<{ name: string }>`
		SELECT name FROM sqlite_master
		WHERE type='table'
			AND name NOT LIKE 'sqlite_%'
			AND name NOT IN ('_migrations', ${EFFECT_SQL_MIGRATIONS_TABLE})
		LIMIT 1`;

	if (existingTables.length === 0) {
		yield* executeSqlStatements(baselineMigrationSql);
		return;
	}

	yield* verifyExistingBaselineSchema;
});

const runMessagePartMetadataMigration = runAddColumnMigrationIfMissing(
	"message_parts",
	"metadata",
	messagePartMetadataMigrationSql,
);

const runDurableProviderCommandsMigration = runAddColumnMigrationIfMissing(
	"command_receipts",
	"fingerprint_hash",
	durableProviderCommandsMigrationSql,
);

const runDropEventsSessionFkMigration = executeSqlStatements(
	dropEventsSessionFkMigrationSql,
);
const runSessionCascadeDeletesMigration = executeSqlStatements(
	sessionCascadeDeletesMigrationSql,
);

const runMessagePartsFileTypeMigration = executeSqlStatements(
	messagePartsFileTypeMigrationSql,
);

const runMessagePartsCompactionTypeMigration = executeSqlStatements(
	messagePartsCompactionTypeMigrationSql,
);

const runMessagesContextWindowMigration = runAddColumnMigrationIfMissing(
	"messages",
	"context_window",
	messagesContextWindowMigrationSql,
);

const runTurnModelExecutionMigration: Effect.Effect<
	void,
	SqlError,
	SqlClient.SqlClient
> = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const columns = yield* sql.unsafe<{ name: string }>(
		"PRAGMA table_info(turns)",
	);
	const existing = new Set(columns.map((column) => column.name));
	const columnNames = ["requested_model", "expected_model", "actual_model"];
	const statements = splitSqlStatements(turnModelExecutionMigrationSql);
	for (const [index, columnName] of columnNames.entries()) {
		if (existing.has(columnName)) continue;
		const statement = statements[index];
		if (statement) yield* sql.unsafe(statement);
	}
});

const runSessionsPermissionModeMigration = runAddColumnMigrationIfMissing(
	"sessions",
	"permission_mode",
	sessionsPermissionModeMigrationSql,
);

const runSessionsReadAtMigration = runAddColumnMigrationIfMissing(
	"sessions",
	"read_at",
	sessionsReadAtMigrationSql,
);

const runSessionsLastTurnErrorMigration = runAddColumnMigrationIfMissing(
	"sessions",
	"last_turn_error_at",
	sessionsLastTurnErrorMigrationSql,
);

const runProjectionFailuresMigration: Effect.Effect<
	void,
	SqlError,
	SqlClient.SqlClient
> = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const columns = yield* sql.unsafe<{ name: string }>(
		"PRAGMA table_info(projection_failures)",
	);
	if (columns.length > 0) return;

	yield* executeSqlStatements(projectionFailuresMigrationSql);
});

const runReadModelVersionMigration = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const sessionColumns = yield* sql<{
		name: string;
	}>`PRAGMA table_info(sessions)`;
	const messageColumns = yield* sql<{
		name: string;
	}>`PRAGMA table_info(messages)`;
	// A database may have applied this SQL through the synchronous registry.
	if (
		sessionColumns.some((column) => column.name === "version") &&
		messageColumns.some((column) => column.name === "version")
	)
		return;
	yield* executeSqlStatements(readMigrationSql(READ_MODEL_VERSION_MIGRATION));
});

const runSentAlertsMigration = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	// A database may have applied this SQL through the synchronous registry.
	const existing = yield* sql<{
		name: string;
	}>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sent_alerts'`;
	if (existing.length > 0) return;
	yield* executeSqlStatements(readMigrationSql(SENT_ALERTS_MIGRATION));
});

const runReadModelCounterMigration = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	// A database may have applied this SQL through the synchronous registry.
	const existing = yield* sql<{
		name: string;
	}>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'read_model_counter'`;
	if (existing.length > 0) return;
	yield* executeSqlStatements(readMigrationSql(READ_MODEL_COUNTER_MIGRATION));
});

const runSessionsSettledPinnedMigration = runAddColumnMigrationIfMissing(
	"sessions",
	"pinned_at",
	sessionsSettledPinnedMigrationSql,
);

const runSessionsSnoozedMigration = runAddColumnMigrationIfMissing(
	"sessions",
	"woken_reason",
	sessionsSnoozedMigrationSql,
);

const runSessionsAutoSettleMigration: Effect.Effect<
	void,
	SqlError,
	SqlClient.SqlClient
> = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const columns = yield* sql.unsafe<{ name: string }>(
		"PRAGMA table_info(sessions)",
	);
	const existing = new Set(columns.map((column) => column.name));
	const names = [
		"unsettled_at",
		"auto_settle_disabled_at",
		"settled_automatically",
	];
	const statements = splitSqlStatements(sessionsAutoSettleMigrationSql);
	for (const [index, name] of names.entries()) {
		if (!existing.has(name)) {
			const statement = statements[index];
			if (statement) yield* sql.unsafe(statement);
		}
	}
});

const runSessionsMarkedUnreadMigration = runAddColumnMigrationIfMissing(
	"sessions",
	"marked_unread_at",
	sessionsMarkedUnreadMigrationSql,
);

/** 2026-07-15T00:00:00.000Z — midnight UTC of the day 0004_drop_events_session_fk shipped (b2b698c6). */
export const LEGACY_SKELETON_CUTOFF_MS = 1_784_073_600_000;
export const MAX_PURGEABLE_SKELETON_SESSIONS = 25;

/** Ids matching the legacy-skeleton predicate. Shared by the migration and the boot diagnostic. */
export const selectLegacySkeletonSessionIds: Effect.Effect<
	readonly string[],
	SqlError,
	SqlClient.SqlClient
> = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{ id: string }>`
			WITH RECURSIVE
			cohort(id, parent_id) AS (
				SELECT s.id, s.parent_id
				FROM sessions s
				WHERE s.created_at < ${LEGACY_SKELETON_CUTOFF_MS}
					AND s.provider = 'opencode'
					AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
			),
			-- Order by ancestry depth, descendants first. sessions.parent_id is a
			-- self-referencing FK, so deleting a forked parent while its child is
			-- still present raises FOREIGN KEY constraint failed. A raise here is
			-- not a local failure: it kills the migration, which rolls back the
			-- whole migrator run un-recorded and freezes the store at migration 9
			-- forever (see the circuit-breaker comment below).
			--
			-- depth < 64 is a cycle guard, and it is load-bearing. SQLite does NOT
			-- error on a cyclic recursive CTE — it loops forever. parent_id cycles
			-- are not prevented by the schema and are reachable, because the session
			-- projector can set parent_id on an already-existing row. This query runs
			-- on EVERY BOOT (migration plus the startup diagnostic), so one cyclic row
			-- without this bound hangs relay startup permanently, and no Effect error
			-- handler can catch a hang. The bound must stay above
			-- MAX_PURGEABLE_SKELETON_SESSIONS: reaching depth 64 needs 65+ cohort rows,
			-- which trips the threshold and deletes nothing, so truncation is
			-- unreachable in the delete path.
			ancestry(id, parent_id, depth) AS (
				SELECT id, parent_id, 0
				FROM cohort
				UNION ALL
				SELECT ancestry.id, parent.parent_id, ancestry.depth + 1
				FROM ancestry
				JOIN cohort parent ON parent.id = ancestry.parent_id
				WHERE ancestry.depth < 64
			)
			SELECT id
			FROM ancestry
			GROUP BY id
			ORDER BY MAX(depth) DESC, id`;
	return rows.map((row) => row.id);
});

const runPurgeLegacySkeletonSessionsMigration: Effect.Effect<
	void,
	SqlError,
	SqlClient.SqlClient
> = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const ids = yield* selectLegacySkeletonSessionIds;

	if (ids.length === 0) return;

	if (ids.length > MAX_PURGEABLE_SKELETON_SESSIONS) {
		// Deliberately does NOT fail, and must never be "corrected" to throw or
		// Effect.fail. @effect/sql inserts bookkeeping rows for all pending
		// migrations before any body runs (Migrator.js:114) and wraps the run in one
		// transaction (Migrator.js:129), and converts a failure into a defect
		// (Migrator.js:84). So failing here rolls back un-recorded and permanently
		// freezes the store at migration 9 on every subsequent boot — and as a defect
		// it escapes Effect.mapError at the call site. Loudness is provided instead by
		// the boot diagnostic in persistence-service.ts, which re-checks every boot
		// while the condition persists.
		yield* Effect.logError(
			`Legacy skeleton purge ABORTED: ${ids.length} sessions matched, above the ` +
				`${MAX_PURGEABLE_SKELETON_SESSIONS} safety threshold. Nothing was deleted. ` +
				`Matched session ids: ${ids.join(", ")}`,
		);
		return;
	}

	for (const id of ids) {
		// FK-safe delete order. messages and message_parts are INTENTIONALLY ABSENT
		// and must not be added to "complete" this list. Their FKs are the backstop:
		// this migration is unattended, irreversible hard-delete with no dry-run, so
		// if the predicate above is ever widened to match a session that actually has
		// messages, the DELETE below raises FOREIGN KEY constraint failed and the
		// transaction rolls back instead of quietly destroying real content. Deleting
		// messages here would remove exactly that protection.
		yield* sql`DELETE FROM activities WHERE session_id = ${id}`;
		yield* sql`DELETE FROM pending_approvals WHERE session_id = ${id}`;
		yield* sql`DELETE FROM turns WHERE session_id = ${id}`;
		yield* sql`DELETE FROM session_providers WHERE session_id = ${id}`;
		yield* sql`DELETE FROM tool_content WHERE session_id = ${id}`;
		yield* sql`DELETE FROM provider_state WHERE session_id = ${id}`;
		yield* sql`DELETE FROM command_receipts WHERE session_id = ${id}`;
		yield* sql`DELETE FROM provider_command_outbox WHERE session_id = ${id}`;
		yield* sql`DELETE FROM provider_command_interactions WHERE session_id = ${id}`;
		yield* sql`DELETE FROM provider_command_turns WHERE session_id = ${id}`;
		yield* sql`DELETE FROM provider_command_tombstones WHERE session_id = ${id}`;
		yield* sql`DELETE FROM provider_command_sessions WHERE session_id = ${id}`;
		yield* sql`DELETE FROM events WHERE session_id = ${id}`;
		yield* sql`DELETE FROM sessions WHERE id = ${id}`;
	}

	yield* Effect.logWarning(
		`Purged ${ids.length} legacy skeleton session(s) predating the ` +
			`2026-07-15 events FK drop (zero message rows). Session ids: ${ids.join(", ")}`,
	);
});

/**
 * Reconstructs the compaction rows the message projector never wrote, because it
 * did not declare session.compaction. Idempotent, so it is harmless on stores
 * the retired synchronous runner upgraded, which may already have run the same
 * SQL as its 0013.
 *
 * A read model missing its message tables is already broken beyond what a
 * backfill can repair, and refusing to migrate would turn that into a daemon
 * that will not start. Skip instead and leave it to the boot diagnostics.
 */
const runBackfillCompactionMessagesMigration: Effect.Effect<
	void,
	SqlError,
	SqlClient.SqlClient
> = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const tables = yield* sql<{ name: string }>`
		SELECT name FROM sqlite_master
		WHERE type = 'table' AND name IN ('messages', 'message_parts')`;
	if (tables.length < 2) return;

	yield* executeSqlStatements(backfillCompactionMessagesMigrationSql);
});

const runPurgeBackgroundShellSessionsMigration: Effect.Effect<
	void,
	SqlError,
	SqlClient.SqlClient
> = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	// Pre-da246483 local_bash tasks were incorrectly given child sessions. Freeze
	// the cohort before deleting its references. Content and descendant guards
	// must skip unsafe matches, never Effect.fail: see the Migrator transaction
	// warning in runPurgeLegacySkeletonSessionsMigration.
	yield* sql`CREATE TEMP TABLE background_shell_sessions (id TEXT PRIMARY KEY)`;
	yield* sql`INSERT INTO background_shell_sessions (id)
		WITH refs AS (
			SELECT json_extract(metadata, '$.childSessionId') AS id FROM message_parts
			WHERE type = 'tool' AND json_extract(metadata, '$.subagentType') = 'local_bash'
			UNION
			SELECT json_extract(data, '$.metadata.childSessionId') FROM events
			WHERE type IN ('tool.started', 'tool.running', 'tool.completed')
				AND json_extract(data, '$.metadata.subagentType') = 'local_bash'
		)
		SELECT s.id FROM sessions s JOIN refs ON refs.id = s.id
		WHERE s.parent_id IS NOT NULL AND s.provider = 'claude'
			AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
			AND NOT EXISTS (SELECT 1 FROM sessions c WHERE c.parent_id = s.id)`;
	const [cohort] = yield* sql<{
		count: number;
	}>`SELECT COUNT(*) AS count FROM background_shell_sessions`;
	if (cohort && cohort.count > 0) {
		// Same FK-safe order as the skeleton purge. activities was dropped in 0056.
		// messages and message_parts are INTENTIONALLY ABSENT: preserve the content
		// backstop and leave the parents' Bash-card metadata untouched.
		yield* sql`DELETE FROM pending_approvals WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM turns WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM session_providers WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM tool_content WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM provider_state WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM command_receipts WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM provider_command_outbox WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM provider_command_interactions WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM provider_command_turns WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM provider_command_tombstones WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM provider_command_sessions WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		// Sidebar rows no longer cascade; the remaining dependent tables do.
		yield* sql`DELETE FROM session_sidebar WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM events WHERE session_id IN (SELECT id FROM background_shell_sessions)`;
		yield* sql`DELETE FROM sessions WHERE id IN (SELECT id FROM background_shell_sessions)`;
		yield* Effect.logWarning(
			`Purged ${cohort.count} background shell session(s)`,
		);
	}
	yield* sql`DROP TABLE background_shell_sessions`;
});

/** A column of an off-head copy of a part, NULL when its JSON is malformed. */
const offHeadColumn = (name: string) =>
	`CASE WHEN json_valid(row_json) THEN json_extract(row_json, '$.${name}') END`;

/**
 * 0107's `lost(id, at)`, over head rows and off-head copies alike: an open tool row of a label's
 * Runs, or under one, that started before the label's scope end and was not resumed after it.
 */
const offHeadLost = `
	WITH RECURSIVE ends(session_id, label, seq, at) AS (
		SELECT e.session_id, json_extract(c.value, '$.key'), ev.sequence, ev.created_at
		FROM run_ledger_entries e, json_each(e.changes_json) c
		JOIN events ev ON ev.sequence = e.event_sequence
		WHERE json_extract(c.value, '$.kind') = 'lostDecided'
			AND json_extract(c.value, '$.value') IS 1
	), runs(run_id, seq, at) AS (
		SELECT json_extract(r.value_json, '$.runId'), ends.seq, ends.at
		FROM ends JOIN run_ledger_records r ON r.session_id = ends.session_id AND r.kind = 'run'
		WHERE EXISTS (SELECT 1 FROM json_each(r.value_json, '$.wakeLabels') w
				WHERE w.value = ends.label)
			OR EXISTS (SELECT 1 FROM run_ledger_records s, json_each(s.value_json, '$.txs') t
				WHERE s.session_id = ends.session_id AND s.kind = 'send'
					AND json_extract(s.value_json, '$.runId') = json_extract(r.value_json, '$.runId')
					AND json_extract(t.value, '$.label') = ends.label)
	), parts(id, session_id, run_id, parent_tool_id, ended_at) AS MATERIALIZED (
		SELECT p.id, m.session_id, p.run_id, p.parent_tool_id, p.ended_at
		FROM message_parts p JOIN messages m ON m.id = p.message_id WHERE p.type = 'tool'
		UNION ALL
		SELECT row_key, session_id, ${offHeadColumn("run_id")}, ${offHeadColumn("parent_tool_id")},
			${offHeadColumn("ended_at")}
		FROM history_off_head WHERE source_table = 'message_parts' AND ${offHeadColumn("type")} = 'tool'
	), tree(id, seq, at) AS (
		SELECT parts.id, runs.seq, runs.at FROM runs JOIN parts ON parts.run_id = runs.run_id
		UNION
		SELECT parts.id, tree.seq, tree.at FROM tree JOIN parts ON parts.parent_tool_id = tree.id
	), lost(id, at, seq) AS (
		-- The first end the row was open at: MIN picks the row its bare columns come from.
		SELECT tree.id, tree.at, MIN(tree.seq) FROM tree JOIN parts ON parts.id = tree.id
		WHERE parts.ended_at IS NULL
			AND EXISTS (SELECT 1 FROM events e
				WHERE e.session_id = parts.session_id AND e.type = 'tool.started'
					AND e.sequence < tree.seq AND json_extract(e.data, '$.partId') = parts.id)
			AND NOT EXISTS (SELECT 1 FROM events e
				WHERE e.session_id = parts.session_id AND e.type = 'tool.running'
					AND e.sequence > tree.seq AND json_extract(e.data, '$.partId') = parts.id
					AND json_extract(e.data, '$.metadata.subagentResumed') IS 1)
		GROUP BY tree.id
	)`;

/** 0130: a stored runner with its copy of the task list, or already without one. */
type StoredRunner = {
	readonly latest: string | null;
	readonly tasks?:
		| string
		| {
				readonly tag: "Known" | "Unknown";
				readonly label: string;
				readonly tasks?: readonly StoredTask[];
				readonly stale?: readonly StoredTask[];
		  };
};
type StoredTask = {
	readonly key: { readonly runId?: string };
	readonly ambient: boolean;
};
type StoredTaskSetChange =
	| {
			readonly kind: "runner";
			readonly key: string;
			readonly value: StoredRunner;
	  }
	| {
			readonly kind: "lostWork";
			readonly key: string;
			readonly value: { readonly tag: "known" | "unknown" };
	  }
	| { readonly kind: "other" };

/** A list of an older label says nothing of the latest one's tasks. */
const withoutTaskList = (runner: StoredRunner) => {
	const { tasks: list } = runner;
	if (typeof list !== "object") return runner;
	const current = list.label === runner.latest;
	const unnamed = (list.tasks ?? list.stale ?? []).some(
		({ key, ambient }) => key.runId === undefined && !ambient,
	);
	return {
		...runner,
		tasks: current ? list.tag : "Unknown",
		...(current && unnamed ? { unnamed: true } : {}),
	};
};

export const effectMigrationEntries = {
	"0001_create_event_store_tables": runBaselineEventStoreMigration,
	"0002_add_message_part_metadata": runMessagePartMetadataMigration,
	"0003_add_durable_provider_commands": runDurableProviderCommandsMigration,
	"0004_drop_events_session_fk": runDropEventsSessionFkMigration,
	"0005_message_parts_file_type": runMessagePartsFileTypeMigration,
	"0006_message_parts_compaction_type": runMessagePartsCompactionTypeMigration,
	"0007_messages_context_window": runMessagesContextWindowMigration,
	"0008_turn_model_execution": runTurnModelExecutionMigration,
	"0009_sessions_permission_mode": runSessionsPermissionModeMigration,
	"0010_purge_legacy_skeleton_sessions":
		runPurgeLegacySkeletonSessionsMigration,
	"0011_session_cascade_deletes": runSessionCascadeDeletesMigration,
	"0012_sessions_read_at": runSessionsReadAtMigration,
	"0013_sessions_last_turn_error": runSessionsLastTurnErrorMigration,
	"0014_backfill_compaction_messages": runBackfillCompactionMessagesMigration,
	"0015_sessions_settled_pinned": runSessionsSettledPinnedMigration,
	"0016_sessions_snoozed": runSessionsSnoozedMigration,
	"0017_sessions_auto_settle": runSessionsAutoSettleMigration,
	"0018_create_projection_failures": runProjectionFailuresMigration,
	"0019_read_model_version": runReadModelVersionMigration,
	"0020_read_model_counter": runReadModelCounterMigration,
	"0021_sent_alerts": runSentAlertsMigration,
	"0022_fork_point_timestamp": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`;
		if (columns.some((column) => column.name === "fork_point_timestamp"))
			return;
		yield* executeSqlStatements(
			readMigrationSql(FORK_POINT_TIMESTAMP_MIGRATION),
		);
	}),
	"0023_sessions_marked_unread": runSessionsMarkedUnreadMigration,
	"0024_session_attention": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`;
		if (columns.some((column) => column.name === "last_turn_end_version"))
			return;
		yield* executeSqlStatements(sessionAttentionMigrationSql);
	}),
	"0025_read_state_to_turn_ends": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`;
		if (!columns.some((column) => column.name === "read_at")) return;
		yield* executeSqlStatements(readStateToTurnEndsMigrationSql);
	}),
	// Only a store that ran a local build recording forks in forked_from has the
	// column (conduit-test-l4ek). Everywhere else this is a no-op.
	"0026_sessions_forked_from": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`;
		if (!columns.some((column) => column.name === "forked_from")) return;
		// Ledger repair can replay this after 0060. Its index distinguishes the
		// new lineage column from the retired, unindexed local-build column.
		const indexes = yield* sql<{ name: string }>`PRAGMA index_list(sessions)`;
		if (indexes.some((index) => index.name === "idx_sessions_forked_from"))
			return;
		yield* executeSqlStatements(
			readMigrationSql(SESSIONS_FORKED_FROM_MIGRATION),
		);
	}),
	"0027_messages_backfilled": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{ name: string }>`PRAGMA table_info(messages)`;
		if (columns.some((column) => column.name === "is_backfilled")) return;
		yield* executeSqlStatements(
			readMigrationSql(MESSAGES_BACKFILLED_MIGRATION),
		);
	}),
	"0028_sessions_history_complete": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`;
		if (columns.some((column) => column.name === "history_complete")) return;
		yield* executeSqlStatements(
			readMigrationSql(SESSIONS_HISTORY_COMPLETE_MIGRATION),
		);
	}),
	"0029_message_tombstones": executeSqlStatements(
		readMigrationSql(MESSAGE_TOMBSTONES_MIGRATION),
	),
	"0030_session_goals": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`;
		if (columns.some((column) => column.name === "goal_state")) return;
		yield* executeSqlStatements(readMigrationSql(SESSION_GOALS_MIGRATION));
	}),
	"0031_startup_restore_indexes": executeSqlStatements(
		readMigrationSql(STARTUP_RESTORE_INDEXES_MIGRATION),
	),
	"0032_tool_call_index": executeSqlStatements(
		readMigrationSql(TOOL_CALL_INDEX_MIGRATION),
	),
	"0033_pending_approvals_version": runAddColumnMigrationIfMissing(
		"pending_approvals",
		"version",
		readMigrationSql(PENDING_APPROVALS_VERSION_MIGRATION),
	),
	"0034_sessions_model_settings": runAddColumnMigrationIfMissing(
		"sessions",
		"model_id",
		readMigrationSql(SESSIONS_MODEL_SETTINGS_MIGRATION),
	),
	"0035_sessions_side_thread": runAddColumnMigrationIfMissing(
		"sessions",
		"side_thread",
		readMigrationSql(SESSIONS_SIDE_THREAD_MIGRATION),
	),
	"0036_sessions_limit_recovery": runAddColumnMigrationIfMissing(
		"sessions",
		"limit_recovery",
		readMigrationSql(SESSIONS_LIMIT_RECOVERY_MIGRATION),
	),
	"0037_sessions_resumes": runAddColumnMigrationIfMissing(
		"sessions",
		"resumes",
		readMigrationSql(SESSIONS_RESUMES_MIGRATION),
	),
	// Stores each session's top-level parent and creates the sidebar table.
	"0038_session_sidebar": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`;
		if (columns.some((column) => column.name === "root_id")) return;
		yield* executeSqlStatements(readMigrationSql(SESSION_SIDEBAR_MIGRATION));
	}),
	// Then fills it, once its schema is final, since the upkeep writes today's
	// columns: one pass over every family, at the version the store is at. A
	// store already filled by an earlier build keeps every row that is still
	// right, and a row for a session that is no longer a root (the lineage
	// import gives parents before this runs) becomes a tombstone.
	"0039_session_sidebar_tombstones": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* executeSqlStatements(
			readMigrationSql(SESSION_SIDEBAR_TOMBSTONES_MIGRATION),
		);
		// A repaired ledger can replay this migration over newer session rows.
		const columns = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`;
		if (columns.some((column) => column.name === "project_id"))
			yield* sql`ALTER TABLE session_sidebar ADD COLUMN project_id TEXT`;
		const roots = yield* sql<{ id: string }>`
			SELECT id FROM sessions WHERE parent_id IS NULL
			UNION SELECT session_id FROM session_sidebar`;
		const [counter] = yield* sql<{ value: number }>`
			SELECT value FROM read_model_counter WHERE id = 1`;
		yield* refreshSidebar(
			roots.map((row) => row.id),
			counter?.value ?? 0,
		);
	}),
	"0040_sessions_workspace": runAddColumnMigrationIfMissing(
		"sessions",
		"workspace",
		readMigrationSql(SESSIONS_WORKSPACE_MIGRATION),
	),
	"0041_messages_input_id": runAddColumnMigrationIfMissing(
		"messages",
		"input_id",
		readMigrationSql(MESSAGES_INPUT_ID_MIGRATION),
	),
	"0042_pending_inputs": executeSqlStatements(
		readMigrationSql(PENDING_INPUTS_MIGRATION),
	),
	"0043_messages_steered": runAddColumnMigrationIfMissing(
		"messages",
		"steered",
		readMigrationSql(MESSAGES_STEERED_MIGRATION),
	),
	"0044_sessions_last_turn_end_input_id": runAddColumnMigrationIfMissing(
		"sessions",
		"last_turn_end_input_id",
		readMigrationSql(SESSIONS_LAST_TURN_END_INPUT_ID_MIGRATION),
	),
	"0045_project_provenance": runAddColumnMigrationIfMissing(
		"events",
		"project_id",
		readMigrationSql(PROJECT_PROVENANCE_MIGRATION),
	),
	"0046_messages_context_tokens": runAddColumnMigrationIfMissing(
		"messages",
		"context_tokens",
		readMigrationSql(MESSAGES_CONTEXT_TOKENS_MIGRATION),
	),
	"0047_messages_completed_at": runAddColumnMigrationIfMissing(
		"messages",
		"completed_at",
		readMigrationSql(MESSAGES_COMPLETED_AT_MIGRATION),
	),
	"0048_sessions_claude_worktree_state": runAddColumnMigrationIfMissing(
		"sessions",
		"claude_worktree_state",
		readMigrationSql(SESSIONS_CLAUDE_WORKTREE_STATE_MIGRATION),
	),
	"0049_sessions_workspace_hint": runAddColumnMigrationIfMissing(
		"sessions",
		"workspace_hint",
		readMigrationSql(SESSIONS_WORKSPACE_HINT_MIGRATION),
	),
	"0050_sessions_pending_rewind": runAddColumnMigrationIfMissing(
		"sessions",
		"pending_rewind_message_id",
		readMigrationSql(SESSIONS_PENDING_REWIND_MIGRATION),
	),
	"0051_message_part_versions": runAddColumnMigrationIfMissing(
		"message_parts",
		"version",
		readMigrationSql(MESSAGE_PART_VERSIONS_MIGRATION),
	),
	"0052_session_git_published": executeSqlStatements(
		readMigrationSql(SESSION_GIT_PUBLISHED_MIGRATION),
	),
	"0053_store_identity": executeSqlStatements(
		readMigrationSql(STORE_IDENTITY_MIGRATION),
	),
	"0054_events_unstamped_index": executeSqlStatements(
		readMigrationSql(EVENTS_UNSTAMPED_INDEX_MIGRATION),
	),
	"0055_events_session_type_index": executeSqlStatements(
		readMigrationSql(EVENTS_SESSION_TYPE_INDEX_MIGRATION),
	),
	"0056_drop_activities": executeSqlStatements(
		readMigrationSql(DROP_ACTIVITIES_MIGRATION),
	),
	"0057_session_pick_backfill": executeSqlStatements(
		readMigrationSql(SESSION_PICK_BACKFILL_MIGRATION),
	),
	"0058_compact_redundant_events": executeSqlStatements(
		readMigrationSql(COMPACT_REDUNDANT_EVENTS_MIGRATION),
	),
	"0059_session_project_scope": Effect.gen(function* () {
		const statements = splitSqlStatements(
			readMigrationSql(SESSION_PROJECT_SCOPE_MIGRATION),
		);
		for (const [index, table] of ["sessions", "session_sidebar"].entries()) {
			const statement = statements[index];
			if (statement)
				yield* runAddColumnMigrationIfMissing(table, "project_id", statement);
		}
		for (const statement of statements.slice(2))
			yield* executeSqlStatements(statement);
	}),
	"0060_daemon_store_imports": executeSqlStatements(
		readMigrationSql(DAEMON_STORE_IMPORTS_MIGRATION),
	),
	"0061_sessions_lineage": runAddColumnMigrationIfMissing(
		"sessions",
		"forked_from",
		readMigrationSql(SESSIONS_LINEAGE_MIGRATION),
	),
	"0062_legacy_forks": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const changed = yield* sql.unsafe<{ id: string; side_thread: number }>(
			readMigrationSql(LEGACY_FORKS_MIGRATION),
		);
		if (changed.length === 0) return;
		const [counter] = yield* sql<{ value: number }>`
			UPDATE read_model_counter SET value = value + 1 WHERE id = 1 RETURNING value`;
		const version = counter?.value ?? 0;
		const affected = new Set(changed.map(({ id }) => id));
		// All Forks are detached before walking, so a Fork of a Fork keeps its
		// own subtree regardless of the order in which these rows are visited.
		for (const row of changed) {
			if (row.side_thread !== 0) continue;
			for (const id of yield* rerootSession(row.id, version)) affected.add(id);
		}
		yield* sql`UPDATE sessions SET version = ${version}
			WHERE id IN (SELECT value FROM json_each(${JSON.stringify(changed.map(({ id }) => id))}))`;
		yield* refreshSidebar([...affected], version);
	}),
	"0063_sessions_archived": runAddColumnMigrationIfMissing(
		"sessions",
		"archived_at",
		readMigrationSql(SESSIONS_ARCHIVED_MIGRATION),
	),
	"0064_prompt_provider_reference": runAddColumnMigrationIfMissing(
		"pending_approvals",
		"provider_process_id",
		readMigrationSql(PROMPT_PROVIDER_REFERENCE_MIGRATION),
	),
	"0065_tool_result_event_refs": runAddColumnMigrationIfMissing(
		"message_parts",
		"result_event_seq",
		readMigrationSql(TOOL_RESULT_EVENT_REFS_MIGRATION)
			.replaceAll("{{PREVIEW_CODE_POINTS}}", String(PREVIEW_CODE_POINTS))
			.replaceAll(
				"{{NEVER_CUT_TOOL_NAMES}}",
				NEVER_CUT_TOOL_NAMES.map(
					(name) => `'${name.replaceAll("'", "''")}'`,
				).join(", "),
			),
	),
	"0066_project_tree_data": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Ledger repairs can replay migrations against the final schema.
		const columns = yield* sql.unsafe<{ name: string }>(
			"PRAGMA table_info(messages)",
		);
		if (columns.some(({ name }) => name === "is_human_sent")) return;
		yield* executeSqlStatements(readMigrationSql(PROJECT_TREE_DATA_MIGRATION));
		const changed = yield* sql<{ id: string }>`
			SELECT id FROM sessions WHERE last_user_message_at IS NOT NULL`;
		if (changed.length === 0) return;
		const [counter] = yield* sql<{ value: number }>`
			UPDATE read_model_counter SET value = value + 1 WHERE id = 1 RETURNING value`;
		const version = counter?.value ?? 0;
		yield* sql`UPDATE sessions SET version = ${version}
			WHERE last_user_message_at IS NOT NULL`;
		yield* refreshSidebar(
			changed.map(({ id }) => id),
			version,
		);
	}),
	"0067_purge_background_shell_sessions":
		runPurgeBackgroundShellSessionsMigration,
	"0068_input_drafts": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const existing = yield* sql<{ name: string }>`
			SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'input_drafts'`;
		if (existing.length > 0) return;
		yield* executeSqlStatements(readMigrationSql(INPUT_DRAFTS_MIGRATION));
	}),
	"0069_goal_check_metadata": Effect.gen(function* () {
		const statements = splitSqlStatements(
			readMigrationSql(GOAL_CHECK_METADATA_MIGRATION),
		);
		for (const [index, column] of ["turn_index", "judge_model"].entries()) {
			const statement = statements[index];
			if (statement)
				yield* runAddColumnMigrationIfMissing(
					"session_goal_checks",
					column,
					statement,
				);
		}
	}),
	"0070_message_part_surfacing": Effect.gen(function* () {
		const statements = splitSqlStatements(
			readMigrationSql(MESSAGE_PART_SURFACING_MIGRATION),
		);
		for (const [index, column] of [
			"surfacing_ordinal",
			"surfacing_probabilities",
			"surfacing_set_version",
			"surfacing_model",
		].entries()) {
			const statement = statements[index];
			if (statement)
				yield* runAddColumnMigrationIfMissing(
					"message_parts",
					column,
					statement,
				);
		}
	}),
	"0071_sessions_settled_shelf_index": executeSqlStatements(
		readMigrationSql(SESSIONS_SETTLED_SHELF_INDEX_MIGRATION),
	),
	"0072_surfacing_marks": executeSqlStatements(
		readMigrationSql(SURFACING_MARKS_MIGRATION),
	),
	"0073_message_part_read": executeSqlStatements(
		readMigrationSql(MESSAGE_PART_READ_MIGRATION),
	),
	"0074_turn_recaps": executeSqlStatements(
		readMigrationSql(TURN_RECAPS_MIGRATION),
	),
	"0075_events_parent_id_index": executeSqlStatements(
		readMigrationSql(EVENTS_PARENT_ID_INDEX_MIGRATION),
	),
	"0076_events_forked_from_index": executeSqlStatements(
		readMigrationSql(EVENTS_FORKED_FROM_INDEX_MIGRATION),
	),
	"0077_message_parts_result_event_seq_index": executeSqlStatements(
		readMigrationSql(MESSAGE_PARTS_RESULT_EVENT_SEQ_INDEX_MIGRATION),
	),
	"0078_provider_run_ownership": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{ name: string }>`PRAGMA table_info(turns)`;
		const alreadyOwned = columns.some(({ name }) => name === "run_id");
		yield* executeSqlStatements(`
			CREATE TABLE IF NOT EXISTS provider_runs (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'completed', 'error', 'interrupted', 'joined')),
				requested_at INTEGER NOT NULL,
				started_at INTEGER,
				completed_at INTEGER,
				joined_into TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_provider_runs_session_status ON provider_runs(session_id, status);
			CREATE TRIGGER IF NOT EXISTS delete_session_provider_runs AFTER DELETE ON sessions
			BEGIN DELETE FROM provider_runs WHERE session_id = OLD.id; END;
		`);
		yield* runAddColumnMigrationIfMissing(
			"turns",
			"run_id",
			"ALTER TABLE turns ADD COLUMN run_id TEXT",
		);
		yield* executeSqlStatements(
			"CREATE INDEX IF NOT EXISTS idx_turns_run ON turns(run_id)",
		);
		yield* runAddColumnMigrationIfMissing(
			"provider_command_outbox",
			"run_id",
			"ALTER TABLE provider_command_outbox ADD COLUMN run_id TEXT",
		);
		yield* executeSqlStatements(
			"CREATE INDEX IF NOT EXISTS idx_provider_command_outbox_run ON provider_command_outbox(run_id)",
		);
		// Read legacy payload ownership once; every runtime reader uses the column.
		yield* sql`UPDATE provider_command_outbox SET run_id = json_extract(payload_json, '$.runId')
			WHERE effect_type = 'send_turn' AND run_id IS NULL AND json_valid(payload_json)`;
		if (alreadyOwned) return;
		// Preserve executing legacy reservations without claiming intake.
		yield* sql`UPDATE provider_command_outbox
			SET run_id = 'legacy-run:' || project_key || ':' || request_sequence
			WHERE effect_type = 'send_turn' AND status IN ('pending', 'running', 'retryable_failed') AND run_id IS NULL`;
		yield* sql`INSERT OR IGNORE INTO provider_runs (id, session_id, status, requested_at, started_at)
			SELECT run_id, session_id,
				CASE WHEN status = 'running' THEN 'running' ELSE 'pending' END,
				requested_at, CASE WHEN status = 'running' THEN updated_at END
			FROM provider_command_outbox
			WHERE effect_type = 'send_turn' AND status IN ('pending', 'running', 'retryable_failed')
				AND json_valid(payload_json) AND json_type(payload_json) = 'object'
				AND run_id IS NOT NULL`;
		yield* sql`INSERT OR IGNORE INTO events (event_id, session_id, stream_version, type, data, metadata, provider, created_at, project_id)
			SELECT 'run-requested-migration:' || o.run_id, o.session_id,
				COALESCE((SELECT MAX(stream_version) FROM events WHERE session_id = o.session_id), 0)
					+ ROW_NUMBER() OVER (PARTITION BY o.session_id ORDER BY o.request_sequence),
				'run.requested', json_object('runId', o.run_id,
					'inputId', COALESCE(json_extract(o.payload_json, '$.inputId'), json_extract(o.payload_json, '$.userMessageId'), o.command_id)),
				json_object('runId', o.run_id), o.provider_id, o.requested_at,
				(SELECT project_id FROM sessions WHERE id = o.session_id)
			FROM provider_command_outbox o
			WHERE o.effect_type = 'send_turn' AND o.status IN ('pending', 'running', 'retryable_failed')
				AND json_valid(o.payload_json) AND json_type(o.payload_json) = 'object'
				AND o.run_id IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM events WHERE event_id = 'run-requested-migration:' || o.run_id)`;
		// Membership comes from the command's exact input, never turn recency.
		// Preserve state and acceptance until ordinary provider recovery ends it.
		yield* sql`UPDATE turns SET run_id = (
			SELECT command.run_id FROM provider_command_outbox command
			JOIN provider_runs run ON run.id = command.run_id AND run.session_id = command.session_id
			LEFT JOIN messages user ON user.session_id = turns.session_id
				AND user.id = COALESCE(turns.user_message_id, turns.id)
			WHERE command.session_id = turns.session_id AND command.effect_type = 'send_turn'
				AND command.status IN ('pending', 'running', 'retryable_failed')
				AND json_valid(command.payload_json) AND json_type(command.payload_json) = 'object'
				AND COALESCE(json_extract(command.payload_json, '$.continuation.cutOffMessageId'),
					json_extract(command.payload_json, '$.inputId'), json_extract(command.payload_json, '$.userMessageId'),
					json_extract(command.payload_json, '$.commandId'), json_extract(command.payload_json, '$.turnId'),
					command.command_id) IN (turns.id, turns.user_message_id, user.input_id)
			ORDER BY command.request_sequence DESC LIMIT 1)
			WHERE run_id IS NULL AND state IN ('pending', 'running')`;
		// A turn with no recoverable command cannot receive an owned end.
		yield* sql`UPDATE turns SET state = 'interrupted', completed_at = COALESCE(completed_at, requested_at)
			WHERE run_id IS NULL AND state IN ('pending', 'running')`;
	}),
	"0079_sessions_goal_stuck": runAddColumnMigrationIfMissing(
		"sessions",
		"goal_stuck",
		readMigrationSql(SESSIONS_GOAL_STUCK_MIGRATION),
	),
	"0080_sessions_jev": runAddColumnMigrationIfMissing(
		"sessions",
		"jev",
		readMigrationSql(SESSIONS_JEV_MIGRATION),
	),
	"0081_provider_control_process": Effect.gen(function* () {
		yield* runAddColumnMigrationIfMissing(
			"provider_command_outbox",
			"provider_process_id",
			"ALTER TABLE provider_command_outbox ADD COLUMN provider_process_id TEXT",
		);
		yield* executeSqlStatements(
			splitSqlStatements(readMigrationSql(PROVIDER_CONTROL_PROCESS_MIGRATION))
				.slice(1)
				.join(";"),
		);
	}),
	"0082_session_git_publication": Effect.gen(function* () {
		for (const [index, column] of ["workspace_missing", "version"].entries()) {
			const statement = splitSqlStatements(
				readMigrationSql(SESSION_GIT_PUBLICATION_MIGRATION),
			)[index];
			if (statement)
				yield* runAddColumnMigrationIfMissing(
					"session_git_published",
					column,
					statement,
				);
		}
	}),
	"0083_attachment_store": executeSqlStatements(
		readMigrationSql(ATTACHMENT_STORE_MIGRATION),
	),
	"0084_session_draft_delete": executeSqlStatements(
		readMigrationSql(SESSION_DRAFT_DELETE_MIGRATION),
	),
	"0085_turn_request_settings": Effect.gen(function* () {
		for (const [index, column] of ["effort", "context_window"].entries()) {
			const statement = splitSqlStatements(
				readMigrationSql(TURN_REQUEST_SETTINGS_MIGRATION),
			)[index];
			if (statement)
				yield* runAddColumnMigrationIfMissing("turns", column, statement);
		}
	}),
	"0086_events_provider_identity_indexes": executeSqlStatements(
		readMigrationSql(EVENTS_PROVIDER_IDENTITY_INDEXES_MIGRATION),
	),
	"0087_provider_run_holder": Effect.gen(function* () {
		yield* runAddColumnMigrationIfMissing(
			"provider_runs",
			"runner_id",
			"ALTER TABLE provider_runs ADD COLUMN runner_id TEXT",
		);
		yield* executeSqlStatements(
			"CREATE INDEX IF NOT EXISTS idx_provider_runs_runner_status ON provider_runs(runner_id, status)",
		);
	}),
	"0088_provider_run_held_transmission": runAddColumnMigrationIfMissing(
		"provider_runs",
		"held_transmission",
		"ALTER TABLE provider_runs ADD COLUMN held_transmission INTEGER",
	),
	// Runner modules read this table, so it exists from migration time rather
	// than from first use. This migration owns its base schema: it upgrades
	// tables older builds created in the order those builds added the columns,
	// so every store ends with the same column order. journals_before_execution
	// is NULL for a runner registered before it existed. Receipt-store startup
	// adds nullable start keys without a ledger entry, preserving downgrade access.
	"0089_runner_cursors": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* executeSqlStatements(`CREATE TABLE IF NOT EXISTS claude_runner_cursors (
			runner_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL, result_json TEXT NOT NULL DEFAULT '{}'
		)`);
		const existing = new Set(
			(yield* sql<{
				name: string;
			}>`PRAGMA table_info(claude_runner_cursors)`).map(({ name }) => name),
		);
		for (const [name, definition] of [
			["attachment_id", "TEXT NOT NULL DEFAULT ''"],
			["retired_at", "INTEGER"],
			["pid", "INTEGER"],
			["start_time", "TEXT"],
			// owned_run_ids sat here; 0093 drops it from older tables. A gap filled after 0093
			// (a store missing only 0089) must not add it back.
			// Retired rows must remain recoverable after their registration vanishes.
			["session_id", "TEXT NOT NULL DEFAULT ''"],
			["signalled", "INTEGER NOT NULL DEFAULT 0"],
			["driver_kind", "TEXT NOT NULL DEFAULT 'claude'"],
			["retirement_state", "TEXT NOT NULL DEFAULT 'Watching'"],
			["signal_state", "TEXT NOT NULL DEFAULT 'None'"],
			["signal_members", "TEXT NOT NULL DEFAULT '[]'"],
			["signal_sent_members", "TEXT NOT NULL DEFAULT '[]'"],
			["reaper_pid", "INTEGER"],
			["reaper_start_time", "TEXT"],
			["member_snapshot", "TEXT NOT NULL DEFAULT '[]'"],
			["signal_log", "TEXT NOT NULL DEFAULT '[]'"],
			["stop_state", "TEXT NOT NULL DEFAULT 'Requested'"],
			["stop_reason", "TEXT NOT NULL DEFAULT 'Provider process stopped'"],
			["stop_started_at", "INTEGER"],
			["role", "TEXT NOT NULL DEFAULT 'serving'"],
			["journals_before_execution", "INTEGER"],
		] as const) {
			if (existing.has(name)) continue;
			yield* sql.unsafe(
				`ALTER TABLE claude_runner_cursors ADD COLUMN ${name} ${definition}`,
			);
			if (name === "signal_state")
				yield* sql`UPDATE claude_runner_cursors SET signal_state = 'KillSent' WHERE signalled = 1`;
		}
	}),
	// Run Ledger (CONTRACT.md 3.7, 3.12): the arm's entry log and per-session row, and the
	// keyed insert of the three effects decide issues. The entry log stands in for 3.12's Runs
	// and Run Inputs tables: state is the fold of its entries (gap, reported).
	"0090_run_ledger": executeSqlStatements(`
		CREATE TABLE IF NOT EXISTS run_ledger_entries (
			session_id TEXT NOT NULL,
			entry_seq INTEGER NOT NULL,
			event_sequence INTEGER NOT NULL,
			stamp TEXT NOT NULL,
			entry_json TEXT NOT NULL,
			PRIMARY KEY (session_id, entry_seq)
		);
		CREATE TABLE IF NOT EXISTS run_ledger_sessions (
			session_id TEXT PRIMARY KEY,
			provider TEXT NOT NULL,
			state TEXT NOT NULL CHECK (state IN ('Quiescent', 'Open')),
			alarm_at INTEGER,
			CHECK (state = 'Open' OR alarm_at IS NULL)
		);
		CREATE INDEX IF NOT EXISTS idx_run_ledger_sessions_alarm
			ON run_ledger_sessions (alarm_at) WHERE alarm_at IS NOT NULL;
		CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_command_outbox_ledger_effect
			ON provider_command_outbox (project_key, command_id)
			WHERE effect_type IN ('probe', 'stop_task', 'cancel_request');
	`),
	// A session's messages read in write order, then created_at, then id
	// (conduit-test-lczrn.1, after t3code's per-thread ordinal). The projector
	// sets `ordinal` at first insert. Existing rows keep the order they show in
	// today and break equal times by store order: rowid is the only record of
	// it, and earlier REST snapshots inserted rows late with earlier times.
	"0091_messages_ordinal": Effect.gen(function* () {
		yield* runAddColumnMigrationIfMissing(
			"messages",
			"ordinal",
			"ALTER TABLE messages ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0",
		);
		yield* executeSqlStatements(`
			UPDATE messages SET ordinal = numbered.ordinal
			FROM (SELECT rowid AS row, ROW_NUMBER() OVER (
				PARTITION BY session_id ORDER BY created_at, rowid) AS ordinal
				FROM messages) AS numbered
			WHERE messages.rowid = numbered.row AND messages.ordinal = 0;
			DROP INDEX IF EXISTS idx_messages_session_created;
			CREATE INDEX IF NOT EXISTS idx_messages_session_order
				ON messages (session_id, ordinal, created_at, id);
		`);
	}),
	// 82tn.45: a tool row's Run, folder, real times and parent tool. Older rows keep NULL: unknown.
	"0092_tool_row_run": Effect.gen(function* () {
		for (const column of [
			"run_id TEXT",
			"folder TEXT",
			"started_at INTEGER",
			"ended_at INTEGER",
			"ended_by TEXT",
			"parent_tool_id TEXT",
		])
			yield* runAddColumnMigrationIfMissing(
				"message_parts",
				column.split(" ")[0] ?? column,
				`ALTER TABLE message_parts ADD COLUMN ${column}`,
			);
		// The ledger's active Run, which main's tool projector stamps a new row with.
		yield* runAddColumnMigrationIfMissing(
			"run_ledger_sessions",
			"active_run_id",
			"ALTER TABLE run_ledger_sessions ADD COLUMN active_run_id TEXT",
		);
		yield* executeSqlStatements(`
			CREATE INDEX IF NOT EXISTS idx_message_parts_run
				ON message_parts (run_id) WHERE run_id IS NOT NULL;
			CREATE INDEX IF NOT EXISTS idx_message_parts_parent_tool
				ON message_parts (parent_tool_id) WHERE parent_tool_id IS NOT NULL;
		`);
	}),
	// The run's holder is the one copy of which runs a runner owns (CONTRACT.md 6.5, 32.13).
	// A retirement waiting only on its old copy is complete.
	"0093_drop_owned_run_ids": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{
			name: string;
		}>`PRAGMA table_info(claude_runner_cursors)`;
		if (!columns.some(({ name }) => name === "owned_run_ids")) return;
		yield* executeSqlStatements(`
			UPDATE claude_runner_cursors SET retirement_state = 'Complete' WHERE retirement_state = 'GonePending';
			ALTER TABLE claude_runner_cursors DROP COLUMN owned_run_ids;
		`);
	}),
	// The History Graph (ADR-0014, 82tn.50): one node per Ended Run, a Head per session, and
	// the rows off the head path. Today's sessions become a linear graph whose head path is
	// their messages; rows an older rewind removed become an unavailable branch.
	"0094_history_graph": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* executeSqlStatements(`
			CREATE TABLE IF NOT EXISTS history_nodes (
				session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
				id TEXT NOT NULL,
				parent_id TEXT,
				run_id TEXT,
				available INTEGER NOT NULL DEFAULT 1,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (session_id, id)
			);
			CREATE TABLE IF NOT EXISTS history_heads (
				session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
				node_id TEXT
			);
			CREATE TABLE IF NOT EXISTS history_off_head (
				session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
				node_id TEXT,
				source_table TEXT NOT NULL,
				row_key TEXT NOT NULL,
				row_json TEXT,
				PRIMARY KEY (source_table, row_key)
			);
			CREATE INDEX IF NOT EXISTS idx_history_off_head_session ON history_off_head (session_id, node_id);
			CREATE TRIGGER IF NOT EXISTS attachment_history_off_head_insert AFTER INSERT ON history_off_head
			WHEN instr(NEW.row_json, 'attachmentHash') > 0
			BEGIN
				INSERT OR IGNORE INTO attachment_uses (source_table, source_column, source_row_key, hash)
				SELECT 'history_off_head', 'row_json', NEW.source_table || ':' || NEW.row_key, blob.hash
				FROM (SELECT json_extract(NEW.row_json, '$.rest_payload') AS doc
					UNION ALL SELECT json_extract(NEW.row_json, '$.metadata')) d,
					json_tree(CASE WHEN json_valid(d.doc) THEN d.doc ELSE NULL END) ref
				JOIN attachment_blobs blob ON blob.hash = ref.value
				WHERE ref.key = 'attachmentHash' AND ref.type = 'text'; END;
			CREATE TRIGGER IF NOT EXISTS attachment_history_off_head_delete AFTER DELETE ON history_off_head
			WHEN instr(OLD.row_json, 'attachmentHash') > 0
			BEGIN
				DELETE FROM attachment_uses WHERE source_table = 'history_off_head'
				AND source_column = 'row_json' AND source_row_key = OLD.source_table || ':' || OLD.row_key; END;
		`);
		yield* runAddColumnMigrationIfMissing(
			"messages",
			"history_node_id",
			"ALTER TABLE messages ADD COLUMN history_node_id TEXT",
		);
		yield* executeSqlStatements(`
			CREATE INDEX IF NOT EXISTS idx_messages_history_node ON messages (session_id, history_node_id);
		`);
		const rows = yield* sql<{
			session_id: string;
			id: string;
			role: string;
			steered: number;
			run_id: string | null;
			created_at: number;
		}>`SELECT m.session_id, m.id, m.role, m.steered, COALESCE(r.joined_into, t.run_id) AS run_id, m.created_at
			FROM messages m LEFT JOIN turns t ON t.id = m.turn_id LEFT JOIN provider_runs r ON r.id = t.run_id
			WHERE m.history_node_id IS NULL
			ORDER BY m.session_id, m.ordinal, m.created_at, m.id`;
		const active = new Map(
			(yield* sql<{ session_id: string; active_run_id: string }>`
				SELECT session_id, active_run_id FROM run_ledger_sessions WHERE active_run_id IS NOT NULL`).map(
				(row) => [row.session_id, row.active_run_id],
			),
		);
		const removals = yield* sql<{
			session_id: string;
			message_id: string;
			version: number;
		}>`SELECT t.session_id, t.message_id, t.version FROM message_tombstones t
			JOIN sessions s ON s.id = t.session_id
			WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = t.message_id)
			ORDER BY t.session_id, t.version, t.message_id`;
		type Segment = {
			run: string | null;
			rows: (typeof rows)[number][];
		};
		const bySession = new Map<string, typeof rows>();
		for (const row of rows)
			bySession.set(row.session_id, [
				...(bySession.get(row.session_id) ?? []),
				row,
			]);
		const removedBySession = new Map<string, Map<number, typeof removals>>();
		for (const row of removals) {
			const versions = removedBySession.get(row.session_id) ?? new Map();
			versions.set(row.version, [...(versions.get(row.version) ?? []), row]);
			removedBySession.set(row.session_id, versions);
		}
		for (const sessionId of new Set([
			...bySession.keys(),
			...removedBySession.keys(),
		])) {
			// A user row opens the next Run's node, unless it is a steer joined into the open one.
			// A wake's reply (a Run with no user row) opens its own.
			const segments: Segment[] = [];
			for (const row of bySession.get(sessionId) ?? []) {
				const open = segments.at(-1);
				const joins =
					open !== undefined &&
					(row.role === "user"
						? row.steered === 1 ||
							(row.run_id !== null && row.run_id === open.run)
						: row.run_id === null ||
							open.run === null ||
							row.run_id === open.run);
				if (open && joins) {
					open.rows.push(row);
					open.run ??= row.run_id;
				} else segments.push({ run: row.run_id, rows: [row] });
			}
			// A Run still running has not ended: its rows wait for its end to become its node.
			const running = segments.findIndex(
				({ run }) => run !== null && run === active.get(sessionId),
			);
			const settled = running === -1 ? segments : segments.slice(0, running);
			const nodeOf = new Map<string, string>();
			const nodes = new Set<string>();
			let parent: string | null = null;
			for (const segment of settled) {
				const first = segment.rows[0];
				if (!first) continue;
				const id: string =
					segment.run !== null && !nodes.has(segment.run)
						? segment.run
						: `m:${first.id}`;
				nodes.add(id);
				yield* sql`INSERT INTO history_nodes (session_id, id, parent_id, run_id, available, created_at)
					VALUES (${sessionId}, ${id}, ${parent}, ${segment.run}, 1, ${first.created_at})`;
				yield* sql`UPDATE messages SET history_node_id = ${id}
					WHERE id IN ${sql.in(segment.rows.map((row) => row.id))}`;
				for (const row of segment.rows) nodeOf.set(row.id, id);
				parent = id;
			}
			yield* sql`INSERT INTO history_heads (session_id, node_id) VALUES (${sessionId}, ${parent})`;
			const removed = removedBySession.get(sessionId);
			if (!removed) continue;
			// Removed rows are gone from the tables; their creation events, where retained, place
			// the branch after the newest surviving row created before them. Without the events
			// the branch has no known parent and hangs off the root.
			const created = new Map(
				(yield* sql<{ id: string; sequence: number }>`
					SELECT json_extract(data, '$.messageId') AS id, MIN(sequence) AS sequence FROM events
					WHERE session_id = ${sessionId} AND type = 'message.created' GROUP BY 1`).map(
					(row) => [row.id, row.sequence],
				),
			);
			for (const [version, group] of removed) {
				const starts = group.flatMap(({ message_id }) => {
					const sequence = created.get(message_id);
					return sequence === undefined ? [] : [sequence];
				});
				const from = starts.length > 0 ? Math.min(...starts) : undefined;
				const before = (bySession.get(sessionId) ?? []).filter(
					(row) =>
						from !== undefined &&
						nodeOf.has(row.id) &&
						(created.get(row.id) ?? Number.POSITIVE_INFINITY) < from,
				);
				const after = before.at(-1);
				const id = `removed:${version}`;
				yield* sql`INSERT INTO history_nodes (session_id, id, parent_id, run_id, available, created_at)
					VALUES (${sessionId}, ${id}, ${after ? (nodeOf.get(after.id) ?? null) : null}, NULL, 0, 0)`;
				for (const { message_id } of group)
					yield* sql`INSERT OR IGNORE INTO history_off_head (session_id, node_id, source_table, row_key, row_json)
						VALUES (${sessionId}, ${id}, 'messages', ${message_id}, NULL)`;
			}
		}
	}),
	"0095_sessions_diff_base": runAddColumnMigrationIfMissing(
		"sessions",
		"diff_base",
		readMigrationSql(SESSIONS_DIFF_BASE_MIGRATION),
	),
	// 82tn.51: a rewind the build before left pending until the next send becomes a landed head move,
	// and its column goes. The move goes back before the cut's Run (a node is one Run), as a rewind
	// asked today does: a cut inside the Run returns the Run's typed text to the composer. Startup
	// projects the move, the Head Log offers its undo, and the next send tells the provider.
	"0096_pending_rewind_to_head_move": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{
			name: string;
		}>`PRAGMA table_info(sessions)`;
		if (!columns.some(({ name }) => name === "pending_rewind_message_id"))
			return;
		const pending = yield* sql<{ id: string; cut: string }>`
			SELECT id, pending_rewind_message_id AS cut FROM sessions
			WHERE pending_rewind_message_id IS NOT NULL`;
		for (const { id, cut } of pending) {
			const [at] = yield* sql<{ node: string; parent: string | null }>`
				SELECT m.history_node_id AS node, n.parent_id AS parent FROM messages m
				JOIN history_nodes n ON n.session_id = m.session_id AND n.id = m.history_node_id
				WHERE m.session_id = ${id} AND m.id = ${cut}`;
			// A cut at a message that is gone, or in a Run that never ended, moves nothing.
			if (!at) continue;
			const run = yield* sql<{ id: string; role: string; text: string }>`
				SELECT id, role, text FROM messages WHERE session_id = ${id} AND history_node_id = ${at.node}
				ORDER BY ordinal, created_at, id`;
			const [tip] = yield* sql<{ node: string }>`
				SELECT history_node_id AS node FROM messages
				WHERE session_id = ${id} AND history_node_id IS NOT NULL
				ORDER BY ordinal DESC, created_at DESC, id DESC LIMIT 1`;
			const from = tip?.node ?? at.node;
			const first = run[0]?.id ?? cut;
			const [rewound] = yield* sql<{ at: number | null }>`
				SELECT MAX(created_at) AS at FROM events WHERE session_id = ${id} AND type = 'session.rewound'`;
			const movedAt = rewound?.at ?? Date.now();
			const moveId = `pending-rewind:${id}`;
			// The old projection left the Head before the cut; the move starts from the Head's tip.
			yield* sql`INSERT INTO history_heads (session_id, node_id) VALUES (${id}, ${from})
				ON CONFLICT (session_id) DO UPDATE SET node_id = excluded.node_id`;
			const journal = (
				type: string,
				offset: number,
				data: Record<string, unknown>,
			) => sql`INSERT INTO events
				(project_id, event_id, session_id, stream_version, type, data, metadata, provider, created_at)
				SELECT project_id, ${`evt_${randomUUID()}`}, session_id, stream_version + ${offset},
					${type}, ${JSON.stringify(data)}, '{}', provider, ${movedAt}
				FROM events WHERE session_id = ${id} ORDER BY stream_version DESC LIMIT 1`;
			yield* journal("head.move_started", 1, {
				moveId,
				kind: "rewind",
				messageId: first,
				from,
				to: at.parent,
			});
			yield* journal("head.moved", 1, { moveId, to: at.parent });
			const inputs = run.flatMap(({ role, text }) =>
				role === "user" && text !== "" ? [text] : [],
			);
			if (first === cut || inputs.length === 0) continue;
			yield* sql`INSERT INTO input_drafts (draft_key, project_id, kind, text, updated_at)
				SELECT id, project_id, 'session', ${inputs.join("\n\n")}, ${Date.now()}
				FROM sessions WHERE id = ${id}
				ON CONFLICT (draft_key) DO UPDATE SET
					text = excluded.text || CASE WHEN input_drafts.text != '' AND input_drafts.text != excluded.text
						THEN '\n\n' || input_drafts.text ELSE '' END,
					updated_at = excluded.updated_at
				WHERE input_drafts.kind = 'session' AND input_drafts.promoted_session_id IS NULL`;
		}
		yield* sql`ALTER TABLE sessions DROP COLUMN pending_rewind_message_id`;
	}),
	// 82tn.32.53: a send the build before claimed records no hold, and no start until the
	// provider's first update, so after the upgrade it reads as this build's claim never held
	// and would be sent again. Mark each open Run with no hold as that build's: legacy recovery
	// settles it, never re-sent (CONTRACT 1426-1428, 2695). A store that already holds sends
	// has run this build's ledger, so its unheld Runs are its own.
	"0097_provider_run_legacy_claim": Effect.gen(function* () {
		yield* runAddColumnMigrationIfMissing(
			"provider_runs",
			"legacy_claim",
			"ALTER TABLE provider_runs ADD COLUMN legacy_claim INTEGER NOT NULL DEFAULT 0",
		);
		yield* executeSqlStatements(`
			UPDATE provider_runs SET legacy_claim = 1
			WHERE status IN ('pending', 'running') AND runner_id IS NULL
			AND NOT EXISTS (SELECT 1 FROM events WHERE type = 'run.dispatched'
				AND json_extract(data, '$.commandId') IS NOT NULL)
			AND NOT EXISTS (SELECT 1 FROM events WHERE session_id = provider_runs.session_id
				AND type = 'run.dispatched' AND json_extract(data, '$.runId') = provider_runs.id)
		`);
	}),
	// Auto-settle reads each session's latest user message at boot and every
	// minute. Without this it reads every message row: ~700ms on a cold boot.
	"0098_messages_user_created": executeSqlStatements(
		"CREATE INDEX IF NOT EXISTS idx_messages_user_created ON messages (session_id, created_at) WHERE role = 'user'",
	),
	"0099_pages": executeSqlStatements(readMigrationSql(PAGES_MIGRATION)),
	// A fork into another project holds its Source too (ADR-0013), so retention
	// looks forks up by forkedFrom alone.
	"0100_events_forked_from_any_project": executeSqlStatements(`
		DROP INDEX IF EXISTS idx_events_lineage_forked_from;
		CREATE INDEX idx_events_lineage_forked_from
		ON events (json_extract(data, '$.forkedFrom'))
		WHERE type = 'session.created' AND json_valid(data);`),
	"0101_page_previews": executeSqlStatements(
		readMigrationSql(PAGE_PREVIEWS_MIGRATION),
	),
	// conduit-test-819ve.2: rows that finished before 0092 have no end, so "has it ended?" would
	// call them running. Each finished row ends at its last update, which keeps today's answer
	// for every row; the exact end is lost. A background launch receipt still waiting on its
	// outcome stays open. The rule is the row's stored status, not a re-run of the projector's.
	"0102_tool_row_end_backfill": executeSqlStatements(`
		UPDATE message_parts SET ended_at = updated_at
		WHERE type = 'tool' AND ended_at IS NULL AND status IN ('completed', 'error')
			-- CASE, not AND: SQLite evaluates json_extract on malformed JSON and throws.
			AND NOT CASE WHEN json_valid(metadata)
				THEN json_extract(metadata, '$.backgrounded') IS 1
					AND json_extract(metadata, '$.outcome') IS NULL
				ELSE 0 END;
		UPDATE history_off_head
		SET row_json = json_set(row_json, '$.ended_at', json_extract(row_json, '$.updated_at'))
		WHERE source_table = 'message_parts' AND json_valid(row_json)
			AND json_extract(row_json, '$.type') = 'tool'
			AND json_extract(row_json, '$.ended_at') IS NULL
			AND json_extract(row_json, '$.status') IN ('completed', 'error')
			AND NOT CASE WHEN json_valid(json_extract(row_json, '$.metadata'))
				THEN json_extract(json_extract(row_json, '$.metadata'), '$.backgrounded') IS 1
					AND json_extract(json_extract(row_json, '$.metadata'), '$.outcome') IS NULL
				ELSE 0 END;
		-- The open-question lookup asks whether the call ended, not its status.
		DROP INDEX IF EXISTS idx_message_parts_open_questions;
		CREATE INDEX idx_message_parts_open_questions ON message_parts (message_id)
			WHERE type = 'tool' AND tool_name = 'AskUserQuestion' AND ended_at IS NULL;
	`),
	// The Run Ledger stores decisions, not commands (AMENDMENT-2026-12-09-DECIDED-RECORDS): the
	// command log becomes legacy, each decision's changed records go to the log and to
	// run_ledger_records, and each session converts once before the legacy log is dropped.
	"0103_run_ledger_decided_records": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const legacy = yield* sql<{
			name: string;
		}>`SELECT name FROM pragma_table_info('run_ledger_entries') WHERE name = 'entry_json'`;
		if (legacy.length > 0)
			yield* sql`ALTER TABLE run_ledger_entries RENAME TO run_ledger_commands_legacy`;
		yield* executeSqlStatements(`
			CREATE TABLE IF NOT EXISTS run_ledger_entries (
				session_id TEXT NOT NULL,
				entry_seq INTEGER NOT NULL,
				event_sequence INTEGER NOT NULL,
				cause_json TEXT NOT NULL,
				changes_json TEXT NOT NULL,
				PRIMARY KEY (session_id, entry_seq)
			);
			-- id is the order a Map in the Book holds its keys in: an update keeps it, a delete
			-- and re-insert moves the key last. VACUUM keeps an INTEGER PRIMARY KEY, not a rowid.
			CREATE TABLE IF NOT EXISTS run_ledger_records (
				id INTEGER PRIMARY KEY,
				session_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				key TEXT NOT NULL,
				value_json TEXT NOT NULL,
				UNIQUE (session_id, kind, key)
			);
		`);
		// notice_outstanding is 0112's: the conversion below commits through today's commitLedger.
		for (const column of ["event_sequence", "entry_seq", "notice_outstanding"])
			yield* runAddColumnMigrationIfMissing(
				"run_ledger_sessions",
				column,
				`ALTER TABLE run_ledger_sessions ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`,
			);
		if (legacy.length > 0) {
			yield* convertLegacyLedgers;
			yield* sql`DROP TABLE run_ledger_commands_legacy`;
		}
	}),
	// AMENDMENT-2026-12-11-ONCE-BY-SEQUENCE: the ledger keeps no `seen` record kind. A long session
	// held hundreds of thousands, reloaded on every event. The log rows drop theirs in the same pass.
	"0104_run_ledger_drop_seen": executeSqlStatements(`
		DELETE FROM run_ledger_records WHERE kind = 'seen';
		UPDATE run_ledger_entries
		SET changes_json = (
			SELECT json_group_array(json(value)) FROM json_each(changes_json)
			WHERE json_extract(value, '$.kind') IS NOT 'seen'
		)
		WHERE EXISTS (
			SELECT 1 FROM json_each(changes_json) WHERE json_extract(value, '$.kind') = 'seen'
		);
	`),
	// conduit-test-819ve.3: a tool row's status records only its outcome, and an open row has none.
	// Read from each row's stored facts: a background task's outcome leaves its metadata for its
	// status; open phases, a successful launch receipt's status and the Run's recorded `completed`
	// (an end with no result) clear; and a row that now has an outcome but no end ends at its last
	// update, which is where a replay ends a snapshot tool. The payload is never read. A stored end
	// stays even where a replay now ends the row earlier, at an outcome that arrived before its
	// completion: that outcome's time was never stored.
	// CASE, not AND, guards every
	// json_extract: SQLite throws on malformed JSON.
	"0105_tool_row_status_outcome": executeSqlStatements(`
		UPDATE message_parts SET
			status = CASE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.outcome') END
				WHEN 'completed' THEN 'completed'
				WHEN 'failed' THEN 'error'
				WHEN 'stopped' THEN 'stopped'
				ELSE CASE
					WHEN status IN ('started', 'running', 'pending') THEN NULL
					WHEN status = 'completed' AND ended_by = 'run' AND result IS NULL THEN NULL
					WHEN status = 'completed' AND ended_at IS NULL AND CASE WHEN json_valid(metadata)
						THEN json_extract(metadata, '$.backgrounded') IS 1 ELSE 0 END THEN NULL
					ELSE status END
				END,
			metadata = CASE WHEN CASE WHEN json_valid(metadata)
					THEN json_type(metadata, '$.outcome') IS NOT NULL ELSE 0 END
				THEN json_remove(metadata, '$.outcome') ELSE metadata END
		WHERE type = 'tool';
		UPDATE message_parts SET ended_at = updated_at
		WHERE type = 'tool' AND status IS NOT NULL AND ended_at IS NULL;
		UPDATE history_off_head SET row_json = json_set(row_json,
			'$.status', CASE CASE WHEN json_valid(json_extract(row_json, '$.metadata'))
					THEN json_extract(json_extract(row_json, '$.metadata'), '$.outcome') END
				WHEN 'completed' THEN 'completed'
				WHEN 'failed' THEN 'error'
				WHEN 'stopped' THEN 'stopped'
				ELSE CASE
					WHEN json_extract(row_json, '$.status') IN ('started', 'running', 'pending') THEN NULL
					WHEN json_extract(row_json, '$.status') = 'completed'
						AND json_extract(row_json, '$.ended_by') = 'run'
						AND json_extract(row_json, '$.result') IS NULL THEN NULL
					WHEN json_extract(row_json, '$.status') = 'completed'
						AND json_extract(row_json, '$.ended_at') IS NULL
						AND CASE WHEN json_valid(json_extract(row_json, '$.metadata'))
							THEN json_extract(json_extract(row_json, '$.metadata'), '$.backgrounded') IS 1
							ELSE 0 END THEN NULL
					ELSE json_extract(row_json, '$.status') END
				END,
			-- metadata is JSON text inside the row; || '' keeps json_remove's result a string.
			'$.metadata', CASE WHEN CASE WHEN json_valid(json_extract(row_json, '$.metadata'))
					THEN json_type(json_extract(row_json, '$.metadata'), '$.outcome') IS NOT NULL ELSE 0 END
				THEN json_remove(json_extract(row_json, '$.metadata'), '$.outcome') || ''
				ELSE json_extract(row_json, '$.metadata') END)
		WHERE source_table = 'message_parts' AND json_valid(row_json)
			AND json_extract(row_json, '$.type') = 'tool';
		UPDATE history_off_head
		SET row_json = json_set(row_json, '$.ended_at', json_extract(row_json, '$.updated_at'))
		WHERE source_table = 'message_parts' AND json_valid(row_json)
			AND json_extract(row_json, '$.type') = 'tool'
			AND json_extract(row_json, '$.status') IS NOT NULL
			AND json_extract(row_json, '$.ended_at') IS NULL;
	`),
	// conduit-test-819ve.6: a fork's copy keeps the end its source decided, and a copy of a row
	// still open at the fork was lost at the fork. Before Forked, a fork copied the end columns as
	// they stood, so such a copy stayed open, or its source's Run later ended it through the copied
	// run id. Read from stored facts: a fork is its first inheriting session.created in the log; a
	// copy's id is its source's plus `_<fork>`, so a fork of a fork's copy names every fork it passed
	// through and was lost at the first. A copy a Run ended keeps that end only if the ledger
	// decided the Run Ended on an event before that fork; with no such decision, its end time decides.
	"0106_fork_copy_tool_end": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Latest first, so each fork keeps its first inheriting session.created.
		const forks = new Map(
			(yield* sql<{
				session_id: string;
				source: string;
				at: number;
				sequence: number;
			}>`
				SELECT session_id, source, created_at AS at, sequence FROM (
					SELECT session_id, created_at, sequence,
						CASE WHEN json_valid(data) THEN CASE WHEN json_extract(data, '$.inheritsHistory') = 1
							THEN COALESCE(json_extract(data, '$.forkedFrom'), json_extract(data, '$.parentId'))
						END END AS source
					FROM events WHERE type = 'session.created')
				WHERE source IS NOT NULL ORDER BY sequence DESC`).map(
				({ session_id, ...fork }) => [session_id, fork] as const,
			),
		);
		// The event each Run Ended at, as its ledger decided it. A correction (the legacy conversion
		// among them) is stamped with a later event than the one its Runs Ended at, so it is no order.
		const runEnded = new Map(
			(yield* sql<{ run_id: string; sequence: number }>`
				SELECT json_extract(c.value, '$.value.runId') AS run_id, MIN(e.event_sequence) AS sequence
				FROM run_ledger_entries e, json_each(CASE WHEN json_valid(e.changes_json)
					THEN CASE WHEN json_type(e.changes_json) = 'array' THEN e.changes_json END END) c
				WHERE CASE WHEN json_valid(e.cause_json)
						THEN json_extract(e.cause_json, '$.event') IS NOT NULL ELSE 0 END
					AND json_extract(c.value, '$.kind') = 'run'
					AND json_extract(c.value, '$.value.phase') = 'Ended'
				GROUP BY 1 HAVING run_id IS NOT NULL`).map(
				({ run_id, sequence }) => [run_id, sequence] as const,
			),
		);
		/** The first fork a copy passed through, peeling its id's fork suffixes. */
		const firstFork = (id: string, session: string) => {
			let first: { at: number; sequence: number } | undefined;
			for (
				let fork = forks.get(session);
				fork !== undefined && id.endsWith(`_${session}`);
				fork = forks.get(session)
			) {
				first = fork;
				id = id.slice(0, -session.length - 1);
				session = fork.source;
			}
			return first;
		};
		type Copy = {
			id: string;
			session_id: string;
			run_id: string | null;
			ended_at: number | null;
			ended_by: string | null;
		};
		const lost = (rows: readonly Copy[]) =>
			rows.flatMap((row) => {
				const fork = firstFork(row.id, row.session_id);
				if (fork === undefined) return [];
				const ended =
					row.run_id === null ? undefined : runEnded.get(row.run_id);
				return row.ended_at === null ||
					(row.ended_by === "run" &&
						(ended === undefined
							? row.ended_at > fork.at
							: ended > fork.sequence))
					? [{ id: row.id, at: fork.at }]
					: [];
			});
		for (const { id, at } of lost(
			yield* sql<Copy>`SELECT p.id, m.session_id, p.run_id, p.ended_at, p.ended_by
				FROM message_parts p JOIN messages m ON m.id = p.message_id
				WHERE p.type = 'tool' AND (p.ended_at IS NULL OR p.ended_by = 'run')`,
		))
			yield* sql`UPDATE message_parts
				SET status = NULL, ended_at = ${at}, ended_by = 'lost', updated_at = ${at}
				WHERE id = ${id}`;
		for (const { id, at } of lost(
			yield* sql<Copy>`SELECT row_key AS id, session_id,
					json_extract(row_json, '$.run_id') AS run_id,
					json_extract(row_json, '$.ended_at') AS ended_at,
					json_extract(row_json, '$.ended_by') AS ended_by
				FROM history_off_head WHERE source_table = 'message_parts'
					AND CASE WHEN json_valid(row_json) THEN json_extract(row_json, '$.type') = 'tool' ELSE 0 END`,
		))
			yield* sql`UPDATE history_off_head SET row_json = json_set(row_json,
					'$.status', NULL, '$.ended_at', ${at}, '$.ended_by', 'lost', '$.updated_at', ${at})
				WHERE source_table = 'message_parts' AND row_key = ${id}`;
	}),
	// conduit-test-819ve.5: an open tool row whose runner scope already ended in the log closes as
	// lost at that end. A scope end is a label's lostDecided record in a stored ledger entry, at
	// its event's time. A label's Runs are those with a transmission on it or woken on it, as the
	// decider reads them. The row must have started before the end and not been resumed after it.
	// Deviation from a replay: a 0103 conversion entry records every legacy scope end at the last
	// legacy event, so those rows end at that event's time, not their scope's. Rows that already
	// have an end keep it (a replay may now end them lost earlier, conduit-test-819ve.17). 0122 ends
	// off-head copies by the same rule. The ledger tables and the event log hold only JSON the store
	// wrote.
	"0107_tool_row_lost_backfill": executeSqlStatements(`
		WITH RECURSIVE ends(session_id, label, seq, at) AS (
			SELECT e.session_id, json_extract(c.value, '$.key'), ev.sequence, ev.created_at
			FROM run_ledger_entries e, json_each(e.changes_json) c
			JOIN events ev ON ev.sequence = e.event_sequence
			WHERE json_extract(c.value, '$.kind') = 'lostDecided'
				AND json_extract(c.value, '$.value') IS 1
		), runs(run_id, seq, at) AS (
			SELECT json_extract(r.value_json, '$.runId'), ends.seq, ends.at
			FROM ends JOIN run_ledger_records r ON r.session_id = ends.session_id AND r.kind = 'run'
			WHERE EXISTS (SELECT 1 FROM json_each(r.value_json, '$.wakeLabels') w
					WHERE w.value = ends.label)
				OR EXISTS (SELECT 1 FROM run_ledger_records s, json_each(s.value_json, '$.txs') t
					WHERE s.session_id = ends.session_id AND s.kind = 'send'
						AND json_extract(s.value_json, '$.runId') = json_extract(r.value_json, '$.runId')
						AND json_extract(t.value, '$.label') = ends.label)
		), tree(id, seq, at) AS (
			SELECT p.id, runs.seq, runs.at FROM runs
			JOIN message_parts p ON p.run_id = runs.run_id AND p.type = 'tool'
			UNION
			SELECT p.id, tree.seq, tree.at FROM tree JOIN message_parts p ON p.parent_tool_id = tree.id
		), lost(id, at, seq) AS (
			-- The first end the row was open at: MIN picks the row its bare columns come from.
			SELECT tree.id, tree.at, MIN(tree.seq) FROM tree
			JOIN message_parts p ON p.id = tree.id
			JOIN messages m ON m.id = p.message_id
			WHERE p.ended_at IS NULL
				AND EXISTS (SELECT 1 FROM events e
					WHERE e.session_id = m.session_id AND e.type = 'tool.started'
						AND e.sequence < tree.seq AND json_extract(e.data, '$.partId') = p.id)
				AND NOT EXISTS (SELECT 1 FROM events e
					WHERE e.session_id = m.session_id AND e.type = 'tool.running'
						AND e.sequence > tree.seq AND json_extract(e.data, '$.partId') = p.id
						AND json_extract(e.data, '$.metadata.subagentResumed') IS 1)
			GROUP BY tree.id
		)
		UPDATE message_parts SET ended_at = lost.at, ended_by = 'lost', updated_at = lost.at
		FROM lost WHERE message_parts.id = lost.id;
	`),
	// 5dwwx.4: when a tool row last showed progress; its silence counts from it, or from its start.
	"0108_tool_row_last_progress": runAddColumnMigrationIfMissing(
		"message_parts",
		"last_progress_at",
		"ALTER TABLE message_parts ADD COLUMN last_progress_at INTEGER",
	),
	// 5dwwx.18: the session's agent, projected from session.agent_changed.
	"0109_sessions_agent": runAddColumnMigrationIfMissing(
		"sessions",
		"agent",
		"ALTER TABLE sessions ADD COLUMN agent TEXT",
	),
	// 5dwwx.43: a row conduit writes itself records its kind, and the event it is keyed on; NULL
	// is a conversation row the provider held. The last time anything parses an id: today's
	// prefixes, on the head path and off it (fork copies carry `_<fork>` suffixes).
	"0110_messages_kind_cause": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const kind = (id: string) => `CASE
			WHEN ${id} GLOB 'turn-error-[0-9]*' THEN 'turn_error'
			WHEN ${id} GLOB 'compaction-[0-9]*' THEN 'compaction'
			WHEN ${id} GLOB 'turn-notice-[0-9]*' OR ${id} GLOB 'lost-work-[0-9]*'
				OR ${id} GLOB 'stop-failed-[0-9]*' OR ${id} GLOB 'silence-[0-9]*' THEN 'notice'
			WHEN ${id} GLOB 'setup-*' THEN 'setup' END`;
		// The sequence follows the prefix: drop the prefix's letters and dashes, read the number.
		const cause = (id: string) =>
			`CASE WHEN ${kind(id)} != 'setup'
				THEN CAST(ltrim(${id}, 'abcdefghijklmnopqrstuvwxyz-') AS INTEGER) END`;
		yield* runAddColumnMigrationIfMissing(
			"messages",
			"kind",
			"ALTER TABLE messages ADD COLUMN kind TEXT CHECK (kind IN ('notice', 'turn_error', 'compaction', 'setup'))",
		);
		yield* runAddColumnMigrationIfMissing(
			"messages",
			"cause_sequence",
			"ALTER TABLE messages ADD COLUMN cause_sequence INTEGER",
		);
		yield* sql.unsafe(
			`UPDATE messages SET kind = ${kind("id")}, cause_sequence = ${cause("id")}
			WHERE ${kind("id")} IS NOT NULL`,
		);
		yield* sql.unsafe(
			`UPDATE history_off_head SET row_json = json_set(row_json,
				'$.kind', ${kind("row_key")}, '$.cause_sequence', ${cause("row_key")})
			WHERE source_table = 'messages' AND json_valid(row_json) AND ${kind("row_key")} IS NOT NULL`,
		);
		yield* sql`CREATE INDEX IF NOT EXISTS idx_messages_kind ON messages (kind, session_id)
			WHERE kind IS NOT NULL`;
	}),
	// conduit-test-819ve.26: thinking now ends with its Run or its runner scope. A part from before
	// it has no Run, so it reads them from a tool row of its message, or its subagent's Task row,
	// that one of them ended after the part started. Its span keeps its last activity.
	"0111_thinking_end_backfill": executeSqlStatements(`
		UPDATE message_parts SET status = 'completed'
		WHERE type = 'thinking' AND status = 'running' AND EXISTS (
			SELECT 1 FROM message_parts t
			WHERE t.type = 'tool' AND t.ended_by IN ('lost', 'run')
				AND t.ended_at >= message_parts.created_at
				AND (t.message_id = message_parts.message_id
					OR (t.message_id IN (SELECT parent.id FROM messages own
							JOIN sessions s ON s.id = own.session_id
							JOIN messages parent ON parent.session_id = s.parent_id
							WHERE own.id = message_parts.message_id)
						AND json_valid(t.metadata)
						AND json_extract(t.metadata, '$.childSessionId')
							= (SELECT session_id FROM messages WHERE id = message_parts.message_id))));
	`),
	// md2y.3: who launched the session through MCP, projected from session.created.
	"0112_sessions_launched_by": runAddColumnMigrationIfMissing(
		"sessions",
		"launched_by",
		"ALTER TABLE sessions ADD COLUMN launched_by TEXT",
	),
	"0113_input_drafts_launch_error": runAddColumnMigrationIfMissing(
		"input_drafts",
		"launch_error",
		"ALTER TABLE input_drafts ADD COLUMN launch_error TEXT",
	),
	// cjak5.6: a session's launch, projected. Before session.created carried it, a launched session
	// was marked by its creation's source; a Conduit worktree's ownership timed it and named its
	// branch, and an existing folder's first move named its kind.
	"0114_sessions_launch": Effect.gen(function* () {
		for (const [column, type] of [
			["launch_kind", "TEXT"],
			["launch_started_at", "INTEGER"],
			["launch_ready_at", "INTEGER"],
			["launch_branch", "TEXT"],
		] as const)
			yield* runAddColumnMigrationIfMissing(
				"sessions",
				column,
				`ALTER TABLE sessions ADD COLUMN ${column} ${type}`,
			);
		yield* executeSqlStatements(`
			UPDATE sessions SET
				launch_kind = CASE WHEN project_id = '${SCRATCH_PROJECT_SLUG}' THEN 'scratch' ELSE 'local' END,
				launch_started_at = created.created_at, launch_ready_at = created.created_at
			FROM (SELECT session_id, MIN(created_at) AS created_at FROM events
				WHERE type = 'session.created' AND json_valid(metadata)
					AND json_extract(metadata, '$.source') = 'conduit.launch'
				GROUP BY session_id) created
			WHERE sessions.id = created.session_id AND sessions.launch_kind IS NULL;
			UPDATE sessions SET launch_kind = 'new-worktree',
				launch_branch = json_extract(owned.data, '$.ownership[0].branchName'),
				launch_started_at = COALESCE(json_extract(owned.data, '$.ownership[0].startedAt'), launch_started_at)
			FROM (SELECT e.session_id, e.data FROM events e
				WHERE e.sequence = (SELECT MIN(first.sequence) FROM events first
					WHERE first.session_id = e.session_id AND first.type = 'session.workspace_changed'
						AND json_valid(first.data) AND json_extract(first.data, '$.cause') = 'launch'
						AND json_extract(first.data, '$.origin') = 'conduit'
						AND json_array_length(first.data, '$.ownership') > 0)) owned
			WHERE sessions.id = owned.session_id AND sessions.launch_kind IS NOT NULL;
			UPDATE sessions SET launch_kind = 'existing'
			WHERE launch_kind = 'local' AND EXISTS (SELECT 1 FROM events e
				WHERE e.session_id = sessions.id AND e.type = 'session.workspace_changed'
					AND json_valid(e.data) AND json_extract(e.data, '$.cause') = 'launch'
					AND json_extract(e.data, '$.origin') = 'existing');
		`);
	}),
	// ADR-0018: how long a tool ran is its end minus its start; nothing stores it. The baseline
	// column list above keeps `duration`, since a store adopted at migration 1 still has it.
	"0115_tool_row_drop_duration": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const columns = yield* sql<{
			name: string;
		}>`PRAGMA table_info(message_parts)`;
		if (columns.some(({ name }) => name === "duration"))
			yield* sql`ALTER TABLE message_parts DROP COLUMN duration`;
	}),
	// 5dwwx.32.4: an open Task row's newest step and latest progress anywhere below it.
	"0116_tool_row_family_step": Effect.gen(function* () {
		yield* runAddColumnMigrationIfMissing(
			"message_parts",
			"family_step_id",
			"ALTER TABLE message_parts ADD COLUMN family_step_id TEXT",
		);
		yield* runAddColumnMigrationIfMissing(
			"message_parts",
			"family_progress_at",
			"ALTER TABLE message_parts ADD COLUMN family_progress_at INTEGER",
		);
	}),
	// cjak5.25: a draft a failed launch returned to names that session and the text the hand-back
	// put ahead of the session's, so what reaches the session after its ending lands in the draft.
	"0117_input_drafts_returned": Effect.gen(function* () {
		for (const column of ["returned_from", "returned_text"])
			yield* runAddColumnMigrationIfMissing(
				"input_drafts",
				column,
				`ALTER TABLE input_drafts ADD COLUMN ${column} TEXT`,
			);
	}),
	// 5dwwx.39: the transmission whose outcome the Run Ledger's arm last wrote onto the row.
	"0118_outbox_settled_transmission": runAddColumnMigrationIfMissing(
		"provider_command_outbox",
		"settled_transmission",
		"ALTER TABLE provider_command_outbox ADD COLUMN settled_transmission INTEGER",
	),
	// cjak5.11: a send no longer claims its draft first, so a claim a stopped daemon left returns
	// the draft to its composer.
	"0119_input_drafts_release_claims": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`UPDATE input_drafts SET promoted_session_id = NULL
			WHERE promoted_session_id = ':input-draft-claim:'`;
	}),
	// conduit-test-5dwwx.32.2: a model silence notice its Run's later activity withdrew, and the
	// ledger row that says one is outstanding, so the arm folds activity only then.
	"0120_silence_notice_withdrawal": Effect.gen(function* () {
		yield* runAddColumnMigrationIfMissing(
			"messages",
			"withdrawn_sequence",
			"ALTER TABLE messages ADD COLUMN withdrawn_sequence INTEGER",
		);
		yield* runAddColumnMigrationIfMissing(
			"run_ledger_sessions",
			"notice_outstanding",
			"ALTER TABLE run_ledger_sessions ADD COLUMN notice_outstanding INTEGER NOT NULL DEFAULT 0",
		);
	}),
	// ADR-0017 (819ve.30): whether a tool runs in the background is one set-only column. A replay
	// sets it from any event's metadata.backgrounded, which the shallow merge keeps, so this reads it.
	// An archived part gets it too: restoring one reads every column from its JSON.
	"0121_tool_row_background": Effect.gen(function* () {
		yield* runAddColumnMigrationIfMissing(
			"message_parts",
			"background",
			"ALTER TABLE message_parts ADD COLUMN background INTEGER NOT NULL DEFAULT 0",
		);
		yield* executeSqlStatements(`
			UPDATE message_parts SET background = 1
			WHERE type = 'tool' AND json_valid(metadata)
				AND json_extract(metadata, '$.backgrounded') IS 1;
			UPDATE history_off_head SET row_json = json_set(row_json, '$.background',
				json_extract(row_json, '$.type') = 'tool'
					AND CASE WHEN json_valid(json_extract(row_json, '$.metadata'))
						THEN json_extract(json_extract(row_json, '$.metadata'), '$.backgrounded') IS 1
						ELSE 0 END)
			WHERE source_table = 'message_parts' AND json_valid(row_json);
		`);
	}),
	// 5dwwx.41: a claim is a lease, attempt_count and lease_owner, and writes no status. status is
	// derived: a row is running while its latest transmission is unsettled. The stored column keeps
	// what the arm and row creation write. Rows the claim left running read running again; every
	// other open row's transmissions are settled. A running row with no unsettled transmission,
	// which predates attempt counts, keeps its stored running.
	"0122_outbox_running_derived": runAddColumnMigrationIfMissing(
		"provider_command_outbox",
		"recorded_status",
		`
		DROP INDEX IF EXISTS idx_provider_command_outbox_status;
		DROP INDEX IF EXISTS idx_provider_command_outbox_process;
		ALTER TABLE provider_command_outbox RENAME COLUMN status TO recorded_status;
		UPDATE provider_command_outbox SET settled_transmission = attempt_count
			WHERE recorded_status IN ('pending', 'retryable_failed', 'held')
				AND attempt_count > COALESCE(settled_transmission, 0);
		UPDATE provider_command_outbox SET recorded_status = 'pending'
			WHERE recorded_status = 'running' AND attempt_count > COALESCE(settled_transmission, 0);
		ALTER TABLE provider_command_outbox ADD COLUMN lease_owner TEXT;
		ALTER TABLE provider_command_outbox ADD COLUMN status TEXT GENERATED ALWAYS AS (
			CASE WHEN recorded_status IN ('pending', 'retryable_failed')
				AND attempt_count > COALESCE(settled_transmission, 0)
			THEN 'running' ELSE recorded_status END) VIRTUAL;
		CREATE INDEX idx_provider_command_outbox_status
			ON provider_command_outbox (status, request_sequence);
		CREATE INDEX idx_provider_command_outbox_process
			ON provider_command_outbox (provider_process_id, request_sequence)
			WHERE effect_type <> 'send_turn' AND status IN ('pending', 'running', 'retryable_failed');
	`,
	),
	// conduit-test-819ve.32: Tool Call End writes a call's end wherever its row lives, so a cause
	// that arrives while a row is off the head path ends its copy too. The indexes keep a verb's
	// walk over copies off a scan; their expressions are Tool Call End's. The backfill applies
	// 0107's rule to copies, and to head rows it reaches only through one.
	"0123_tool_row_lost_backfill_off_head": executeSqlStatements(`
		CREATE INDEX IF NOT EXISTS idx_history_off_head_run ON history_off_head
			(${offHeadColumn("run_id")});
		CREATE INDEX IF NOT EXISTS idx_history_off_head_parent_tool ON history_off_head
			(${offHeadColumn("parent_tool_id")});
		${offHeadLost} UPDATE message_parts SET ended_at = lost.at, ended_by = 'lost', updated_at = lost.at
		FROM lost WHERE message_parts.id = lost.id;
		${offHeadLost} UPDATE history_off_head SET row_json = json_set(row_json,
			'$.ended_at', lost.at, '$.ended_by', 'lost', '$.updated_at', lost.at)
		FROM lost WHERE source_table = 'message_parts' AND row_key = lost.id;
	`),
	// 5dwwx.38: busy/idle is read from the Run Ledger (and a subagent child's open Run), so the
	// stored copy goes. SQLite drops no indexed column, so its index goes first.
	"0124_sessions_drop_status": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`DROP INDEX IF EXISTS idx_sessions_project_status`;
		const columns = yield* sql<{
			name: string;
		}>`PRAGMA table_info(sessions)`;
		if (columns.some(({ name }) => name === "status"))
			yield* sql`ALTER TABLE sessions DROP COLUMN status`;
	}),
	// 5dwwx.42: a receipt reads its side-effect status from its command's latest outbox row.
	"0125_outbox_command_latest": executeSqlStatements(`
		CREATE INDEX IF NOT EXISTS idx_provider_command_outbox_command
			ON provider_command_outbox (command_id, project_key, request_sequence);
	`),
	// c1sda.3: each Worktree Closure appends a marker, so the transcript divider outlives the mapping.
	"0126_sessions_worktree_markers": runAddColumnMigrationIfMissing(
		"sessions",
		"worktree_markers",
		"ALTER TABLE sessions ADD COLUMN worktree_markers TEXT NOT NULL DEFAULT '[]'",
	),
	// c1sda.5: a closed session's New worktree, folded from its events by the session projector. A
	// session closed before the column existed opens it from its closure markers, less the folders
	// mapped since.
	"0127_sessions_new_worktree": Effect.gen(function* () {
		yield* runAddColumnMigrationIfMissing(
			"sessions",
			"new_worktree",
			"ALTER TABLE sessions ADD COLUMN new_worktree TEXT",
		);
		const sql = yield* SqlClient.SqlClient;
		const closed = yield* sql<{ id: string; folders: string; mapped: string }>`
			SELECT id,
				(SELECT json_group_array(f.value) FROM json_each(worktree_markers) m, json_each(m.value, '$.folders') f
					WHERE json_extract(m.value, '$.kind') = 'closed') AS folders,
				(SELECT json_group_array(key) FROM json_each(workspace, '$.worktrees')) AS mapped
			FROM sessions WHERE new_worktree IS NULL AND worktree_markers <> '[]'`;
		for (const { id, folders, mapped } of closed) {
			const state = evolve(
				evolve(null, {
					kind: "closed",
					folders: JSON.parse(folders) as string[],
				}),
				{
					kind: "moved",
					folders: JSON.parse(mapped) as string[],
					newWorktree: false,
				},
			);
			if (state !== null)
				yield* sql`UPDATE sessions SET new_worktree = ${JSON.stringify(state)} WHERE id = ${id}`;
		}
	}),
	// conduit-test-mwj0q: a session's ledger goes with it, as its provider_runs do. A deleted session
	// left its rows, and every restart loaded the Open ones again. The log goes too: a session created
	// again under the same id numbers its entries from 1.
	"0128_run_ledger_session_delete": executeSqlStatements(`
		CREATE TRIGGER IF NOT EXISTS delete_session_run_ledger AFTER DELETE ON sessions
		BEGIN DELETE FROM run_ledger_sessions WHERE session_id = OLD.id; DELETE FROM run_ledger_records WHERE session_id = OLD.id; DELETE FROM run_ledger_entries WHERE session_id = OLD.id; END;
		DELETE FROM run_ledger_sessions WHERE session_id NOT IN (SELECT id FROM sessions);
		DELETE FROM run_ledger_records WHERE session_id NOT IN (SELECT id FROM sessions);
		DELETE FROM run_ledger_entries WHERE session_id NOT IN (SELECT id FROM sessions);
	`),
	// hyx7k.15: a subagent child's Run names the Task Run that launched it, the one place the link is
	// kept. The index holds only the open ones, which every write checks for an ended Task Run.
	"0129_provider_run_task_run": Effect.gen(function* () {
		yield* runAddColumnMigrationIfMissing(
			"provider_runs",
			"task_run",
			"ALTER TABLE provider_runs ADD COLUMN task_run TEXT",
		);
		yield* executeSqlStatements(`
			CREATE INDEX IF NOT EXISTS idx_provider_runs_open_task_run ON provider_runs (session_id)
			WHERE task_run IS NOT NULL AND status IN ('pending', 'running');
		`);
	}),
	// hyx7k.14: a runner's record says whether its tasks are known and marks a list entry the ledger
	// cannot name; it keeps no copy of the list. Lost work the ledger can name is a view over its Task
	// Runs, so only the unknown markers stay, renumbered: a list's records have no gaps.
	"0130_run_ledger_drop_task_set": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		for (const { session_id } of yield* sql<{ session_id: string }>`
			SELECT DISTINCT session_id FROM run_ledger_records
			WHERE kind IN ('runner', 'lostWork')`) {
			let markers = 0;
			for (const row of yield* sql<{ entry_seq: number; changes_json: string }>`
				SELECT entry_seq, changes_json FROM run_ledger_entries
				WHERE session_id = ${session_id} AND EXISTS (
					SELECT 1 FROM json_each(changes_json)
					WHERE json_extract(value, '$.kind') IN ('runner', 'lostWork')
				) ORDER BY entry_seq`) {
				const changes = (
					JSON.parse(row.changes_json) as StoredTaskSetChange[]
				).flatMap((change): readonly StoredTaskSetChange[] => {
					if (change.kind === "runner")
						return [{ ...change, value: withoutTaskList(change.value) }];
					if (change.kind !== "lostWork") return [change];
					return change.value.tag === "known"
						? []
						: [{ ...change, key: String(markers++) }];
				});
				yield* sql`UPDATE run_ledger_entries SET changes_json = ${JSON.stringify(changes)}
					WHERE session_id = ${session_id} AND entry_seq = ${row.entry_seq}`;
			}
			for (const row of yield* sql<{ id: number; value_json: string }>`
				SELECT id, value_json FROM run_ledger_records
				WHERE session_id = ${session_id} AND kind = 'runner'`)
				yield* sql`UPDATE run_ledger_records
					SET value_json = ${JSON.stringify(withoutTaskList(JSON.parse(row.value_json) as StoredRunner))}
					WHERE id = ${row.id}`;
		}
		yield* executeSqlStatements(`
			DELETE FROM run_ledger_records
			WHERE kind = 'lostWork' AND json_extract(value_json, '$.tag') = 'known';
			UPDATE run_ledger_records SET key = (
				SELECT COUNT(*) FROM run_ledger_records earlier
				WHERE earlier.session_id = run_ledger_records.session_id
					AND earlier.kind = 'lostWork' AND earlier.id < run_ledger_records.id
			) WHERE kind = 'lostWork';
		`);
	}),
	// hyx7k.5: when what a root's stream shows of a Task Run last changed, so it sends an ended run once.
	// The record's version is its own, and that of the turn its launching message is in and the Run that
	// turn is in; a Run's is its own; a session's family_version is when a session below it last joined
	// or left. Triggers stamp them because an older migration writes records through today's
	// commitLedger, before the column exists, and so that no writer can move what a run is read through
	// and leave it unmarked. A record that comes with a version, as a store import copies it, keeps it.
	"0131_task_run_versions": Effect.gen(function* () {
		yield* runAddColumnMigrationIfMissing(
			"run_ledger_records",
			"version",
			"ALTER TABLE run_ledger_records ADD COLUMN version INTEGER NOT NULL DEFAULT 0",
		);
		yield* runAddColumnMigrationIfMissing(
			"provider_runs",
			"version",
			"ALTER TABLE provider_runs ADD COLUMN version INTEGER NOT NULL DEFAULT 0",
		);
		yield* runAddColumnMigrationIfMissing(
			"sessions",
			"family_version",
			"ALTER TABLE sessions ADD COLUMN family_version INTEGER NOT NULL DEFAULT 0",
		);
		yield* executeSqlStatements(`
			CREATE INDEX IF NOT EXISTS idx_run_ledger_records_open_task_run ON run_ledger_records (session_id)
				WHERE kind = 'taskRun' AND json_extract(value_json, '$.state') = 'Open';
			CREATE INDEX IF NOT EXISTS idx_run_ledger_records_task_run_call
				ON run_ledger_records (json_extract(value_json, '$.toolCallId')) WHERE kind = 'taskRun';
		`);
		const now = "(SELECT value FROM read_model_counter WHERE id = 1)";
		const stamp = (which: string) =>
			`UPDATE run_ledger_records SET version = ${now} WHERE kind = 'taskRun' AND ${which};`;
		const stampCalls = (rows: string) =>
			stamp(
				`json_extract(value_json, '$.toolCallId') IN (SELECT part.call_id FROM ${rows})`,
			);
		const stampParents = (which: string) =>
			`UPDATE sessions SET family_version = ${now} WHERE id IN (${which});`;
		const triggers = {
			new_task_run: `AFTER INSERT ON run_ledger_records WHEN NEW.kind = 'taskRun' AND NEW.version = 0
				BEGIN ${stamp("id = NEW.id")} END`,
			changed_task_run: `AFTER UPDATE OF value_json ON run_ledger_records
				WHEN NEW.kind = 'taskRun' AND NEW.value_json IS NOT OLD.value_json
				BEGIN ${stamp("id = NEW.id")} END`,
			moved_message: `AFTER UPDATE OF turn_id ON messages WHEN NEW.turn_id IS NOT OLD.turn_id
				BEGIN ${stampCalls("message_parts part WHERE part.message_id = NEW.id AND part.type = 'tool'")} END`,
			moved_turn: `AFTER UPDATE OF run_id ON turns WHEN NEW.run_id IS NOT OLD.run_id
				BEGIN ${stampCalls(`messages message JOIN message_parts part ON part.message_id = message.id
					AND part.type = 'tool' WHERE message.turn_id = NEW.id`)} END`,
			moved_session: `AFTER UPDATE OF parent_id, side_thread ON sessions
				WHEN NEW.parent_id IS NOT OLD.parent_id OR NEW.side_thread IS NOT OLD.side_thread
				BEGIN ${stampParents("OLD.parent_id, NEW.parent_id")} END`,
			deleted_session: `AFTER DELETE ON sessions BEGIN ${stampParents("OLD.parent_id")} END`,
		};
		const sql = yield* SqlClient.SqlClient;
		for (const [name, trigger] of Object.entries(triggers))
			yield* sql.unsafe(
				`CREATE TRIGGER IF NOT EXISTS stamp_${name} ${trigger}`,
			);
	}),
} satisfies Record<
	string,
	Effect.Effect<void, SqlError | Migrator.MigrationError, SqlClient.SqlClient>
>;

/**
 * Session columns that hold state no event can rebuild, keyed by the migration
 * that adds them. A later migration that rebuilds `sessions` must carry them
 * across; test/unit/persistence/durable-session-columns.test.ts checks it.
 */
export const DURABLE_SESSION_COLUMNS = {
	seen_version: "0024_session_attention",
	history_complete: "0028_sessions_history_complete",
} as const satisfies Record<string, keyof typeof effectMigrationEntries>;

export function makeEffectMigrationLoader(
	entries: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>,
): Migrator.Loader {
	return Effect.gen(function* () {
		const seenIds = new Set<number>();
		const seenNames = new Set<string>();
		for (const key of Object.keys(entries)) {
			const match = key.match(migrationKeyPattern);
			if (!match) {
				return yield* Effect.fail(
					migrationRegistryError(
						`Migration key "${key}" must match "<number>_<name>"`,
					),
				);
			}

			const id = Number(match[1]);
			const name = match[2];
			if (!Number.isInteger(id) || id <= 0) {
				return yield* Effect.fail(
					migrationRegistryError(
						`Migration key "${key}" must use a positive integer id`,
					),
				);
			}
			if (!name || name.trim() === "") {
				return yield* Effect.fail(
					migrationRegistryError(`Migration key "${key}" must include a name`),
				);
			}
			if (seenIds.has(id)) {
				return yield* Effect.fail(
					migrationRegistryError(`Duplicate migration id ${id}`),
				);
			}
			if (seenNames.has(name)) {
				return yield* Effect.fail(
					migrationRegistryError(`Duplicate migration name "${name}"`),
				);
			}
			seenIds.add(id);
			seenNames.add(name);
		}

		if (seenIds.size > 0 && !seenIds.has(1)) {
			return yield* Effect.fail(
				migrationRegistryError("Migration ids must start at 1"),
			);
		}

		return yield* Migrator.fromRecord(entries);
	});
}

export function makeEffectSqlMigrator(
	entries: Record<
		string,
		Effect.Effect<void, unknown, SqlClient.SqlClient>
	> = effectMigrationEntries,
): Effect.Effect<
	ReadonlyArray<readonly [id: number, name: string]>,
	Migrator.MigrationError | SqlError,
	SqlClient.SqlClient
> {
	return Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const registry = yield* makeEffectMigrationLoader(entries);
		return yield* sql.withTransaction(
			Effect.gen(function* () {
				const caughtUp: Array<readonly [number, string]> = [];
				const expectedNames = new Map(registry.map(([id, name]) => [id, name]));
				const knownNames = new Set(registry.map(([, name]) => name));
				const ledger = yield* sql<{ name: string }>`
			SELECT name FROM sqlite_master
			WHERE type = 'table' AND name = ${EFFECT_SQL_MIGRATIONS_TABLE}`;
				if (ledger.length > 0) {
					const recorded = yield* sql<{
						migration_id: number;
						name: string;
					}>`
				SELECT migration_id, name FROM effect_sql_migrations
				ORDER BY migration_id`;
					const firstMismatch = recorded.findIndex(
						(row) => expectedNames.get(row.migration_id) !== row.name,
					);
					const mismatch = recorded[firstMismatch];
					if (mismatch !== undefined) {
						const suffix = recorded.slice(firstMismatch);
						const unknown = suffix.find((row) => !knownNames.has(row.name));
						if (unknown) {
							return yield* Effect.fail(
								migrationRegistryError(
									`Unknown recorded migration ${unknown.name} at Effect id ${unknown.migration_id}; refusing to migrate`,
								),
							);
						}
						// Known names recorded at divergent ids are replayed in registry order.
						yield* sql`DELETE FROM effect_sql_migrations
					WHERE migration_id >= ${mismatch.migration_id}`;
					}
					const retained = mismatch
						? recorded.slice(0, firstMismatch)
						: recorded;
					const latestId = retained.at(-1)?.migration_id ?? 0;
					const recordedIds = new Set(retained.map((row) => row.migration_id));
					// The upstream migrator only runs IDs above the recorded maximum.
					// Fill registered gaps without replaying or rewriting later migrations.
					for (const [key, migration] of Object.entries(entries).sort(
						([left], [right]) =>
							Number.parseInt(left, 10) - Number.parseInt(right, 10),
					)) {
						const id = Number.parseInt(key, 10);
						if (id > latestId || recordedIds.has(id)) continue;
						const name = key.slice(key.indexOf("_") + 1);
						yield* migration.pipe(
							Effect.mapError(
								(cause) =>
									new Migrator.MigrationError({
										cause,
										kind: "Failed",
										message: `Migration "${id}_${name}" failed`,
									}),
							),
						);
						yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
						caughtUp.push([id, name]);
					}
				}
				const appended = yield* Migrator.make({})({
					loader: Effect.succeed(registry),
					table: EFFECT_SQL_MIGRATIONS_TABLE,
				});
				return [...caughtUp, ...appended];
			}),
		);
	});
}
