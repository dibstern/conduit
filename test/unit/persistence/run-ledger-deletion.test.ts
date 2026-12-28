// What a deleted session leaves in the Run Ledger (conduit-test-mwj0q), against real SQLite.
// How it could fail:
// 1. deleting a session keeps its row, records or log, so a restart loads its Open ledger again;
// 2. a child or grandchild the delete cascades to keeps its own;
// 3. another session's ledger goes with it;
// 4. an event that arrives after the delete brings the ledger back;
// 5. a store that already holds ledgers of deleted sessions keeps them after the upgrade, or the
//    upgrade takes a live session's.

import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import {
	effectMigrationEntries,
	makeEffectSqlMigrator,
} from "../../../src/lib/persistence/effect/migrations.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";

const LEDGER_TABLES = [
	"run_ledger_sessions",
	"run_ledger_records",
	"run_ledger_entries",
] as const;

/** The sessions each ledger table holds rows for. */
const ledgerSessions = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const held: Record<string, string[]> = {};
	for (const table of LEDGER_TABLES)
		held[table] = (yield* sql<{ session_id: string }>`
			SELECT DISTINCT session_id FROM ${sql(table)} ORDER BY session_id`).map(
			(row) => row.session_id,
		);
	return held;
});

const everyTable = (sessionIds: readonly string[]) =>
	Object.fromEntries(LEDGER_TABLES.map((table) => [table, sessionIds]));

/** One input admitted, sent and running, which leaves the session's ledger Open. */
const run = (sessionId: string, runId: string) => {
	const inputId = `${runId}-input`;
	const metadata = { metadata: { runId } };
	return [
		canonicalEvent("input.admitted", sessionId, {
			sessionId,
			inputId,
			delivery: "queue",
			request: { text: "hi", images: [] },
		}),
		canonicalEvent("input.sent", sessionId, { sessionId, inputId }),
		canonicalEvent("run.requested", sessionId, { runId, inputId }, metadata),
		canonicalEvent(
			"run.started",
			sessionId,
			{ inputId, requestedRunId: runId },
			metadata,
		),
	];
};

const created = (sessionId: string, parentId?: string) =>
	canonicalEvent("session.created", sessionId, {
		sessionId,
		title: sessionId,
		provider: "claude",
		...(parentId ? { parentId } : {}),
	});

describe("a deleted session's Run Ledger", () => {
	it.effect("goes with the session and every session under it", () =>
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			const sql = yield* SqlClient.SqlClient;
			yield* commit([
				created("parent"),
				created("child", "parent"),
				created("grandchild", "child"),
				created("other"),
			]);
			const all = ["child", "grandchild", "other", "parent"];
			for (const id of all) yield* commit(run(id, `run-${id}`));
			expect(yield* ledgerSessions).toEqual(everyTable(all));
			expect(
				yield* sql`SELECT DISTINCT state FROM run_ledger_sessions`,
			).toEqual([{ state: "Open" }]);

			yield* commit([
				canonicalEvent("session.deleted", "parent", { sessionId: "parent" }),
			]);
			expect(yield* ledgerSessions).toEqual(everyTable(["other"]));

			yield* commit([
				canonicalEvent("evidence.process_lost", "child", {
					runnerId: "runner-child",
					retiredAt: 1,
				}),
			]);
			expect(yield* ledgerSessions).toEqual(everyTable(["other"]));
		}).pipe(
			Effect.provide(makePersistenceEffectLayer(":memory:", "test-project")),
		),
	);

	it.effect("goes from a store that already lost the session", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* makeEffectSqlMigrator(
				Object.fromEntries(
					Object.entries(effectMigrationEntries).filter(
						([key]) => Number(key.slice(0, 4)) <= 127,
					),
				),
			);
			yield* sql`INSERT INTO sessions (id, project_id, provider, title, created_at, updated_at)
				VALUES ('live', 'p', 'claude', 'Live', 1, 1)`;
			for (const id of ["live", "deleted"]) {
				yield* sql`INSERT INTO run_ledger_sessions (session_id, provider, state) VALUES (${id}, 'claude', 'Open')`;
				yield* sql`INSERT INTO run_ledger_records (session_id, kind, key, value_json) VALUES (${id}, 'run', 'r', '{}')`;
				yield* sql`INSERT INTO run_ledger_entries (session_id, entry_seq, event_sequence, cause_json, changes_json)
					VALUES (${id}, 1, 1, '{}', '[]')`;
			}
			yield* makeEffectSqlMigrator();
			expect(yield* ledgerSessions).toEqual(everyTable(["live"]));
		}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
	);
});
