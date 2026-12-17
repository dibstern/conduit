/**
 * The decided-records conversion (AMENDMENT-2026-12-09-DECIDED-RECORDS, "Conversion"): the one place
 * that reads the legacy command log. Each session's commands are folded once with today's rules and
 * committed as a correction, after which the ledger loads records and never replays.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
	correctionTo,
	decide,
	eventChanges,
	evolve,
	foldLegacyLog,
	initialSessionLedgerState,
} from "../../provider/run-ledger/run-ledger-decider.js";
import type { ProviderKind } from "../../provider/run-ledger/run-ledger-model.js";
import { commandFor, RUN_LEDGER_POLICY } from "./run-ledger-arm.js";
import { commitLedger, type LedgerRow } from "./run-ledger-store.js";
import {
	decodeStoredEventRow,
	type StoredEventRow,
} from "./stored-event-row.js";

const JOIN_CORRECTION =
	"conduit-test-4dgrf: steer join dropped before 3e7e51d2";

/** Genesis (step 2): every session's legacy fold, committed as `{ correction: "conversion" }`. */
export const convertLegacyLedgers = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const sessions = yield* sql<{
		session_id: string;
		provider: ProviderKind;
		state: LedgerRow["state"];
		alarm_at: number | null;
		active_run_id: string | null;
		event_sequence: number;
	}>`SELECT l.session_id, l.provider, l.state, l.alarm_at, l.active_run_id,
			COALESCE((SELECT MAX(c.event_sequence) FROM run_ledger_commands_legacy c
				WHERE c.session_id = l.session_id), 0) AS event_sequence
		FROM run_ledger_sessions l ORDER BY l.session_id`;
	for (const session of sessions) {
		const entries = yield* sql<{
			entry_json: string;
			event_sequence: number;
		}>`SELECT entry_json, event_sequence FROM run_ledger_commands_legacy
			WHERE session_id = ${session.session_id} ORDER BY entry_seq`;
		const commands = entries.map(
			(entry) => JSON.parse(entry.entry_json) as unknown,
		);
		const initial = initialSessionLedgerState(
			session.session_id,
			session.provider,
		);
		const folded = foldLegacyLog(initial, commands);
		const genesis = correctionTo(initial, folded);
		const { ledger } = yield* commitLedger(
			session.session_id,
			{
				provider: session.provider,
				state: initial,
				entrySeq: 0,
				eventSequence: session.event_sequence,
				row: {
					state: session.state,
					alarmAt: session.alarm_at,
					activeRunId: session.active_run_id,
					noticeOutstanding: false,
				},
			},
			{
				events: [genesis],
				// The alarm is the scheduler's; conversion keeps it.
				alarmAt: session.alarm_at ?? undefined,
			},
			{ correction: "conversion" },
		);
		// Step 3: the host's run.started of a steer main joined, which rules before 3e7e51d2 dropped,
		// for each such steer whose Run genesis left not Ended.
		const unended = new Set(
			eventChanges(genesis).flatMap((change) =>
				change.kind === "run" && change.value && change.value.phase !== "Ended"
					? [change.value.runId]
					: [],
			),
		);
		const joins = (yield* sql<
			StoredEventRow & { steer: string }
		>`SELECT e.*, r.id AS steer
			FROM provider_runs r
			JOIN events e ON e.session_id = r.session_id AND e.type = 'run.started'
				AND json_extract(e.data, '$.requestedRunId') = r.id
				AND json_extract(e.metadata, '$.runId') = r.joined_into
			WHERE r.session_id = ${session.session_id} AND r.status = 'joined'
			ORDER BY e.sequence`).filter((join) => unended.has(join.steer));
		if (joins.length === 0) continue;
		let joined = initial;
		let folding = 0;
		for (const row of joins) {
			const event = yield* decodeStoredEventRow(row, (cause) => cause).pipe(
				Effect.orDie,
			);
			const next = entries.findIndex(
				(entry) => entry.event_sequence > event.sequence,
			);
			const until = next === -1 ? entries.length : next;
			joined = foldLegacyLog(joined, commands.slice(folding, until));
			folding = until;
			const command = yield* commandFor(event, session.provider, joined);
			if (!command) continue;
			let minted = 0;
			// As the arm decides it: ids from the event's sequence.
			const decision = decide(joined, command, {
				now: event.createdAt,
				sequence: event.sequence,
				newId: () => `${event.sequence}.${minted++}`,
				policy: RUN_LEDGER_POLICY,
			});
			if (decision.tag === "Accepted")
				joined = decision.events.reduce(evolve, joined);
		}
		joined = foldLegacyLog(joined, commands.slice(folding));
		const correction = correctionTo(folded, joined);
		if (eventChanges(correction).length === 0) continue;
		yield* commitLedger(
			session.session_id,
			ledger,
			{
				events: [correction],
				alarmAt: ledger.row?.alarmAt ?? undefined,
			},
			{ correction: JOIN_CORRECTION },
		);
		yield* Effect.logInfo(
			`run ledger conversion: corrected ${session.session_id} (${JOIN_CORRECTION})`,
		);
	}
});
