/**
 * The Run Ledger's store (AMENDMENT-2026-12-09-DECIDED-RECORDS, "The module"): the only writer of
 * the run_ledger_* tables and the only reader of the ledger's log and records. Other modules may
 * read the per-session row in SQL; nothing else writes it. A load reads records and replays
 * nothing, so no cache can disagree with what a reload would build.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import {
	getProviderDriver,
	isKnownDriverKind,
} from "../../contracts/provider-instance.js";
import {
	eventChanges,
	evolve,
	hasOffListAlarm,
	initialSessionLedgerState,
	type LedgerEvent,
	ledgerNoticed,
	permissionTimeoutCommandId,
	recordsEvent,
	resolvedInteractionIds,
	type SessionLedgerState,
	timedOutPermissionIds,
	viewLedger,
} from "../../provider/run-ledger/run-ledger-decider.js";
import type {
	LedgerView,
	ProviderKind,
	TaskRunOutcome,
} from "../../provider/run-ledger/run-ledger-model.js";
import {
	decodeChange,
	encodeChange,
	type StoredChange,
} from "../../provider/run-ledger/run-ledger-records.js";
import { harnessForModelProvider } from "../../provider/turn-settings.js";
import { type CanonicalEvent, canonicalEvent } from "../events.js";

/**
 * The per-session row (3.12): Quiescent, or Open with its earliest alarm, and the active Run main's
 * tool projector stamps a new tool row with (82tn.45).
 */
export interface LedgerRow {
	readonly state: "Quiescent" | "Open";
	readonly alarmAt: number | null;
	readonly activeRunId: string | null;
	/** D64: a model silence notice is outstanding, so the arm folds the session's activity. */
	readonly noticeOutstanding: boolean;
}

const pending = (interaction: LedgerView["interactions"][number]) =>
	interaction.tag === "Pending" || interaction.delivery !== "settled";
const unsettled = new Set(["Sent", "Started", "Queued"]);

/** 3.12 Load: a Run not Ended, an unsettled send, a pending interaction or native command, or
 * background tasks live or unknown. */
const mayAct = (view: LedgerView) =>
	view.active !== undefined ||
	view.anythingMayAct ||
	view.tasks.tag !== "none" ||
	view.interactions.some(pending) ||
	view.nativeCommands.some((command) => unsettled.has(command.tag));

/** Open while anything may act or an alarm is due; Quiescent otherwise. */
export const ledgerRow = (
	state: SessionLedgerState,
	view: LedgerView,
	alarmAt: number | undefined,
): LedgerRow =>
	mayAct(view) || alarmAt !== undefined
		? {
				state: "Open",
				alarmAt: alarmAt ?? null,
				activeRunId: view.active?.runId ?? null,
				noticeOutstanding: ledgerNoticed(state),
			}
		: {
				state: "Quiescent",
				alarmAt: null,
				activeRunId: null,
				noticeOutstanding: false,
			};

export interface Ledger {
	readonly provider: ProviderKind;
	readonly state: SessionLedgerState;
	/** The last log row's, 0 before any (the scheduler's fired key reads it). */
	readonly entrySeq: number;
	/** The last main event decided (LI11): the arm decides only later ones. */
	readonly eventSequence: number;
	readonly row: LedgerRow | undefined;
}

/** Why a decision was stored: the main event it decides, or a correction (never read by evolve). */
export type LedgerCause =
	| { readonly event: number }
	| { readonly correction: string };

const providerOf = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [session] = yield* sql<{
			provider: string;
			model_provider: string | null;
		}>`SELECT provider, model_provider FROM sessions WHERE id = ${sessionId}`;
		if (!session) return undefined;
		// 3.12: the ledger's provider is the instance's driver kind. A named instance's id
		// ("work-oc") names none, so its session's model pick names it: creation holds a pick's
		// harness to the instance's driver. With neither, Claude's (gap, reported).
		return isKnownDriverKind(session.provider)
			? session.provider
			: session.model_provider
				? harnessForModelProvider(session.model_provider)
				: "claude";
	});

