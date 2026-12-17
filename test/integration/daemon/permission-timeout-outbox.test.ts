// Failure: a permission timeout main recorded before the Run Ledger owned the
// timeout (5dwwx.47) is never delivered after its notification was lost.
import { describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import {
	makePendingInteractionServiceLive,
	PendingInteractionServiceTag,
} from "../../../src/lib/domain/project-services/Services/pending-interaction-service.js";
import { ProviderRuntimeIngestionTag } from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { LoggerTag } from "../../../src/lib/domain/project-services/Services/services.js";
import { createSilentLogger } from "../../../src/lib/logger.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { OrchestrationEngine } from "../../../src/lib/provider/orchestration-engine.js";
import { CommandReadModelRepository } from "../../../src/lib/provider/orchestration-read-model.js";
import { ProviderRegistry } from "../../../src/lib/provider/provider-registry.js";
import type { ProviderInstance } from "../../../src/lib/provider/types.js";
import { PermissionId } from "../../../src/lib/shared-types.js";
import { ProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";
import { TestSessionBindings } from "../../helpers/session-bindings.js";

const fixture = () => {
	const persistence = makePersistenceEffectLayer(":memory:", "test-project");
	return Layer.mergeAll(
		persistence,
		ProviderRuntimeIngestionLive.pipe(Layer.provide(persistence)),
		makePendingInteractionServiceLive(),
		Layer.succeed(LoggerTag)(createSilentLogger()),
	);
};

const seed = Effect.gen(function* () {
	const commit = yield* makeCommitAndSignal;
	yield* commit([
		canonicalEvent("session.created", "session-1", {
			sessionId: "session-1",
			title: "Permission timeout",
			provider: "claude",
		}),
		canonicalEvent("permission.asked", "session-1", {
			id: "permission-1",
			sessionId: "session-1",
			toolName: "Bash",
			input: {},
			providerProcessId: "process-1",
			providerRequestId: "native-1",
		}),
	]);
	const pending = yield* PendingInteractionServiceTag;
	const permission = yield* pending.beginPermissionRequest({
		requestId: Schema.decodeUnknownSync(PermissionId)("permission-1"),
		sessionId: "session-1",
		toolName: "Bash",
		toolInput: {},
	});
	return { commit, pending, permission };
});

const makeEngine = (
	resolvePermissionEffect: ProviderInstance["resolvePermissionEffect"],
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const commit = yield* makeCommitAndSignal;
		const instance: ProviderInstance = {
			providerId: "claude",
			getControlProcessIdEffect: () => Effect.succeed("process-1"),
			discoverEffect: () => Effect.never,
			sendTurnEffect: () => Effect.never,
			generateTextEffect: () => Effect.die("Not used by controls"),
			interruptTurnEffect: () => Effect.void,
			resolvePermissionEffect,
			resolveQuestionEffect: () => Effect.void,
			endSessionEffect: () => Effect.void,
			shutdownEffect: () => Effect.void,
		};
		const engine = new OrchestrationEngine({
			registry: new ProviderRegistry([instance]),
			sessionBindingReadModel: new TestSessionBindings().bind(
				"session-1",
				"claude",
			),
			durableCommands: {
				sql,
				snapshot: yield* new CommandReadModelRepository(
					sql,
					"test-project",
				).bootstrap(),
				projectKey: "test-project",
				now: () => 1000,
				generateId: () => "unused-run",
				ingestion: yield* ProviderRuntimeIngestionTag,
				write: commit.write,
			},
		});
		yield* Effect.addFinalizer(() => engine.shutdownEffect());
		return engine;
	});

describe("a legacy permission timeout", () => {
	it.effect(
		"recovers a legacy timeout rejection after the notification was lost",
		() =>
			Effect.gen(function* () {
				const { commit } = yield* seed;
				yield* commit([
					canonicalEvent(
						"permission.resolved",
						"session-1",
						{ id: "permission-1", decision: "reject" },
						{ metadata: { source: "permission-timeout" } },
					),
				]);
				const delivered: string[] = [];
				const restarted = yield* makeEngine((_session, _request, decision) =>
					Effect.sync(() => void delivered.push(decision)),
				);
				yield* restarted.drainSideEffects();
				yield* restarted.drainSideEffects();
				expect(delivered).toEqual(["reject"]);
			}).pipe(Effect.scoped, Effect.provide(fixture())),
	);
});
