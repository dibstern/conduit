import { ok } from "node:assert/strict";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { expect, it } from "vitest";
import { ProviderRuntimeIngestionTag } from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { ProviderSideEffectReactor } from "../../../src/lib/provider/orchestration-side-effect-reactor.js";
import { ProviderRegistry } from "../../../src/lib/provider/provider-registry.js";
import { ProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";

// A row from before process ids has no provider process, so it always fails. Its project is
// removed after the failure's gate read and before its outcome write (conduit-test-lyil8).
it("records one final outcome when a project's removal ends a legacy row its executor is failing", async () => {
	const persistence = makePersistenceEffectLayer(":memory:", "project");
	await Effect.runPromise(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const commit = yield* makeCommitAndSignal;
			const ingestion = yield* ProviderRuntimeIngestionTag;
			yield* commit([
				canonicalEvent("session.created", "session", {
					sessionId: "session",
					provider: "opencode",
					title: "Legacy row",
				}),
			]);
			let removed = false;
			let claimedReads = 0;
			const reactor: ProviderSideEffectReactor = new ProviderSideEffectReactor({
				sql,
				write: commit.write,
				ingestion,
				registry: new ProviderRegistry(),
				projectGate: () =>
					Effect.gen(function* () {
						if (removed) return "removed" as const;
						const [row] = yield* sql<{
							status: string;
						}>`SELECT status FROM provider_command_outbox WHERE command_id = 'old-end'`.pipe(
							Effect.orDie,
						);
						// The delivery reads the gate first; its failure reads it again.
						if (row?.status === "running" && ++claimedReads === 2) {
							removed = true;
							yield* reactor.drain().pipe(Effect.orDie);
						}
						return "served" as const;
					}),
			});
			// Startup recovery runs once, before the row exists.
			yield* reactor.drain();
			yield* sql`INSERT INTO command_receipts (command_id, command_type, project_key, session_id, status, fingerprint_hash, fingerprint_version, created_at, updated_at)
				VALUES ('old-end', 'end_session', 'project', 'session', 'side_effect_requested', 'legacy', 2, 1, 1)`;
			yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id, project_key, session_id, provider_id, effect_type, payload_json, recorded_status, requested_at, updated_at)
				VALUES (1, 'old-end', 'project', 'session', 'opencode', 'end_session', '{"sessionId":"session"}', 'pending', 1, 1)`;

			yield* Effect.exit(reactor.runCommand("old-end"));

			ok(removed);
			expect(
				yield* sql`SELECT json_extract(data, '$.transmission') AS transmission, json_extract(data, '$.outcome.code') AS code
					FROM events WHERE type = 'evidence.effect_outcome'`,
			).toEqual([{ transmission: 1, code: "project_inactive" }]);
			expect(yield* sql`SELECT status FROM provider_command_outbox`).toEqual([
				{ status: "cancelled" },
			]);
		}).pipe(
			Effect.provide(
				Layer.merge(
					persistence,
					ProviderRuntimeIngestionLive.pipe(Layer.provide(persistence)),
				),
			),
		),
	);
});
