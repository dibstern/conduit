/**
 * The Run Ledger's store (AMENDMENT-2026-12-09-DECIDED-RECORDS, "The module"): the only writer of
 * the run_ledger_* tables and the only reader of the ledger's log. Other modules may read the
 * per-session row in SQL; nothing else writes it.
 */
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { isKnownDriverKind } from "../../contracts/provider-instance.js";
import {
	initialSessionLedgerState,
	type LedgerEvent,
	replay,
	type SessionLedgerState,
	viewLedger,
} from "../../provider/run-ledger/run-ledger-decider.js";
import type {
	LedgerView,
	ProviderKind,
} from "../../provider/run-ledger/run-ledger-model.js";
import { harnessForModelProvider } from "../../provider/turn-settings.js";

/**
 * The per-session row (3.12): Quiescent, or Open with its earliest alarm, and the active Run main's
 * tool projector stamps a new tool row with (82tn.45).
 */
export interface LedgerRow {
	readonly state: "Quiescent" | "Open";
	readonly alarmAt: number | null;
	readonly activeRunId: string | null;
}

/** 3.12 Load: a Run not Ended, an unsettled send, a pending interaction or native command, a
 * future alarm, or background tasks live or unknown. */
export const ledgerRow = (
	view: LedgerView,
	alarmAt: number | undefined,
): LedgerRow =>
	view.active !== undefined ||
	view.anythingMayAct ||
	alarmAt !== undefined ||
	view.tasks.tag !== "none" ||
	view.interactions.some(
		(interaction) =>
			interaction.tag === "Pending" || interaction.delivery !== "settled",
	) ||
	view.nativeCommands.some(
		(command) =>
			command.tag === "Sent" ||
			command.tag === "Started" ||
			command.tag === "Queued",
	)
		? {
				state: "Open",
				alarmAt: alarmAt ?? null,
				activeRunId: view.active?.runId ?? null,
			}
		: { state: "Quiescent", alarmAt: null, activeRunId: null };

export interface Ledger {
	readonly provider: ProviderKind;
	readonly state: SessionLedgerState;
	readonly entrySeq: number;
	readonly stamp: string | null;
	readonly eventSequence: number;
	readonly row: LedgerRow | undefined;
}

/**
 * Each session's last fold, so a load replays only the entries stored since.
 */
const folds = new WeakMap<
	SqlClient.SqlClient,
	Map<string, Omit<Ledger, "row">>
>();

/** Rebuild one session's ledger from its entries (3.12, LI4); undefined with no session row. */
export const loadLedger = (
	sessionId: string,
): Effect.Effect<Ledger | undefined, SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<{
			provider: string;
			state: LedgerRow["state"];
			alarm_at: number | null;
			active_run_id: string | null;
		}>`SELECT provider, state, alarm_at, active_run_id FROM run_ledger_sessions
			WHERE session_id = ${sessionId}`;
		const [session] = row
			? [{ provider: row.provider, model_provider: null }]
			: yield* sql<{
					provider: string;
					model_provider: string | null;
				}>`SELECT provider, model_provider FROM sessions WHERE id = ${sessionId}`;
		if (!session) return undefined;
		// 3.12: the ledger's provider is the instance's driver kind. A named instance's id
		// ("work-oc") names none, so its session's model pick names it: creation holds a pick's
		// harness to the instance's driver. With neither, Claude's (gap, reported).
		const provider = isKnownDriverKind(session.provider)
			? session.provider
			: session.model_provider
				? harnessForModelProvider(session.model_provider)
				: "claude";
		const entriesFrom = (entrySeq: number) =>
			sql<{
				entry_seq: number;
				event_sequence: number;
				stamp: string;
				entry_json: string;
			}>`SELECT entry_seq, event_sequence, stamp, entry_json FROM run_ledger_entries
				WHERE session_id = ${sessionId} AND entry_seq >= ${entrySeq} ORDER BY entry_seq`;
		let sessions = folds.get(sql);
		if (!sessions) folds.set(sql, (sessions = new Map()));
		const cached = sessions.get(sessionId);
		const tail =
			cached?.provider === provider ? yield* entriesFrom(cached.entrySeq) : [];
		// The fold extends only while its last entry is still stored: a rolled-back write drops it.
		const base =
			cached?.provider === provider &&
			(cached.stamp === null ||
				(tail[0]?.entry_seq === cached.entrySeq &&
					tail[0].stamp === cached.stamp))
				? cached
				: undefined;
		const entries = base
			? tail.filter((entry) => entry.entry_seq > base.entrySeq)
			: yield* entriesFrom(0);
		const last = entries.at(-1);
		const fold = {
			provider,
			// Entries are the decider's own plain-JSON facts; the boundary casts them back.
			state: replay(
				base?.state ?? initialSessionLedgerState(sessionId, provider),
				entries.map((entry) => JSON.parse(entry.entry_json) as LedgerEvent),
			),
			entrySeq: last?.entry_seq ?? base?.entrySeq ?? 0,
			stamp: last?.stamp ?? base?.stamp ?? null,
			eventSequence: last?.event_sequence ?? base?.eventSequence ?? 0,
		};
		sessions.set(sessionId, fold);
		return {
			...fold,
			row: row
				? {
						state: row.state,
						alarmAt: row.alarm_at,
						activeRunId: row.active_run_id,
					}
				: undefined,
		};
	});

