// The decided-records store (AMENDMENT-2026-12-09-DECIDED-RECORDS), against real SQLite through the
// projecting write. How it could fail:
// 1. the records load a state the log's changes do not fold to, or with a Map in another order (LI4);
// 2. a reload orders a Map unlike the live state, so a rule that walks it decides differently;
// 3. an event that changed nothing is decided again on a later pass (LI11);
// 4. some other write path edits the records behind the log (LI12).
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import {
	commitLedger,
	createLedgerSession,
	type Ledger,
	loadLedger,
} from "../../../src/lib/persistence/effect/run-ledger-store.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import {
	evolve,
	initialSessionLedgerState,
	recordsEvent,
} from "../../../src/lib/provider/run-ledger/run-ledger-decider.js";
import {
	type Change,
	decodeChange,
	type StoredChange,
} from "../../../src/lib/provider/run-ledger/run-ledger-records.js";
import { makeSessionCreatedEvent } from "../../helpers/persistence-factories.js";

const withStore = <A, E>(
	effect: Effect.Effect<A, E, PersistenceEffectContext>,
) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-records-"))),
		(dir) =>
			effect.pipe(
				Effect.provide(
					makePersistenceEffectLayer(join(dir, "events.db"), "test-project"),
				),
			),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

/** A state with each Map and Set as its entries in order, so order differences fail toEqual. */
const ordered = (state: unknown): unknown =>
	JSON.parse(
		JSON.stringify(state, (_key, value: unknown) =>
			value instanceof Map
				? { map: [...value] }
				: value instanceof Set
					? { set: [...value] }
					: value,
		),
	);

const at = (createdAt: number, metadata = {}) => ({
	createdAt,
	metadata,
	provider: "opencode",
});

/** An OpenCode turn that errors, then a late idle the ledger already covers. */
const erroredTurn = [
	makeSessionCreatedEvent("s1", { provider: "opencode", createdAt: 1000 }),
	canonicalEvent(
		"input.admitted",
		"s1",
		{
			sessionId: "s1",
			inputId: "u1",
			delivery: "queue",
			request: { text: "hi", images: [] },
		},
		at(1001),
	),
	canonicalEvent(
		"input.sent",
		"s1",
		{ sessionId: "s1", inputId: "u1" },
		at(1002),
	),
	canonicalEvent(
		"run.requested",
		"s1",
		{ runId: "r1", inputId: "u1" },
		at(1003, { runId: "r1" }),
	),
	canonicalEvent(
		"run.started",
		"s1",
		{ inputId: "u1", requestedRunId: "r1" },
		at(1004, { runId: "r1" }),
	),
	canonicalEvent(
		"turn.error",
		"s1",
		{ messageId: "m1", error: "boom", code: "provider_error" },
		at(1005, { runId: "r1" }),
	),
	canonicalEvent(
		"session.status",
		"s1",
		{ sessionId: "s1", status: "idle" },
		at(1006, { runId: "r1" }),
	),
];

const server = (port: number, command: string) => ({
	key: { pid: port, startedAt: 1, port },
	command,
	cwd: "/w",
	source: "detected" as const,
	role: "serving" as const,
});