/** One session's ledger from its records (LI4); undefined with neither a ledger nor a session row. */
export const loadLedger = (
	sessionId: string,
): Effect.Effect<Ledger | undefined, SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<{
			provider: ProviderKind;
			state: LedgerRow["state"];
			alarm_at: number | null;
			active_run_id: string | null;
			notice_outstanding: number;
			event_sequence: number;
			entry_seq: number;
		}>`SELECT provider, state, alarm_at, active_run_id, notice_outstanding, event_sequence,
				entry_seq
			FROM run_ledger_sessions WHERE session_id = ${sessionId}`;
		const provider = row?.provider ?? (yield* providerOf(sessionId));
		if (!provider) return undefined;
		const initial = initialSessionLedgerState(sessionId, provider);
		if (!row)
			return {
				provider,
				state: initial,
				entrySeq: 0,
				eventSequence: 0,
				row: undefined,
			};
		const records = yield* sql<{
			kind: StoredChange["kind"];
			key: string;
			value_json: string;
		}>`SELECT kind, key, value_json FROM run_ledger_records WHERE session_id = ${sessionId}
			ORDER BY id`;
		const changes = records.map((record) =>
			decodeChange({
				kind: record.kind,
				key: record.key,
				value: JSON.parse(record.value_json),
			}),
		);
		return {
			provider,
			state: evolve(initial, recordsEvent(changes)),
			entrySeq: row.entry_seq,
			eventSequence: row.event_sequence,
			row: {
				state: row.state,
				alarmAt: row.alarm_at,
				activeRunId: row.active_run_id,
				noticeOutstanding: row.notice_outstanding === 1,
			},
		};
	});

/** One session's view, from its records. */
export const loadLedgerView = (sessionId: string) =>
	loadLedger(sessionId).pipe(
		Effect.map((ledger) => ledger && viewLedger(ledger.state)),
	);

/** 3.3 (CONTRACT.md 312): the Session's provider, stored when the session is created. */
export const createLedgerSession = (
	sessionId: string,
	provider: ProviderKind,
) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(
			sql,
		) => sql`INSERT INTO run_ledger_sessions (session_id, provider, state, alarm_at)
			VALUES (${sessionId}, ${provider}, 'Quiescent', NULL)
			ON CONFLICT (session_id) DO NOTHING`,
	);

/**
 * Stores a decision inside the caller's write (D58): one log row holding its changes, the same
 * changes upserted into the records, and the index row. A decision with no events stores no log row
 * but still marks its main event decided (LI11). A rollback discards all of it. The only writer of
 * ledger records (LI12).
 */
export const commitLedger = (
	sessionId: string,
	ledger: Ledger,
	decision: {
		readonly events: readonly LedgerEvent[];
		readonly alarmAt?: number | undefined;
	},
	cause: LedgerCause,
): Effect.Effect<
	{ readonly ledger: Ledger; readonly view: LedgerView },
	SqlError,
	SqlClient.SqlClient
> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const state = decision.events.reduce(evolve, ledger.state);
		const view = viewLedger(state);
		const changes = decision.events.flatMap(eventChanges).map(encodeChange);
		const entrySeq = ledger.entrySeq + (changes.length > 0 ? 1 : 0);
		if (changes.length > 0) {
			yield* sql`INSERT INTO run_ledger_entries
				(session_id, entry_seq, event_sequence, cause_json, changes_json)
				VALUES (${sessionId}, ${entrySeq}, ${"event" in cause ? cause.event : ledger.eventSequence},
					${JSON.stringify(cause)}, ${JSON.stringify(changes)})`;
			for (const change of changes)
				yield* change.value === null
					? sql`DELETE FROM run_ledger_records WHERE session_id = ${sessionId}
						AND kind = ${change.kind} AND key = ${change.key}`
					: sql`INSERT INTO run_ledger_records (session_id, kind, key, value_json)
						VALUES (${sessionId}, ${change.kind}, ${change.key}, ${JSON.stringify(change.value)})
						ON CONFLICT (session_id, kind, key) DO UPDATE SET value_json = excluded.value_json`;
		}
		const row =
			changes.length > 0 || !ledger.row
				? ledgerRow(state, view, decision.alarmAt)
				: ledger.row;
		const eventSequence = "event" in cause ? cause.event : ledger.eventSequence;
		yield* sql`INSERT INTO run_ledger_sessions
			(session_id, provider, state, alarm_at, active_run_id, notice_outstanding, event_sequence,
				entry_seq)
			VALUES (${sessionId}, ${ledger.provider}, ${row.state}, ${row.alarmAt},
				${row.activeRunId}, ${row.noticeOutstanding ? 1 : 0}, ${eventSequence}, ${entrySeq})
			ON CONFLICT (session_id) DO UPDATE SET state = excluded.state,
				alarm_at = excluded.alarm_at, active_run_id = excluded.active_run_id,
				notice_outstanding = excluded.notice_outstanding,
				event_sequence = excluded.event_sequence, entry_seq = excluded.entry_seq`;
		return {
			ledger: {
				provider: ledger.provider,
				state,
				entrySeq,
				eventSequence,
				row,
			},
			view,
		};
	});

/**
 * 3.7: the sessions of these projects whose alarm is due by dueBy, earliest first, each with its
 * last log row so the scheduler fires an alarm again only after the ledger records something.
 */
export const dueLedgerAlarms = (projectIds: readonly string[], dueBy: number) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) => sql<{
			session_id: string;
			alarm_at: number;
			entry_seq: number;
			provider: string;
		}>`SELECT l.session_id, l.alarm_at, s.provider, l.entry_seq
			FROM run_ledger_sessions l JOIN sessions s ON s.id = l.session_id
			WHERE l.alarm_at <= ${dueBy}
				AND s.project_id IN (SELECT value FROM json_each(${JSON.stringify(projectIds)}))
			ORDER BY l.alarm_at, l.session_id`,
	);

/**
 * 8.3 (hyx7k.17): the sessions with an off-list alarm waiting, due or not. Every project's: one
 * registered later in the daemon's life would otherwise fire an alarm stored before its start.
 */
export const ledgerOffListAlarms = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const armed = yield* sql<{ session_id: string; provider: string }>`
		SELECT l.session_id, s.provider
		FROM run_ledger_sessions l JOIN sessions s ON s.id = l.session_id
		WHERE l.alarm_at IS NOT NULL ORDER BY l.session_id`;
	return yield* Effect.filter(armed, ({ session_id }) =>
		Effect.map(
			loadLedger(session_id),
			(ledger) => ledger !== undefined && hasOffListAlarm(ledger.state),
		),
	);
});

/**
 * 3.10: the prompts still pending in the named projects whose OpenCode session's ledger resolved
 * them (a Stop or Run now commit, session end). OpenCode's abort carries no interaction, so
 * nothing else reports these; a runner's ask resolves when its runner ends it, and a retired
 * OpenCode process's ask expires when answered or replaced (retirePendingPrompts).
 */
export const ledgerResolvedPrompts = (projectIds: readonly string[]) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const pending = yield* sql<{
			id: string;
			sessionId: string;
			type: "permission" | "question";
			provider: ProviderKind;
		}>`SELECT pa.id, pa.session_id AS sessionId, pa.type, l.provider
			FROM pending_approvals pa JOIN sessions s ON s.id = pa.session_id
			JOIN run_ledger_sessions l ON l.session_id = pa.session_id
			WHERE pa.status = 'pending'
				AND s.project_id IN (SELECT value FROM json_each(${JSON.stringify(projectIds)}))
			ORDER BY pa.created_at, pa.id`;
		const resolved = new Map<string, ReadonlySet<string>>();
		const prompts: Omit<(typeof pending)[number], "provider">[] = [];
		for (const { provider, ...prompt } of pending) {
			if (getProviderDriver(provider)?.runsOpenCodeServer !== true) continue;
			let ids = resolved.get(prompt.sessionId);
			if (ids === undefined) {
				const ledger = yield* loadLedger(prompt.sessionId);
				ids = ledger ? resolvedInteractionIds(ledger.state) : new Set();
				resolved.set(prompt.sessionId, ids);
			}
			if (ids.has(prompt.id)) prompts.push(prompt);
		}
		return prompts;
	});

