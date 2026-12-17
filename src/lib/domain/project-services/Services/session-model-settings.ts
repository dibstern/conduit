import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { makeCommitAndSignal } from "../../../persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import { ProjectionRunnerEffectTag } from "../../../persistence/effect/projection-runner-effect.js";
import {
	canonicalEvent,
	type EventPayloadMap,
} from "../../../persistence/events.js";
import { SessionManagerError } from "./session-manager-error.js";
import type { ModelOverride } from "./session-overrides-state.js";

// A session's model, effort, context window and agent live only on the session
// row, written by its projector (ni8.55, 5dwwx.18). The canonical event bumps
// the row version and reaches peers as a shell upsert. Child sessions are not
// shell rows; the same version bump reaches their viewers as a family-feed
// upsert (ni8.28).

/** A setting the user picked for this session; "" chooses its default. */
export const selectSessionSetting = <
	T extends
		| "session.model_changed"
		| "session.variant_changed"
		| "session.context_window_changed"
		| "session.agent_changed",
>(
	type: T,
	data: EventPayloadMap[T],
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const eventStore = yield* EventStoreEffectTag;
		const projectionRunner = yield* ProjectionRunnerEffectTag;
		const commitAndSignal = yield* makeCommitAndSignal.pipe(
			Effect.provideService(SqlClient.SqlClient, sql),
			Effect.provideService(EventStoreEffectTag, eventStore),
			Effect.provideService(ProjectionRunnerEffectTag, projectionRunner),
		);
		yield* commitAndSignal([
			canonicalEvent(type, data.sessionId, data, {
				createdAt: Date.now(),
			}),
		]).pipe(
			Effect.mapError(
				(cause) =>
					new SessionManagerError({ operation: `commit.${type}`, cause }),
			),
		);
	});

/** A model the user picked for this session. */
export const selectSessionModel = (sessionId: string, model: ModelOverride) =>
	selectSessionSetting("session.model_changed", {
		sessionId,
		modelId: model.modelID,
		providerId: model.providerID,
	});
