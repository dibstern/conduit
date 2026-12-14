// conduit-test-819ve.6: a fork's copies keep the end their source decided, and a copy of a row still
// open at the fork was lost there. Failure ways (bead notes): a copy of a running row stays open, or
// its source's later Run end or outcome reaches it; an ended copy's end, cause or status changes; the
// source is written; a fork of a fork moves a copy's lost end; migration 0106 misses an off-head
// copy, reads post-fork source state or the payload, touches a row that is no copy, moves an end on a
// second run, or throws on malformed row_json.
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { effectMigrationEntries } from "../../../src/lib/persistence/effect/migrations.js";
import { toolEnd } from "../../../src/lib/persistence/session-history-adapter.js";
import { writeHistory } from "../../fixtures/fork-tool-end-upgrade/history.js";

const fixture = fileURLToPath(
	new URL("../../fixtures/fork-tool-end-upgrade/events.db", import.meta.url),
);

/** Opens the store at `path` with the current build, after `prepare` sets it up. */
const withStore = <A, E>(
	prepare: (path: string) => void,
	effect: Effect.Effect<A, E, PersistenceEffectContext>,
) =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const dir = mkdtempSync(join(tmpdir(), "fork-tool-end-"));
			prepare(join(dir, "events.db"));
			return dir;
		}),
		(dir) =>
			effect.pipe(
				Effect.provide(
					makePersistenceEffectLayer(join(dir, "events.db"), "test-project"),
				),
			),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

interface ToolRow {
	readonly id: string;
	readonly status: string | null;
	readonly ended_at: number | null;
	readonly ended_by: string | null;
	readonly updated_at: number | null;
}

/** Every tool row, on head and off, by its end. */
const toolRows = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const onHead = yield* sql<ToolRow>`
		SELECT id, status, ended_at, ended_by, updated_at
		FROM message_parts WHERE type = 'tool' ORDER BY id`;
	const offHead = yield* sql<{ row_key: string; row_json: string }>`
		SELECT row_key, row_json FROM history_off_head
		WHERE source_table = 'message_parts' AND json_valid(row_json) ORDER BY row_key`;
	return {
		onHead,
		offHead: offHead.map(({ row_key, row_json }): ToolRow => {
			const row: Partial<ToolRow> = JSON.parse(row_json);
			return {
				id: row_key,
				status: row.status ?? null,
				ended_at: row.ended_at ?? null,
				ended_by: row.ended_by ?? null,
				updated_at: row.updated_at ?? null,
			};
		}),
	};
});

const byId = (rows: readonly ToolRow[]) =>
	Object.fromEntries(rows.map((row) => [row.id, row]));

describe("Forked", () => {
	it.effect(
		"a fork taken while tools run shows their copies lost at the fork, and the source runs on",
		() =>
			withStore(
				() => {},
				Effect.gen(function* () {
					yield* writeHistory;
					const { onHead, offHead } = yield* toolRows;
					const rows = byId([...onHead, ...offHead]);
					const ends = Object.fromEntries(
						Object.entries(rows).map(([id, row]) => [id, toolEnd(row)]),
					);
					const lost = { endedBy: "lost" };
					expect(ends).toEqual({
						early: { endedBy: "run" },
						early_f1: { endedBy: "run" },
						early_f1_f2: { endedBy: "run" },
						done: { status: "completed" },
						done_f1: { status: "completed" },
						done_f1_f2: { status: "completed" },
						fg: { endedBy: "run" },
						fg_f1: lost,
						fg_f1_f2: lost,
						bg: { status: "completed" },
						bg_f1: lost,
						bg_f1_f2: lost,
					});
					// Lost at the first fork the row passed through, which ended it for good.
					for (const id of ["fg_f1", "fg_f1_f2", "bg_f1", "bg_f1_f2"])
						expect(rows[id]?.ended_at).toBe(1030);
					expect(rows["fg"]?.ended_at).toBe(1050);
					expect(rows["bg"]?.ended_at).toBe(1060);
					expect(rows["done_f1_f2"]?.ended_at).toBe(1013);
				}),
			),
	);
});