/**
 * 3.10 (AMENDMENT-2026-12-18-PERMISSION-TIMEOUT): the named sessions' permissions still pending
 * that their ledger answered at its timeout, with the answer's commandId and the prompt's target.
 */
export const ledgerTimedOutPermissions = (sessionIds: readonly string[]) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const pending = yield* sql<{
			id: string;
			sessionId: string;
			providerProcessId: string | null;
			providerRequestId: string | null;
		}>`SELECT id, session_id AS sessionId, provider_process_id AS providerProcessId,
				provider_request_id AS providerRequestId
			FROM pending_approvals
			WHERE type = 'permission' AND status = 'pending'
				AND session_id IN (SELECT value FROM json_each(${JSON.stringify(sessionIds)}))
			ORDER BY created_at, id`;
		const timedOut = new Map<string, ReadonlySet<string>>();
		const prompts: ((typeof pending)[number] & { commandId: string })[] = [];
		for (const prompt of pending) {
			let ids = timedOut.get(prompt.sessionId);
			if (ids === undefined) {
				const ledger = yield* loadLedger(prompt.sessionId);
				ids = ledger ? timedOutPermissionIds(ledger.state) : new Set();
				timedOut.set(prompt.sessionId, ids);
			}
			if (ids.has(prompt.id))
				prompts.push({
					...prompt,
					commandId: permissionTimeoutCommandId(prompt.id),
				});
		}
		return prompts;
	});

/**
 * 8.3 (hyx7k.15): ends each open child Run whose Task Run has ended, as the Task Run first
 * ended: completed, failed as an error, stopped and lost as interrupted. The root session's
 * ledger holds the Task Runs of every agent under it, nested ones too. A child Run whose Task
 * Run the ledger has yet to hear of stays open.
 */
export const settleEndedTaskRuns = <E, R>(
	persistEvents: (
		events: readonly CanonicalEvent[],
	) => Effect.Effect<void, E, R>,
	projectId?: string,
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const ended = yield* sql<{
			session_id: string;
			run_id: string;
			provider: string;
			outcome: TaskRunOutcome;
			error: string | null;
		}>`SELECT run.session_id, run.id AS run_id, root.provider,
				json_extract(task.value_json, '$.outcome') AS outcome,
				json_extract(task.value_json, '$.error') AS error
			FROM provider_runs run JOIN sessions child ON child.id = run.session_id
			JOIN run_ledger_sessions root ON root.session_id = child.parent_id
			JOIN run_ledger_records task ON task.session_id = root.session_id AND task.kind = 'taskRun'
			WHERE run.task_run IS NOT NULL AND run.status IN ('pending', 'running')
				AND (${projectId ?? null} IS NULL OR child.project_id = ${projectId ?? null})
				AND json_extract(task.value_json, '$.state') = 'Ended'
				AND json_extract(task.value_json, '$.key.taskId') = json_extract(run.task_run, '$.taskId')
				AND json_extract(task.value_json, '$.key.runId') = json_extract(run.task_run, '$.runId')
			ORDER BY run.requested_at, run.id`;
		if (ended.length === 0) return;
		const terminals = ended.map(
			({ session_id, run_id, provider, outcome, error }) => {
				const options = { provider, metadata: { runId: run_id } };
				if (outcome === "failed")
					return canonicalEvent(
						"turn.error",
						session_id,
						{ messageId: "", error: error ?? "Claude subagent failed" },
						options,
					);
				return canonicalEvent(
					outcome === "completed" ? "turn.completed" : "turn.interrupted",
					session_id,
					{ messageId: "" },
					options,
				);
			},
		);
		yield* persistEvents(terminals);
	});