/** One session's view, rebuilt from its entries. */
export const loadLedgerView = (sessionId: string) =>
	loadLedger(sessionId).pipe(
		Effect.map((ledger) => ledger && viewLedger(ledger.state)),
	);

/** 3.3 (CONTRACT.md 312): the Session's provider, stored when the session is created. */
export const createLedgerSession = (sessionId: string, provider: ProviderKind) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) => sql`INSERT INTO run_ledger_sessions (session_id, provider, state, alarm_at)
			VALUES (${sessionId}, ${provider}, 'Quiescent', NULL)
			ON CONFLICT (session_id) DO NOTHING`,
	);

/**
 * Records a decision's entries for the main event at eventSequence, inside the caller's write
 * (D58), and returns the ledger after it with its view. A rollback discards the entries and the
 * row; the next load then finds the stored log no longer matches the fold and rebuilds.
 */
export const commitLedger = (
	sessionId: string,
	ledger: Ledger,
	decision: {
		readonly events: readonly LedgerEvent[];
		readonly alarmAt?: number | undefined;
	},
	eventSequence: number,
): Effect.Effect<
	{ readonly ledger: Ledger; readonly view: LedgerView },
	SqlError,
	SqlClient.SqlClient
> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const stamp = randomUUID();
		for (const [index, entry] of decision.events.entries())
			yield* sql`INSERT INTO run_ledger_entries
				(session_id, entry_seq, event_sequence, stamp, entry_json)
				VALUES (${sessionId}, ${ledger.entrySeq + index + 1}, ${eventSequence},
					${stamp}, ${JSON.stringify(entry)})`;
		const state = replay(ledger.state, decision.events);
		const view = viewLedger(state);
		const row = ledgerRow(view, decision.alarmAt);
		// A15: the row is written only when its value changes.
		if (
			row.state !== ledger.row?.state ||
			row.alarmAt !== ledger.row.alarmAt ||
			row.activeRunId !== ledger.row.activeRunId
		)
			yield* sql`INSERT INTO run_ledger_sessions
				(session_id, provider, state, alarm_at, active_run_id)
				VALUES (${sessionId}, ${ledger.provider}, ${row.state}, ${row.alarmAt},
					${row.activeRunId})
				ON CONFLICT (session_id) DO UPDATE SET state = excluded.state,
					alarm_at = excluded.alarm_at, active_run_id = excluded.active_run_id`;
		const fold = {
			provider: ledger.provider,
			state,
			entrySeq: ledger.entrySeq + decision.events.length,
			stamp,
			eventSequence,
		};
		folds.get(sql)?.set(sessionId, fold);
		return { ledger: { ...fold, row }, view };
	});

/**
 * 3.7: the sessions of these projects whose alarm is due by dueBy, earliest first, each with its
 * last entry so the scheduler fires an alarm again only after the ledger records something.
 */
export const dueLedgerAlarms = (projectIds: readonly string[], dueBy: number) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) => sql<{
			session_id: string;
			alarm_at: number;
			entry_seq: number | null;
			provider: string;
		}>`SELECT l.session_id, l.alarm_at, s.provider, (SELECT MAX(entry_seq)
				FROM run_ledger_entries r WHERE r.session_id = l.session_id) AS entry_seq
			FROM run_ledger_sessions l JOIN sessions s ON s.id = l.session_id
			WHERE l.alarm_at <= ${dueBy}
				AND s.project_id IN (SELECT value FROM json_each(${JSON.stringify(projectIds)}))
			ORDER BY l.alarm_at, l.session_id`,
	);