describe("Fork copy upgrade (0106)", () => {
	it.effect(
		"a store from before 0106 reads as a fresh projection writes it",
		() =>
			Effect.gen(function* () {
				const migrated = yield* withStore(
					(path) => copyFileSync(fixture, path),
					toolRows,
				);
				const fresh = yield* withStore(
					() => {},
					Effect.andThen(writeHistory, toolRows),
				);
				expect(migrated).toEqual(fresh);
				// The fixture still holds open and leaked copies, so the equality above is not vacuous.
				const before = new DatabaseSync(fixture, { readOnly: true });
				try {
					expect(
						before
							.prepare(
								`SELECT id FROM message_parts
								WHERE type = 'tool' AND id LIKE '%\\_f%' ESCAPE '\\'
									AND (ended_at IS NULL OR (ended_by = 'run' AND ended_at > 1030))
								UNION ALL SELECT row_key FROM history_off_head
								WHERE source_table = 'message_parts'
									AND json_extract(row_json, '$.ended_at') IS NULL
								ORDER BY 1`,
							)
							.all()
							.map((row) => Object.values(row)[0]),
					).toEqual(["bg_f1", "bg_f1_f2", "fg_f1", "fg_f1_f2"]);
				} finally {
					before.close();
				}
			}),
	);

	it.effect(
		"the ledger's order, not a Run end's time, says whether the end came before the fork",
		() =>
			withStore(
				(path) => {
					copyFileSync(fixture, path);
					const db = new DatabaseSync(path);
					try {
						// r1 Ended after the fork with a time before it; r0 Ended before it with a time after.
						db.exec(`UPDATE message_parts SET ended_at = 1025 WHERE id LIKE 'fg%';
							UPDATE message_parts SET ended_at = 1035 WHERE id LIKE 'early%'`);
					} finally {
						db.close();
					}
				},
				Effect.gen(function* () {
					const rows = byId((yield* toolRows).onHead);
					expect(rows["fg_f1"]).toMatchObject({
						ended_at: 1030,
						ended_by: "lost",
					});
					expect(rows["early_f1"]).toMatchObject({
						ended_at: 1035,
						ended_by: "run",
					});
				}),
			),
	);

	it.effect(
		"a correction's sequence is no Run end order, so the end time decides",
		() =>
			withStore(
				(path) => {
					copyFileSync(fixture, path);
					const db = new DatabaseSync(path);
					try {
						// As the legacy conversion stores it: r0's Ended stamped after the fork.
						db.exec(`UPDATE run_ledger_entries
							SET cause_json = '{"correction":"conversion"}', event_sequence = 22
							WHERE changes_json LIKE '%"runId":"r0"%"phase":"Ended"%'`);
					} finally {
						db.close();
					}
				},
				Effect.gen(function* () {
					expect(byId((yield* toolRows).onHead)["early_f1"]).toMatchObject({
						ended_at: 1007,
						ended_by: "run",
					});
				}),
			),
	);

	it.effect(
		"running it again moves nothing, and malformed row_json is kept",
		() =>
			withStore(
				(path) => {
					copyFileSync(fixture, path);
					const db = new DatabaseSync(path);
					try {
						db.exec(`INSERT INTO history_off_head
							(session_id, node_id, source_table, row_key, row_json)
							VALUES ('f1', NULL, 'message_parts', 'oops_f1', '{oops')`);
					} finally {
						db.close();
					}
				},
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const once = yield* toolRows;
					yield* effectMigrationEntries["0106_fork_copy_tool_end"];
					expect(yield* toolRows).toEqual(once);
					expect(
						yield* sql`SELECT row_json FROM history_off_head WHERE row_key = 'oops_f1'`,
					).toEqual([{ row_json: "{oops" }]);
				}),
			),
	);
});
