/** Verify a copied store without opening or modifying the live Conduit store. */
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import * as SqliteNode from "@effect/sql-sqlite-node/SqliteClient";
import { Cause, Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import {
	ledgerRow,
	loadLedger,
} from "../src/lib/persistence/effect/run-ledger-store.js";
import { verifyReplayParity } from "../src/lib/persistence/replay-parity.js";
import {
	correctionTo,
	eventChanges,
	evolve,
	initialSessionLedgerState,
	ledgerAlarmAt,
	recordsEvent,
	viewLedger,
} from "../src/lib/provider/run-ledger/run-ledger-decider.js";
import type { ProviderKind } from "../src/lib/provider/run-ledger/run-ledger-model.js";
import {
	decodeChange,
	type StoredChange,
} from "../src/lib/provider/run-ledger/run-ledger-records.js";

const { values } = parseArgs({
	options: {
		source: { type: "string" },
		output: { type: "string" },
		"ledger-only": { type: "boolean" },
		help: { type: "boolean", short: "h" },
	},
});

/** A state with each Map and Set as its entries in order, so an order difference is a difference. */
const ordered = (state: unknown) =>
	JSON.parse(
		JSON.stringify(state, (_key, value: unknown) =>
			value instanceof Map
				? { map: [...value] }
				: value instanceof Set
					? { set: [...value] }
					: value,
		),
	) as Record<string, unknown>;

/**
 * LI4 (AMENDMENT-2026-12-09-DECIDED-RECORDS): each session's log folds through evolve to the state
 * its records load, and that state's index row is the stored one. Read-only over the source.
 */
const verifyLedgerParity = (filename: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const sessions = yield* sql<{
			session_id: string;
			provider: ProviderKind;
			state: string;
			alarm_at: number | null;
			active_run_id: string | null;
		}>`SELECT session_id, provider, state, alarm_at, active_run_id
			FROM run_ledger_sessions ORDER BY session_id`;
		const diffs: { sessionId: string; fields: string[] }[] = [];
		for (const session of sessions) {
			const fields = yield* Effect.gen(function* () {
				const log = yield* sql<{ changes_json: string }>`
					SELECT changes_json FROM run_ledger_entries
					WHERE session_id = ${session.session_id} ORDER BY entry_seq`;
				const folded = log
					.map(({ changes_json }) =>
						recordsEvent(
							(JSON.parse(changes_json) as StoredChange[]).map(decodeChange),
						),
					)
					.reduce(
						evolve,
						initialSessionLedgerState(session.session_id, session.provider),
					);
				const ledger = yield* loadLedger(session.session_id);
				if (!ledger) return ["load"];
				const records = eventChanges(correctionTo(folded, ledger.state)).map(
					({ kind, key }) => `record ${kind} ${key}`,
				);
				// Equal records can still load a Map or Set in another order than the log built it.
				const [expected, loaded] = [ordered(folded), ordered(ledger.state)];
				const order = records.length
					? []
					: Object.keys({ ...expected, ...loaded })
							.filter((key) => !isDeepStrictEqual(expected[key], loaded[key]))
							.map((key) => `order ${key}`);
				const row = ledgerRow(
					viewLedger(ledger.state),
					ledgerAlarmAt(ledger.state),
				);
				return [
					...records,
					...order,
					...(
						[
							["state", row.state, session.state],
							["alarm_at", row.alarmAt, session.alarm_at],
							["active_run_id", row.activeRunId, session.active_run_id],
						] as const
					)
						.filter(([, expected, actual]) => expected !== actual)
						.map(
							([column, expected, actual]) =>
								`row.${column}: expected ${expected}, stored ${actual}`,
						),
				];
			}).pipe(
				// A record its Schema rejects is a mismatch, not an operational error.
				Effect.catchCause((cause) =>
					Effect.succeed([`decode: ${Cause.squash(cause)}`.slice(0, 2000)]),
				),
			);
			if (fields.length) diffs.push({ sessionId: session.session_id, fields });
		}
		return { sessions: sessions.length, diffs };
	}).pipe(
		Effect.provide(
			SqliteNode.layer({ filename, readonly: true }).pipe(
				Layer.provide(Reactivity.layer),
			),
		),
		Effect.scoped,
	);

if (values.help) {
	console.log(`Usage: node --import tsx scripts/verify-replay-parity.ts --source <store-copy.db> --output <report.json> [--ledger-only]

Replay the kept event log and compare all live-session projection rows.
Ignores version and session_sidebar.row.version. Sources under ~/.config/conduit are refused.
The ledger pass checks each Run Ledger session's log folds to its records and index row (LI4).
--ledger-only skips the projection replay.
Exits non-zero for projection differences, dangling tool-result pointers or ledger differences.`);
} else {
	assert(
		values.source && values.output,
		"--source and --output are required; use --help for usage",
	);
	const sourceFilename = realpathSync(values.source);
	assert(
		!sourceFilename.startsWith(join(homedir(), ".config", "conduit")),
		"Use a copy outside ~/.config/conduit",
	);
	const outputFilename = resolve(values.output);
	assert(
		outputFilename !== sourceFilename,
		"--output must not overwrite the source store",
	);
	if (existsSync(outputFilename)) {
		const sourceStat = statSync(sourceFilename);
		const outputStat = statSync(outputFilename);
		assert(
			sourceStat.dev !== outputStat.dev || sourceStat.ino !== outputStat.ino,
			"--output must not overwrite the source store",
		);
	}
	const ledger = await Effect.runPromise(verifyLedgerParity(sourceFilename));
	const report = values["ledger-only"]
		? { diffs: [], danglingPartPointers: [] }
		: await Effect.runPromise(verifyReplayParity(sourceFilename));
	mkdirSync(dirname(outputFilename), { recursive: true });
	writeFileSync(
		outputFilename,
		`${JSON.stringify({ ...report, ledger }, null, "\t")}\n`,
	);
	console.error(`Wrote ${outputFilename}`);
	if (
		report.diffs.length ||
		report.danglingPartPointers.length ||
		ledger.diffs.length
	)
		process.exitCode = 1;
}
