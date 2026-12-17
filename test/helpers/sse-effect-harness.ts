import { Effect, Layer, PubSub, Scope } from "effect";
import type { Alert } from "../../src/lib/contracts/ws-rpc.js";
import {
	type AlertLedger,
	AlertLedgerTag,
} from "../../src/lib/domain/project-services/Services/alert-ledger.js";
import {
	AlertsLive,
	AlertsTag,
} from "../../src/lib/domain/project-services/Services/alerts.js";
import {
	PendingInteractionServiceLive,
	PendingInteractionServiceTag,
} from "../../src/lib/domain/project-services/Services/pending-interaction-service.js";
import {
	ProjectSettingsLive,
	ProjectSettingsTag,
} from "../../src/lib/domain/project-services/Services/project-settings.js";
import { ConfigTag } from "../../src/lib/domain/project-services/Services/services.js";
import { SessionManagerServiceTag } from "../../src/lib/domain/project-services/Services/session-manager-service.js";
import { makeOverridesStateLive } from "../../src/lib/domain/project-services/Services/session-overrides-state.js";
import { makePersistenceEffectLayer } from "../../src/lib/persistence/effect/live.js";
import {
	handleSSEEventEffect,
	type SSEWiringDeps,
	wireSSEConsumerEffect,
} from "../../src/lib/provider/opencode/sse-wiring.js";
import {
	makeMockConfig,
	makeMockSessionManagerService,
	mockSessionManagers,
} from "./mock-factories.js";

export function makeSSETestServices() {
	const pendingInteractions = Effect.runSync(
		PendingInteractionServiceTag.pipe(
			Effect.provide(PendingInteractionServiceLive, { local: true }),
		),
	);
	const projectSettings = Effect.runSync(
		ProjectSettingsTag.pipe(
			Effect.provide(ProjectSettingsLive, { local: true }),
		),
	);
	const sessionService = makeMockSessionManagerService();
	const alertLedger: AlertLedger = {
		deliver: (_alert, send) => send.pipe(Effect.as(true)),
	};
	const alerts = Effect.runSync(
		AlertsTag.pipe(Effect.provide(AlertsLive, { local: true })),
	);
	const layer = Layer.mergeAll(
		Layer.succeed(AlertLedgerTag)(alertLedger),
		Layer.succeed(AlertsTag)(alerts),
		Layer.succeed(PendingInteractionServiceTag)(pendingInteractions),
		makeOverridesStateLive(),
		Layer.succeed(SessionManagerServiceTag)(
			mockSessionManagers(sessionService),
		),
		Layer.succeed(ConfigTag)(makeMockConfig()),
		Layer.succeed(ProjectSettingsTag)(projectSettings),
		makePersistenceEffectLayer(":memory:", "test-project"),
	);
	return {
		pendingInteractions,
		projectSettings,
		sessionService,
		alerts,
		layer,
	};
}

/** Runs one SSE event and returns the alerts it published. */
export async function runSSEEvent(
	deps: SSEWiringDeps,
	event: Parameters<typeof handleSSEEventEffect>[1],
	services = makeSSETestServices(),
): Promise<Alert[]> {
	return Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const seen = yield* PubSub.subscribe(services.alerts);
				yield* handleSSEEventEffect(deps, event);
				return yield* PubSub.takeUpTo(seen, Number.POSITIVE_INFINITY);
			}),
		).pipe(Effect.provide(services.layer, { local: true })),
	);
}

export async function wireSSEConsumerForTest(
	deps: SSEWiringDeps,
	consumer: Parameters<typeof wireSSEConsumerEffect>[1],
	services = makeSSETestServices(),
) {
	await Effect.runPromise(
		wireSSEConsumerEffect(deps, consumer).pipe(
			Effect.provide(services.layer, { local: true }),
			// The wiring lives for the test, as a project's lives for its services' scope.
			Scope.provide(Effect.runSync(Scope.make())),
		),
	);
}
