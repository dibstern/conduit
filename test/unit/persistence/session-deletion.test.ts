import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { isSessionDeleted } from "../../../src/lib/persistence/effect/session-deletion.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";

describe("isSessionDeleted", () => {
	it.effect("a deletion marker wins over a stale or seeded live row", () =>
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			yield* commit([
				canonicalEvent("session.deleted", "dead-id", { sessionId: "dead-id" }),
			]);
			const sql = yield* SqlClient.SqlClient;
			yield* sql`INSERT INTO sessions
				(id, project_id, provider, title, status, created_at, updated_at)
				VALUES ('dead-id', 'test-project', 'claude', 'Stale', 'idle', 1, 1)`;
			expect(yield* isSessionDeleted("dead-id")).toBe(true);
		}).pipe(
			Effect.provide(makePersistenceEffectLayer(":memory:", "test-project")),
		),
	);

	it.effect(
		"honours durable deletions, including cascaded children and absent ids",
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				yield* commit([
					canonicalEvent("session.created", "parent", {
						sessionId: "parent",
						title: "Parent",
						provider: "opencode",
					}),
					canonicalEvent("session.created", "child", {
						sessionId: "child",
						parentId: "parent",
						title: "Child",
						provider: "opencode",
					}),
				]);
				yield* commit([
					canonicalEvent("session.deleted", "parent", { sessionId: "parent" }),
					canonicalEvent("session.deleted", "never-seeded", {
						sessionId: "never-seeded",
					}),
				]);
				for (const id of ["parent", "child", "never-seeded"])
					expect(yield* isSessionDeleted(id)).toBe(true);
			}).pipe(
				Effect.provide(makePersistenceEffectLayer(":memory:", "test-project")),
			),
	);

	it.effect("keeps a live child whose former sidebar row is a tombstone", () =>
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			yield* commit([
				canonicalEvent("session.created", "parent", {
					sessionId: "parent",
					title: "Parent",
					provider: "opencode",
				}),
				canonicalEvent("session.created", "child", {
					sessionId: "child",
					title: "Child",
					provider: "opencode",
				}),
				canonicalEvent("session.created", "child", {
					sessionId: "child",
					title: "Child",
					provider: "opencode",
					parentId: "parent",
				}),
			]);
			expect(yield* isSessionDeleted("child")).toBe(false);
			const sql = yield* SqlClient.SqlClient;
			expect(
				yield* sql`SELECT parent_id FROM sessions WHERE id = 'child'`,
			).toEqual([{ parent_id: "parent" }]);
		}).pipe(
			Effect.provide(makePersistenceEffectLayer(":memory:", "test-project")),
		),
	);
});
