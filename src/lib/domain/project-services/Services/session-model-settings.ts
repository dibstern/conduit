import { Effect, Ref, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { makeCommitAndSignal } from "../../../persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import { ProjectionRunnerEffectTag } from "../../../persistence/effect/projection-runner-effect.js";
import {
	canonicalEvent,
	type EventPayloadMap,
} from "../../../persistence/events.js";
import type { SessionRow } from "../../../persistence/read-model-types.js";
import { SessionPermissionModeSchema } from "../../../shared-types.js";
import { SessionManagerError } from "./session-manager-error.js";
import {
	type ModelOverride,
	OverridesStateTag,
} from "./session-overrides-state.js";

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

/**
 * Load the projected permission modes back into memory after a restart. The
 * session row is the durable pick, including choices changed after the last turn.
 */
export const restoreSessionSettings = () =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const store = yield* EventStoreEffectTag;
		const projectionRunner = yield* ProjectionRunnerEffectTag;
		if (!(yield* projectionRunner.isRecovered()))
			yield* projectionRunner.recover().pipe(
				Effect.mapError(
					(cause) =>
						new SessionManagerError({
							operation: "restoreSessionSettings.recover",
							cause,
						}),
				),
			);
		const rows = yield* sql<Pick<SessionRow, "id" | "permission_mode">>`
			SELECT id, permission_mode FROM sessions
			WHERE project_id = ${store.projectId} AND permission_mode IS NOT NULL`.pipe(
			Effect.mapError(
				(cause) =>
					new SessionManagerError({
						operation: "restoreSessionSettings.read",
						cause,
					}),
			),
		);
		const isPermissionMode = Schema.is(SessionPermissionModeSchema);
		const ref = yield* OverridesStateTag;
		return yield* Ref.modify(ref, (state) => {
			const sessions = new Map(state.sessions);
			let permissionModes = 0;
			for (const row of rows) {
				if (!isPermissionMode(row.permission_mode)) continue;
				permissionModes += 1;
				sessions.set(row.id, {
					...sessions.get(row.id),
					projectId: store.projectId,
					permissionMode: row.permission_mode,
				});
			}
			return [{ permissionModes }, { ...state, sessions }] as const;
		});
	});