describe("run ledger decided records", () => {
	it.effect(
		"LI4: the records load exactly the state the log's changes fold to",
		() =>
			withStore(
				Effect.gen(function* () {
					const store = yield* EventStoreEffectTag;
					const runner = yield* ProjectionRunnerEffectTag;
					const sql = yield* SqlClient.SqlClient;
					yield* runner.recover();
					for (const event of erroredTurn)
						yield* runner.projectEvent(yield* store.append(event));
					const log = yield* sql<{ changes_json: string }>`
						SELECT changes_json FROM run_ledger_entries WHERE session_id = 's1'
						ORDER BY entry_seq`;
					expect(log.length).toBeGreaterThan(0);
					const folded = log
						.map(({ changes_json }) =>
							recordsEvent(
								(JSON.parse(changes_json) as StoredChange[]).map(decodeChange),
							),
						)
						.reduce(evolve, initialSessionLedgerState("s1", "opencode"));
					const ledger = yield* loadLedger("s1");
					expect(ordered(ledger?.state)).toEqual(ordered(folded));
				}),
			),
	);

	it.effect(
		"LI11: a decided event is never decided again, and one that changes nothing is still marked",
		() =>
			withStore(
				Effect.gen(function* () {
					const store = yield* EventStoreEffectTag;
					const runner = yield* ProjectionRunnerEffectTag;
					const sql = yield* SqlClient.SqlClient;
					yield* runner.recover();
					const stored = [];
					for (const event of erroredTurn) {
						const appended = yield* store.append(event);
						stored.push(appended);
						yield* runner.projectEvent(appended);
					}
					const snapshot = () =>
						Effect.all({
							index: sql`SELECT event_sequence, entry_seq FROM run_ledger_sessions
								WHERE session_id = 's1'`,
							log: sql`SELECT entry_seq, event_sequence FROM run_ledger_entries
								WHERE session_id = 's1' ORDER BY entry_seq`,
						});
					const decided = yield* snapshot();
					expect(decided.index).toEqual([
						{
							event_sequence: stored.at(-1)?.sequence,
							entry_seq: decided.log.length,
						},
					]);
					for (const event of stored) yield* runner.projectEvent(event);
					expect(yield* snapshot()).toEqual(decided);
					const ledger = (yield* loadLedger("s1")) as Ledger;
					const later = ledger.eventSequence + 1;
					yield* commitLedger("s1", ledger, { events: [] }, { event: later });
					expect(yield* snapshot()).toEqual({
						index: [{ event_sequence: later, entry_seq: decided.log.length }],
						log: decided.log,
					});
				}),
			),
	);

	it.effect(
		"a reload orders each Map as the live state does: an update keeps its place, a re-add goes last",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* createLedgerSession("s1", "claude");
					let ledger = (yield* loadLedger("s1")) as Ledger;
					const commit = (changes: Change[]) =>
						commitLedger(
							"s1",
							ledger,
							{ events: [recordsEvent(changes)] },
							{ correction: "test" },
						).pipe(Effect.map((result) => result.ledger));
					ledger = yield* commit([
						{ kind: "server", key: "1", value: server(1, "a") },
						{ kind: "server", key: "2", value: server(2, "b") },
						{ kind: "server", key: "3", value: server(3, "c") },
					]);
					ledger = yield* commit([{ kind: "server", key: "1", value: null }]);
					ledger = yield* commit([
						{ kind: "server", key: "1", value: server(1, "a2") },
						{ kind: "server", key: "2", value: server(2, "b2") },
					]);
					const reloaded = yield* loadLedger("s1");
					expect(ordered(reloaded?.state)).toEqual(ordered(ledger.state));
					expect(
						(
							ordered(reloaded?.state) as { servers: { map: [number][] } }
						).servers.map.map(([port]) => port),
					).toEqual([2, 3, 1]);
				}),
			),
	);

	it("LI12: only commitLedger writes ledger records", () => {
		const writes =
			/\b(INSERT\s+(OR\s+\w+\s+)?INTO|DELETE\s+FROM|UPDATE|REPLACE\s+INTO)\s+run_ledger_records\b/i;
		const writers = readdirSync("src", { recursive: true, encoding: "utf8" })
			.filter((file) => file.endsWith(".ts"))
			.filter((file) => writes.test(readFileSync(join("src", file), "utf8")))
			.sort();
		// A stored-shape change rewrites records in a migration (DECIDED "Changing the stored
		// shape"; 0104 removed the `seen` kind).
		expect(writers).toEqual([
			"lib/persistence/effect/migrations.ts",
			"lib/persistence/effect/run-ledger-store.ts",
		]);
	});
});
