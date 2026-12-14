// conduit-test-819ve.3: migration 0105 leaves a store from before it exactly as a fresh projection
// of the same history writes it. Failure ways (bead notes): an open row keeps a phase status; a
// launch receipt keeps `completed`; a Run's end keeps `completed`; a background outcome stays in
// metadata, or reaches status mapped wrongly (failed is error, stopped is stopped); a row given an
// outcome keeps no end, or an end a replay would not write; the migration reads the payload
// (a snapshot tool's state.time) or replaces a stored end; an off-head row is missed; malformed metadata makes the migration throw.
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
import { writeHistory } from "../../fixtures/tool-status-upgrade/history.js";

const fixture = fileURLToPath(
	new URL("../../fixtures/tool-status-upgrade/events.db", import.meta.url),
);

/** Opens the store at `path` with the current build, after `prepare` sets it up. */
const withStore = <A, E>(
	prepare: (path: string) => void,
	effect: Effect.Effect<A, E, PersistenceEffectContext>,
) =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const dir = mkdtempSync(join(tmpdir(), "tool-status-upgrade-"));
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

const COLUMNS = [
	"status",
	"ended_at",
	"ended_by",
	"metadata",
	"result",
	"started_at",
	"updated_at",
] as const;

/** Every tool row, on head and off, by the columns a tool's end lives in. */
const toolRows = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const onHead = yield* sql<Record<string, unknown>>`
		SELECT id, status, ended_at, ended_by, metadata, result, started_at, updated_at
		FROM message_parts WHERE type = 'tool' ORDER BY id`;
	const offHead = yield* sql<{ row_key: string; row_json: string }>`
		SELECT row_key, row_json FROM history_off_head
		WHERE source_table = 'message_parts' ORDER BY row_key`;
	return {
		onHead,
		offHead: offHead.map(({ row_key, row_json }): Record<string, unknown> => {
			const row: Record<string, unknown> = JSON.parse(row_json);
			return {
				id: row_key,
				...Object.fromEntries(COLUMNS.map((c) => [c, row[c] ?? null])),
			};
		}),
	};
});

describe("Tool status upgrade (0105)", () => {
	it.effect(
		"a store from before 0105 reads as a fresh projection writes it",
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
				// A status is an outcome, so it never stands without an end, migrated or replayed.
				for (const rows of [migrated, fresh])
					expect(
						[...rows.onHead, ...rows.offHead].filter(
							(row) => row["status"] !== null && row["ended_at"] === null,
						),
					).toEqual([]);
				// The fixture still holds what 0105 moves, so the equality above is not vacuous.
				const before = new DatabaseSync(fixture, { readOnly: true });
				try {
					expect(
						before
							.prepare(
								`SELECT id FROM message_parts WHERE type = 'tool'
								AND (status IN ('started', 'running') OR metadata LIKE '%"outcome"%'
									OR (status IS NOT NULL AND ended_at IS NULL)
									OR (ended_by = 'run' AND result IS NULL))
								ORDER BY id`,
							)
							.all()
							.map(({ id }) => id),
					).toEqual([
						"by-run",
						"codex-open",
						"launch-failed",
						"receipt",
						"receipt-done",
						"receipt-failed",
						"receipt-stopped",
						"snap-done",
						"snap-failed",
						"snap-running",
					]);
				} finally {
					before.close();
				}
			}),
	);

	it.effect(
		"reads columns only: a stored end stays, and the payload never sets one",
		() =>
			Effect.gen(function* () {
				// snap-done's payload says it ended at 1305; its row says 1300, where a replay ends it.
				const migrated = yield* withStore((path) => {
					copyFileSync(fixture, path);
					const db = new DatabaseSync(path);
					try {
						db.exec(`UPDATE message_parts SET ended_at = updated_at WHERE id = 'snap-done';
							INSERT INTO history_off_head (session_id, node_id, source_table, row_key, row_json)
							SELECT m.session_id, NULL, 'message_parts', 'off-head-snap', json_object(
								'id', 'off-head-snap', 'type', 'tool', 'status', p.status,
								'ended_at', NULL, 'updated_at', p.updated_at,
								'metadata', p.metadata, 'rest_payload', p.rest_payload)
							FROM message_parts p JOIN messages m ON m.id = p.message_id
							WHERE p.id = 'snap-done'`);
					} finally {
						db.close();
					}
				}, toolRows);
				const fresh = yield* withStore(
					() => {},
					Effect.andThen(writeHistory, toolRows),
				);
				expect(migrated.onHead).toEqual(fresh.onHead);
				expect(
					migrated.offHead.find((row) => row["id"] === "off-head-snap"),
				).toMatchObject({ status: "completed", ended_at: 1300 });
			}),
	);

	it.effect("malformed metadata does not stop the migration and is kept", () =>
		withStore(
			(path) => {
				copyFileSync(fixture, path);
				const db = new DatabaseSync(path);
				try {
					db.exec(`UPDATE message_parts SET metadata = '{oops' WHERE id = 'receipt-done';
						UPDATE history_off_head
						SET row_json = json_set(row_json, '$.metadata', '{oops')
						WHERE row_key = 'off-head-outcome'`);
				} finally {
					db.close();
				}
			},
			Effect.gen(function* () {
				const { onHead, offHead } = yield* toolRows;
				expect(
					onHead.find((row) => row["id"] === "receipt-done"),
				).toMatchObject({
					status: "completed",
					ended_at: 1058,
					metadata: "{oops",
				});
				expect(
					offHead.find((row) => row["id"] === "off-head-outcome"),
				).toMatchObject({
					status: "completed",
					ended_at: 1428,
					metadata: "{oops",
				});
			}),
		),
	);
});
