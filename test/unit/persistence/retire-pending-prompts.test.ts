import { describe, it } from "@effect/vitest";
import { Effect, Exit, Layer, Schema, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import {
	type OwnerCloseReason,
	OwnerScopes,
} from "../../../src/lib/domain/daemon/Services/owner-scopes.js";
import {
	PendingInteractionServiceLive,
	PendingInteractionServiceTag,
} from "../../../src/lib/domain/project-services/Services/pending-interaction-service.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import {
	retireAsksOnProjectRemoval,
	retirePendingPrompts,
} from "../../../src/lib/persistence/effect/retire-pending-prompts.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { PermissionId } from "../../../src/lib/shared-types.js";

// Failure modes: retiring an ask that is already answered, async, of another
// type or another project's; leaving a retired ask live in memory; retiring on
// a detach or after the project's own scope closed; and failing to retire on
// removal when no in-memory asks exist.

const testLayer = makePersistenceEffectLayer(":memory:", "test-project");

const seedAsks = Effect.gen(function* () {
	const commit = yield* makeCommitAndSignal;
	for (const [sessionId, projectId] of [
		["s1", "test-project"],
		["elsewhere", "other-project"],
	] as const) {
		yield* commit([
			canonicalEvent(
				"session.created",
				sessionId,
				{ sessionId, title: sessionId, provider: "claude" },
				{ provider: "claude", createdAt: 1 },
			),
		]);
		const sql = yield* SqlClient.SqlClient;
		yield* sql`UPDATE sessions SET project_id = ${projectId} WHERE id = ${sessionId}`;
	}
	const sql = yield* SqlClient.SqlClient;
	yield* sql`
		INSERT INTO pending_approvals (id, session_id, type, status, details, created_at)
		VALUES ('perm', 's1', 'permission', 'pending', NULL, 1),
			('ask', 's1', 'question', 'pending', NULL, 2),
			('done', 's1', 'permission', 'resolved', NULL, 3),
			('async', 's1', 'question', 'pending', '{"delivery":"async"}', 4),
			('other', 'elsewhere', 'permission', 'pending', NULL, 5)`;
});

const statuses = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{ id: string; status: string }>`
		SELECT id, status FROM pending_approvals ORDER BY id`;
	return Object.fromEntries(rows.map(({ id, status }) => [id, status]));
});

const recordPermission = Effect.gen(function* () {
	const pending = yield* PendingInteractionServiceTag;
	yield* pending.recordPermissionRequest({
		requestId: Schema.decodeUnknownSync(PermissionId)("perm"),
		sessionId: "s1",
		toolName: "Bash",
		toolInput: {},
	});
	return pending;
});

const UNTOUCHED = {
	perm: "pending",
	ask: "pending",
	done: "resolved",
	async: "pending",
	other: "pending",
};

describe("retirePendingPrompts", () => {
	it.effect("resolves only the still-pending synchronous asks it names", () =>
		Effect.gen(function* () {
			yield* seedAsks;
			const pending = yield* recordPermission;

			const retired = yield* retirePendingPrompts([
				{ id: "perm", sessionId: "s1", type: "permission" },
				{ id: "ask", sessionId: "s1", type: "question" },
				{ id: "done", sessionId: "s1", type: "permission" },
				{ id: "async", sessionId: "s1", type: "question" },
				{ id: "other", sessionId: "elsewhere", type: "permission" },
				{ id: "perm", sessionId: "s1", type: "question" },
			]);

			expect(retired).toBe(2);
			expect(yield* statuses).toEqual({
				...UNTOUCHED,
				perm: "resolved",
				ask: "resolved",
			});
			expect(yield* pending.listPendingPermissions("s1")).toEqual([]);
			const sql = yield* SqlClient.SqlClient;
			expect(
				yield* sql`SELECT type, json_extract(data, '$.decision') AS decision,
					json_extract(data, '$.answers') AS answers,
					json_extract(metadata, '$.source') AS source
					FROM events WHERE type LIKE '%.resolved' ORDER BY sequence`,
			).toEqual([
				{
					type: "permission.resolved",
					decision: "reject",
					answers: null,
					source: "provider-process-expired",
				},
				{
					type: "question.resolved",
					decision: null,
					answers: "{}",
					source: "provider-process-expired",
				},
			]);
		}).pipe(
			Effect.provide(Layer.mergeAll(testLayer, PendingInteractionServiceLive), {
				local: true,
			}),
		),
	);

	it.effect("writes nothing when nothing is left to retire", () =>
		Effect.gen(function* () {
			yield* seedAsks;
			const sql = yield* SqlClient.SqlClient;
			const [before] = yield* sql<{
				n: number;
			}>`SELECT COUNT(*) AS n FROM events`;

			expect(yield* retirePendingPrompts([])).toBe(0);
			expect(yield* sql`SELECT COUNT(*) AS n FROM events`).toEqual([before]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("retireAsksOnProjectRemoval", () => {
	/** Binds the project's asks to a stand-in owner scope, then closes it for `reason`. */
	const removeProject = (
		reason: OwnerCloseReason,
		options: { readonly projectClosedFirst?: boolean } = {},
	) =>
		Effect.gen(function* () {
			const owner = yield* Scope.make();
			const project = yield* Scope.make();
			yield* retireAsksOnProjectRemoval(project).pipe(
				Effect.provideService(
					OwnerScopes,
					OwnerScopes.of({
						projectScope: () =>
							Effect.succeed({
								acquire: (resource) => Scope.provide(owner)(resource),
							}),
						sessionScope: () => Effect.die("unused"),
						close: () => Effect.void,
					}),
				),
			);
			if (options.projectClosedFirst) yield* Scope.close(project, Exit.void);
			yield* Scope.close(owner, Exit.succeed(reason));
			return yield* statuses;
		});

	it.effect("resolves the project's open asks when it is removed", () =>
		Effect.gen(function* () {
			yield* seedAsks;
			const pending = yield* recordPermission;

			expect(yield* removeProject("remove")).toEqual({
				...UNTOUCHED,
				perm: "resolved",
				ask: "resolved",
			});
			expect(yield* pending.listPendingPermissions("s1")).toEqual([]);
		}).pipe(
			Effect.provide(Layer.mergeAll(testLayer, PendingInteractionServiceLive), {
				local: true,
			}),
		),
	);

	it.effect("resolves them without in-memory asks too", () =>
		Effect.gen(function* () {
			yield* seedAsks;
			expect(yield* removeProject("remove")).toMatchObject({
				perm: "resolved",
				ask: "resolved",
			});
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("keeps them for a detach or a closed project generation", () =>
		Effect.gen(function* () {
			yield* seedAsks;
			expect(yield* removeProject("detach")).toEqual(UNTOUCHED);
			expect(
				yield* removeProject("remove", { projectClosedFirst: true }),
			).toEqual(UNTOUCHED);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("does nothing without owner scopes", () =>
		Effect.gen(function* () {
			yield* seedAsks;
			const project = yield* Scope.make();
			yield* retireAsksOnProjectRemoval(project);
			yield* Scope.close(project, Exit.succeed("remove"));
			expect(yield* statuses).toEqual(UNTOUCHED);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});
