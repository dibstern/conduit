import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { EventId } from "../../../src/lib/contracts/stored-event.js";
import { makeUnboundEventStoreEffect } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makeEffectSqlMigrator } from "../../../src/lib/persistence/effect/migrations.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";

const testLayer = SqliteClient.layer({ filename: ":memory:" });

const setup = Effect.gen(function* () {
	yield* makeEffectSqlMigrator();
	const sql = yield* SqlClient.SqlClient;
	yield* sql`
		INSERT INTO sessions (id, project_id, provider, title, status, created_at, updated_at)
		VALUES ('owned', 'p1', 'claude', 'Owned', 'idle', 1, 1),
			('unstamped', NULL, 'claude', 'Unstamped', 'idle', 1, 1)`;
	return yield* makeUnboundEventStoreEffect;
});

const renamed = (sessionId: string, title = "Renamed") =>
	canonicalEvent("session.renamed", sessionId, { sessionId, title });

const ownershipFailure = <A, E>(effect: Effect.Effect<A, E>) =>
	Effect.flip(effect).pipe(
		Effect.map((error) => {
			const { operation, sessionId, projectId, ownerProjectId, cause } =
				error as Record<string, unknown>;
			return { operation, sessionId, projectId, ownerProjectId, cause };
		}),
	);

describe("event store ownership", () => {
	it.effect("appends to the owner's project, explicit or not", () =>
		Effect.gen(function* () {
			const store = yield* setup;
			expect((yield* store.append(renamed("owned"))).projectId).toBe("p1");
			expect((yield* store.append(renamed("owned"), "p1")).projectId).toBe(
				"p1",
			);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("lets an explicit project claim an unstamped or new session", () =>
		Effect.gen(function* () {
			const store = yield* setup;
			expect((yield* store.append(renamed("unstamped"), "p2")).projectId).toBe(
				"p2",
			);
			const [created] = yield* store.appendBatch(
				[renamed("brand-new"), renamed("brand-new", "Again")],
				"p3",
			);
			expect(created?.projectId).toBe("p3");
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"refuses a blank project, another owner, and an unowned session",
		() =>
			Effect.gen(function* () {
				const store = yield* setup;
				expect(
					yield* ownershipFailure(store.append(renamed("owned"), " ")),
				).toEqual({
					operation: "appendOwnership",
					sessionId: "owned",
					projectId: " ",
					ownerProjectId: undefined,
					cause: "An explicit project id must be non-empty",
				});
				expect(
					yield* ownershipFailure(store.appendBatch([renamed("owned")], "p2")),
				).toEqual({
					operation: "appendOwnership",
					sessionId: "owned",
					projectId: "p2",
					ownerProjectId: "p1",
					cause:
						"Project p2 cannot append to session owned owned by project p1",
				});
				expect(
					yield* ownershipFailure(store.append(renamed("unstamped"))),
				).toEqual({
					operation: "appendOwnership",
					sessionId: "unstamped",
					projectId: undefined,
					ownerProjectId: undefined,
					cause:
						"Session unstamped has no project; creation requires an explicit project id",
				});
				expect(yield* store.readAllBySession("owned")).toEqual([]);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("event store appendBatch", () => {
	it.effect("returns nothing for no events", () =>
		Effect.gen(function* () {
			const store = yield* setup;
			expect(yield* store.appendBatch([])).toEqual([]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"numbers each session's stream across chunks and one-at-a-time appends",
		() =>
			Effect.gen(function* () {
				const store = yield* setup;
				const ask = canonicalEvent(
					"permission.asked",
					"owned",
					{ id: "ask-1", sessionId: "owned", toolName: "Bash", input: {} },
					{ provider: "opencode" },
				);
				const events = [
					...Array.from({ length: 501 }, (_, index) =>
						renamed(index % 2 === 0 ? "owned" : "other", `T${index}`),
					),
					ask,
					renamed("owned", "after ask"),
					ask,
					{ ...ask, eventId: "evt-ask-again" },
				];
				const stored = yield* store.appendBatch(events, "p1");
				expect(stored.map((event) => event.eventId)).toEqual(
					events.slice(0, 503).map((event) => event.eventId),
				);
				expect(
					stored
						.filter((event) => event.sessionId === "owned")
						.map((event) => event.streamVersion),
				).toEqual(Array.from({ length: 253 }, (_, index) => index));
				expect(
					stored
						.filter((event) => event.sessionId === "other")
						.map((event) => event.streamVersion),
				).toEqual(Array.from({ length: 250 }, (_, index) => index));
				expect(stored.map((event) => event.sequence)).toEqual(
					[...stored.map((event) => event.sequence)].sort((a, b) => a - b),
				);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("skips a stored snapshot, child seed or finished compaction", () =>
		Effect.gen(function* () {
			const store = yield* setup;
			const events = [
				canonicalEvent("message.snapshot", "owned", {
					messageId: "m1",
					digest: "d1",
					message: { id: "m1", sessionID: "owned", role: "user", parts: [] },
				}),
				canonicalEvent(
					"session.created",
					"owned",
					{
						sessionId: "owned",
						title: "Child",
						provider: "claude",
						parentId: "parent",
					},
					{ provider: "claude" },
				),
				canonicalEvent(
					"session.compaction",
					"owned",
					{ sessionId: "owned", state: "completed", detail: "done" },
					{ provider: "opencode" },
				),
			];
			expect((yield* store.appendBatch(events)).length).toBe(3);
			expect(yield* store.appendBatch(events)).toEqual([]);
			const plain = [
				canonicalEvent(
					"session.compaction",
					"owned",
					{ sessionId: "owned", state: "started", detail: "again" },
					{ provider: "opencode" },
				),
				canonicalEvent(
					"session.created",
					"owned",
					{ sessionId: "owned", title: "Root", provider: "claude" },
					{ provider: "claude" },
				),
			];
			expect((yield* store.appendBatch(plain)).length).toBe(2);
			expect(yield* Effect.flip(store.appendBatch(plain))).toMatchObject({
				operation: "append",
			});
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("returns an OpenCode seed's stored row on every append", () =>
		Effect.gen(function* () {
			const store = yield* setup;
			const seed = canonicalEvent(
				"session.created",
				"owned",
				{ sessionId: "owned", title: "Seed", provider: "opencode" },
				{
					provider: "opencode",
					eventId: EventId.make("evt_opencode_session_created_owned"),
				},
			);
			const [first] = yield* store.appendBatch([seed]);
			const [second] = yield* store.appendBatch([
				{ ...seed, data: { ...seed.data, title: "Ignored" } },
			]);
			expect(second).toEqual(first);
			expect(yield* store.append(seed)).toEqual(first);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("reports a repeated event id as a failed append", () =>
		Effect.gen(function* () {
			const store = yield* setup;
			const event = renamed("owned");
			yield* store.append(event);
			expect(yield* Effect.flip(store.append(event))).toMatchObject({
				_tag: "EventStoreError",
				operation: "append",
			});
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("rejects an invalid event before anything is stored", () =>
		Effect.gen(function* () {
			const store = yield* setup;
			const invalid = canonicalEvent("session.renamed", "owned", {
				sessionId: "owned",
				title: 1 as unknown as string,
			});
			const error = yield* Effect.flip(
				store.appendBatch([renamed("owned"), invalid]),
			);
			expect(error).toMatchObject({ operation: "validateCanonicalEvent" });
			expect(yield* store.readAllBySession("owned")).toEqual([]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});
