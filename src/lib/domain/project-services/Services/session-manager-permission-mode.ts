import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { makeCommitAndSignal } from "../../../persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import { ProjectionRunnerEffectTag } from "../../../persistence/effect/projection-runner-effect.js";
import { canonicalEvent } from "../../../persistence/events.js";
import type { SessionRow } from "../../../persistence/read-model-types.js";
import {
	type SessionPermissionMode,
	SessionPermissionModeSchema,
} from "../../../shared-types.js";
import { SessionManagerError } from "./session-manager-error.js";
import { getDefaultPermissionMode } from "./session-overrides-state.js";

// The session row owns a session's permission mode: the projector writes it
// from the creation event and each session.permission_mode_changed, whether a
// browser switched it or the provider reported it.

const isPermissionMode = Schema.is(SessionPermissionModeSchema);

/**
 * A session row's permission mode. A row that names none uses the configured
 * default, which is "ask" until it is set.
 */
export const sessionPermissionMode = (
	row: Pick<SessionRow, "permission_mode"> | undefined,
) => {
	const mode = row?.permission_mode;
	return isPermissionMode(mode)
		? Effect.succeed(mode)
		: getDefaultPermissionMode();
};

/** The session's permission mode, read from its row. */
export const getPermissionMode = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<Pick<SessionRow, "permission_mode">>`
			SELECT permission_mode FROM sessions WHERE id = ${sessionId}`;
		return yield* sessionPermissionMode(row);
	});

export const persistSessionPermissionMode = (
	sessionId: string,
	mode: SessionPermissionMode,
) =>
	Effect.gen(function* () {
		const eventStore = yield* EventStoreEffectTag;
		const projectionRunner = yield* ProjectionRunnerEffectTag;
		const sql = yield* SqlClient.SqlClient;

		const commitAndSignal = yield* makeCommitAndSignal.pipe(
			Effect.provideService(SqlClient.SqlClient, sql),
			Effect.provideService(EventStoreEffectTag, eventStore),
			Effect.provideService(ProjectionRunnerEffectTag, projectionRunner),
		);
		yield* commitAndSignal([
			canonicalEvent(
				"session.permission_mode_changed",
				sessionId,
				{ sessionId, mode },
				{
					createdAt: Date.now(),
				},
			),
		]).pipe(
			Effect.mapError(
				(cause) =>
					new SessionManagerError({
						operation: "persistPermissionMode.commit",
						cause,
					}),
			),
		);
	});
