// conduit-test-819ve.30 (ADR-0017 3): whether a tool runs in the background is one set-only row
// column. Failure ways:
// 1. a stored event's `metadata.backgrounded` (a tool.running, a pre-v3 tool.completed receipt, a
//    snapshot's state, a v3 event) leaves the column 0;
// 2. the `background` field on tool.started, tool.running or a snapshot's state leaves it 0;
// 3. a later event without the marker clears it;
// 4. migration 0121 gives existing rows a different column than replaying their events, or leaves
//    an archived part without one, so restoring it inserts NULL and drops the part;
// 5. a foreground tool, a non-tool part or malformed metadata is marked, or makes 0121 throw.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { effectMigrationEntries } from "../../../src/lib/persistence/effect/migrations.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import {
	type CanonicalEvent,
	canonicalEvent,
	type EventMetadata,
} from "../../../src/lib/persistence/events.js";

const backfill = effectMigrationEntries["0121_tool_row_background"];

const withStore = <A, E>(
	effect: Effect.Effect<A, E, PersistenceEffectContext>,
) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "tool-row-background-"))),
		(dir) =>
			effect.pipe(
				Effect.provide(
					makePersistenceEffectLayer(join(dir, "events.db"), "test-project"),
				),
			),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

const LEGACY: EventMetadata = {};
const SETTLED: EventMetadata = { schemaVersion: 3 };
const opts = (createdAt: number, metadata: EventMetadata) => ({
	createdAt,
	metadata,
	provider: "claude",
});

const messageId = "m1";
const started = (
	partId: string,
	t: number,
	extra: { background?: true } = {},
) =>
	canonicalEvent(
		"tool.started",
		"s1",
		{
			messageId: partId === "snap" ? "msg-snap" : messageId,
			partId,
			toolName: "Bash",
			callId: partId,
			input: { tool: "Bash", command: "sleep 9" },
			...extra,
		},
		opts(t, SETTLED),
	);
const running = (
	partId: string,
	t: number,
	data: { metadata?: Record<string, unknown>; background?: true },
	version = SETTLED,
) =>
	canonicalEvent(
		"tool.running",
		"s1",
		{ messageId, partId, metadata: {}, ...data },
		opts(t, version),
	);
const completed = (
	partId: string,
	t: number,
	metadata: Record<string, unknown>,
	version: EventMetadata,
) =>
	canonicalEvent(
		"tool.completed",
		"s1",
		{ messageId, partId, result: "launched", metadata },
		opts(t, version),
	);
/** A snapshot replaces its message's parts, so it owns its own message. */
const snapshot = (t: number, state: Record<string, unknown>, partId = "snap") =>
	canonicalEvent(
		"message.snapshot",
		"s1",
		{
			messageId: `msg-${partId}`,
			digest: `d${t}`,
			message: {
				id: `msg-${partId}`,
				sessionID: "s1",
				role: "assistant",
				time: { created: 1 },
				parts: [
					{ id: partId, type: "tool", tool: "Bash", callID: partId, state },
					{ id: "text", type: "text", text: "hi" },
				],
			},
		},
		opts(t, SETTLED),
	);

const project = (events: readonly CanonicalEvent[]) =>
	Effect.gen(function* () {
		const store = yield* EventStoreEffectTag;
		const runner = yield* ProjectionRunnerEffectTag;
		yield* runner.recover();
		const created = canonicalEvent(
			"session.created",
			"s1",
			{ sessionId: "s1", title: "s1", provider: "claude" },
			opts(1000, LEGACY),
		);
		for (const event of [created, ...events])
			yield* runner.projectEvent(yield* store.append(event));
	});

const column = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{
		id: string;
		background: number;
	}>`SELECT id, background FROM message_parts ORDER BY id`;
	return Object.fromEntries(rows.map((row) => [row.id, row.background]));
});

describe("tool row background column", () => {
	it.effect(
		"replay marks every legacy metadata.backgrounded, and 0121 gives the same column",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* project([
						started("legacyRunning", 2000),
						running(
							"legacyRunning",
							2100,
							{ metadata: { backgrounded: true, providerTaskId: "t1" } },
							LEGACY,
						),
						started("legacyReceipt", 2000),
						completed("legacyReceipt", 2100, { backgrounded: true }, LEGACY),
						started("settledKey", 2000),
						running("settledKey", 2100, {
							metadata: { backgrounded: true },
						}),
						started("foregroundFalse", 2000),
						completed("foregroundFalse", 2100, { backgrounded: false }, LEGACY),
						started("foreground", 2000),
						running("foreground", 2100, { metadata: { output: "x" } }),
						snapshot(2200, {
							status: "running",
							input: { command: "sleep 9" },
							metadata: { backgrounded: true },
						}),
					]);
					const replayed = yield* column;
					expect(replayed).toEqual({
						legacyRunning: 1,
						legacyReceipt: 1,
						settledKey: 1,
						foregroundFalse: 0,
						foreground: 0,
						snap: 1,
						text: 0,
					});
					const sql = yield* SqlClient.SqlClient;
					yield* sql`UPDATE message_parts SET background = 0`;
					yield* sql`INSERT INTO message_parts
						(id, message_id, type, metadata, sort_order, created_at, updated_at)
						VALUES ('malformed', ${messageId}, 'tool', '{not json', 99, 1, 1),
							('textKey', ${messageId}, 'text', '{"backgrounded":true}', 98, 1, 1)`;
					// Restoring an archived part reads every column from its JSON, so 0121 writes it.
					yield* sql`INSERT INTO history_off_head (session_id, source_table, row_key, row_json)
						VALUES ('s1', 'message_parts', 'offBg',
								json_object('type', 'tool', 'metadata', '{"backgrounded":true}')),
							('s1', 'message_parts', 'offFg', json_object('type', 'tool', 'metadata', '{oops')),
							('s1', 'message_parts', 'offText',
								json_object('type', 'text', 'metadata', '{"backgrounded":true}'))`;
					yield* backfill;
					yield* backfill;
					expect(yield* column).toEqual({
						...replayed,
						malformed: 0,
						textKey: 0,
					});
					expect(
						yield* sql`SELECT row_key, json_extract(row_json, '$.background') AS background
							FROM history_off_head ORDER BY row_key`,
					).toEqual([
						{ row_key: "offBg", background: 1 },
						{ row_key: "offFg", background: 0 },
						{ row_key: "offText", background: 0 },
					]);
				}),
			),
	);

	it.effect(
		"the background field marks a row, and nothing after it clears the mark",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* project([
						started("atStart", 2000, { background: true }),
						running("atStart", 2100, { metadata: { output: "x" } }),
						started("onRunning", 2000),
						running("onRunning", 2100, { background: true }),
						running("onRunning", 2200, {
							metadata: { backgrounded: false },
						}),
						// A row a snapshot wrote first takes the mark of a later tool.started.
						snapshot(2300, { status: "running", metadata: {} }),
						started("snap", 2400, { background: true }),
						snapshot(2500, { status: "running", metadata: {} }),
						snapshot(
							2600,
							{ status: "running", background: true },
							"snapField",
						),
					]);
					expect(yield* column).toEqual({
						atStart: 1,
						onRunning: 1,
						snap: 1,
						snapField: 1,
						text: 0,
					});
				}),
			),
	);
});
