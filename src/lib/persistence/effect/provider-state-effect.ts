import { Context, Data, Effect, Schema, SchemaTransformation } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { PersistenceProjectTag } from "../../domain/persistence/Services/persistence-service.js";
import {
	type ClaudeConfigDir,
	ClaudeConfigDirSchema,
	configuredClaudeConfigDir,
} from "../../provider/claude/claude-sdk-env.js";
import { boundProjectMismatch } from "./bind-event-store-effect.js";

export class ProviderStateEffectError extends Data.TaggedError(
	"ProviderStateEffectError",
)<{
	readonly operation: string;
	readonly cause: unknown;
}> {}

export interface ProviderStateEffectUpdate {
	readonly key: string;
	readonly value: string;
}

export interface NativeThread {
	readonly projectId: string;
	readonly configDir?: ClaudeConfigDir | undefined;
	readonly resumeSessionId: string;
	readonly firstSequence: number;
	readonly deliveredThrough: number;
}

const NativeThreadSchema = Schema.fromJsonString(
	Schema.Struct({
		configDir: Schema.optionalKey(
			Schema.Union([
				ClaudeConfigDirSchema,
				Schema.String.pipe(
					Schema.decodeTo(
						ClaudeConfigDirSchema,
						SchemaTransformation.transform({
							decode: configuredClaudeConfigDir,
							encode: (value) => value.path,
						}),
					),
				),
			]),
		),
		resumeSessionId: Schema.String,
		firstSequence: Schema.Number.check(
			Schema.isInt(),
			Schema.isGreaterThanOrEqualTo(0),
		),
		deliveredThrough: Schema.Number.check(
			Schema.isInt(),
			Schema.isGreaterThanOrEqualTo(0),
		),
	}),
);

const NATIVE_THREAD_PREFIX = "nativeThread:";

export const nativeThreadKey = (instanceId: string): string =>
	`${NATIVE_THREAD_PREFIX}${instanceId}`;

/** The receipt a catch-up held past a slash command still owes, until delivered. */
export const heldCatchUpKey = (instanceId: string): string =>
	`claude.heldCatchUp:${instanceId}`;

/** Set once Claude refuses to fork this session's native thread for an account. */
export const forkRefusedKey = (instanceId: string): string =>
	`claude.forkRefused:${instanceId}`;

/** A refused native fork is never retried; the caller owns the transaction. */
export const recordClaudeForkRefused = (
	sql: SqlClient.SqlClient,
	sessionId: string,
	instanceId: string,
) => sql`INSERT INTO provider_state (session_id, key, value)
	VALUES (${sessionId}, ${forkRefusedKey(instanceId)}, 'true')
	ON CONFLICT (session_id, key) DO UPDATE SET value = excluded.value`;

/**
 * Forget an account's native receipt after Claude refused its resume. Other
 * accounts' receipts and any held catch-up stay.
 */
export const forgetClaudeNativeThread = (
	sql: SqlClient.SqlClient,
	sessionId: string,
	instanceId: string,
) => sql`DELETE FROM provider_state WHERE session_id = ${sessionId}
	AND key IN (${nativeThreadKey(instanceId)}, 'resumeSessionId', 'claudeConfigDir')`;

/** The earliest hold wins; only a delivered catch-up releases it. */
export const holdClaudeCatchUp = (
	sql: SqlClient.SqlClient,
	sessionId: string,
	instanceId: string,
	fromSequence: number,
) => sql`INSERT INTO provider_state (session_id, key, value)
	VALUES (${sessionId}, ${heldCatchUpKey(instanceId)}, ${String(fromSequence)})
	ON CONFLICT (session_id, key) DO NOTHING`;

export const releaseClaudeCatchUp = (
	sql: SqlClient.SqlClient,
	sessionId: string,
	instanceId: string,
) => sql`DELETE FROM provider_state WHERE session_id = ${sessionId}
	AND key = ${heldCatchUpKey(instanceId)}`;

export interface ProviderStateEffect {
	readonly projectId: string;
	readonly nativeThread: (
		sessionId: string,
		instanceId: string,
	) => Effect.Effect<
		NativeThread | undefined,
		ProviderStateEffectError | SqlError
	>;

	readonly getState: (
		sessionId: string,
	) => Effect.Effect<
		Record<string, string>,
		ProviderStateEffectError | SqlError
	>;

	readonly saveUpdates: (
		sessionId: string,
		updates: ReadonlyArray<ProviderStateEffectUpdate>,
		projectId?: string,
	) => Effect.Effect<void, ProviderStateEffectError | SqlError>;
}

export class ProviderStateEffectTag extends Context.Service<
	ProviderStateEffectTag,
	ProviderStateEffect
>()("ProviderStateEffect") {}

export type UnboundProviderStateEffect = Omit<ProviderStateEffect, "projectId">;

export class UnboundProviderStateEffectTag extends Context.Service<
	UnboundProviderStateEffectTag,
	UnboundProviderStateEffect
>()("UnboundProviderStateEffect") {}

export const makeUnboundProviderStateEffect = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const sessionProject = (sessionId: string) =>
		Effect.gen(function* () {
			const [session] = yield* sql<{
				project_id: string | null;
			}>`SELECT project_id FROM sessions WHERE id = ${sessionId}`;
			if (!session?.project_id)
				return yield* new ProviderStateEffectError({
					operation: "nativeThread",
					cause: `Session ${sessionId} has no project`,
				});
			return session.project_id;
		});

	// Legacy keys belong to the account before its first switch, otherwise
	// the active binding or the session's projected provider.
	const legacyOwner = (sessionId: string) =>
		sql<{ provider: string | null }>`
			SELECT COALESCE(
				(SELECT json_extract(data, '$.oldProvider') FROM events
					WHERE session_id = ${sessionId} AND type = 'session.provider_changed'
					ORDER BY sequence ASC LIMIT 1),
				(SELECT provider FROM session_providers
					WHERE session_id = ${sessionId} AND status = 'active'
					ORDER BY activated_at DESC, id DESC LIMIT 1),
				(SELECT provider FROM sessions WHERE id = ${sessionId})
			) AS provider`.pipe(Effect.map(([owner]) => owner?.provider));

	const legacyNativeThread = (
		sessionId: string,
		instanceId: string,
		state: Record<string, string>,
	) =>
		Effect.gen(function* () {
			const resumeSessionId = state["resumeSessionId"];
			if ((yield* legacyOwner(sessionId)) !== instanceId || !resumeSessionId)
				return undefined;
			const legacyFolder = state["claudeConfigDir"];
			const configDir =
				legacyFolder === undefined
					? undefined
					: yield* Schema.decodeUnknownEffect(ClaudeConfigDirSchema)(
							configuredClaudeConfigDir(legacyFolder),
						);
			const [bounds = { firstSequence: 0, deliveredThrough: 0 }] = yield* sql<{
				firstSequence: number;
				deliveredThrough: number;
			}>`SELECT COALESCE(MIN(sequence), 0) AS firstSequence,
				COALESCE(MAX(sequence), 0) AS deliveredThrough
				FROM events WHERE session_id = ${sessionId}`;
			return {
				projectId: yield* sessionProject(sessionId),
				...(configDir !== undefined ? { configDir } : {}),
				resumeSessionId,
				firstSequence: bounds.firstSequence,
				deliveredThrough: bounds.deliveredThrough,
			} satisfies NativeThread;
		});

	const nativeThread = (sessionId: string, instanceId: string) =>
		Effect.gen(function* () {
			const state = yield* getState(sessionId);
			const stored = state[nativeThreadKey(instanceId)];
			if (stored !== undefined) {
				const thread =
					yield* Schema.decodeUnknownEffect(NativeThreadSchema)(stored);
				return { ...thread, projectId: yield* sessionProject(sessionId) };
			}
			// Once per-account receipts exist, legacy keys cannot prove delivery to
			// an account with no receipt, especially after a provider change.
			if (
				Object.keys(state).some((key) => key.startsWith(NATIVE_THREAD_PREFIX))
			)
				return undefined;
			return yield* legacyNativeThread(sessionId, instanceId, state);
		}).pipe(
			Effect.mapError(
				(cause) =>
					new ProviderStateEffectError({ operation: "nativeThread", cause }),
			),
		);

	const getState = (
		sessionId: string,
	): Effect.Effect<
		Record<string, string>,
		ProviderStateEffectError | SqlError
	> =>
		Effect.gen(function* () {
			const rows = yield* sql<{ key: string; value: string }>`
				SELECT key, value FROM provider_state WHERE session_id = ${sessionId}`;
			const result: Record<string, string> = {};
			for (const row of rows) {
				result[row.key] = row.value;
			}
			return result;
		}).pipe(
			Effect.mapError(
				(cause) =>
					new ProviderStateEffectError({ operation: "getState", cause }),
			),
		);

	// The adapter's completion and its SDK cursor share one receipt.
	// Zero marks a new thread before its first persisted receipt.
	// A switched thread begins at its handoff, not the parent's origin.
	const storedValue = (sessionId: string, update: ProviderStateEffectUpdate) =>
		Effect.gen(function* () {
			if (!update.key.startsWith(NATIVE_THREAD_PREFIX)) return update.value;
			const thread = yield* Schema.decodeUnknownEffect(NativeThreadSchema)(
				update.value,
			);
			const instanceId = update.key.slice(NATIVE_THREAD_PREFIX.length);
			const [bounds = { firstSequence: 0, deliveredThrough: 0 }] = yield* sql<{
				firstSequence: number;
				deliveredThrough: number;
			}>`SELECT COALESCE(
				(SELECT MAX(sequence) FROM events
					WHERE session_id = ${sessionId} AND type = 'session.provider_changed'
						AND json_extract(data, '$.newProvider') = ${instanceId}),
				MIN(sequence), 0) AS firstSequence,
				COALESCE(MAX(sequence), 0) AS deliveredThrough
				FROM events WHERE session_id = ${sessionId}`;
			return JSON.stringify({
				...thread,
				firstSequence: thread.firstSequence || bounds.firstSequence,
				deliveredThrough: bounds.deliveredThrough,
			});
		});

	const saveUpdates = (
		sessionId: string,
		updates: ReadonlyArray<ProviderStateEffectUpdate>,
	): Effect.Effect<void, ProviderStateEffectError | SqlError> => {
		if (updates.length === 0) return Effect.void;

		return sql
			.withTransaction(
				Effect.gen(function* () {
					for (const update of updates) {
						const value = yield* storedValue(sessionId, update);
						yield* sql`
							INSERT INTO provider_state (session_id, key, value)
							VALUES (${sessionId}, ${update.key}, ${value})
							ON CONFLICT (session_id, key) DO UPDATE SET value = excluded.value`;
					}
					if (
						updates.some((update) =>
							update.key.startsWith(NATIVE_THREAD_PREFIX),
						)
					) {
						yield* sql`DELETE FROM provider_state WHERE session_id = ${sessionId}
							AND key IN ('resumeSessionId', 'claudeConfigDir')`;
					}
				}),
			)
			.pipe(
				Effect.mapError(
					(cause) =>
						new ProviderStateEffectError({ operation: "saveUpdates", cause }),
				),
			);
	};

	return {
		nativeThread,
		getState,
		saveUpdates,
	} satisfies UnboundProviderStateEffect;
});

export const bindProviderStateEffect = (
	state: UnboundProviderStateEffect,
	projectId: string,
): ProviderStateEffect => {
	const mismatchFor = (
		explicitProjectId: string | undefined,
		operation: string,
	) => {
		const cause = boundProjectMismatch(projectId, explicitProjectId);
		return cause
			? new ProviderStateEffectError({ operation, cause })
			: undefined;
	};
	return {
		...state,
		projectId,
		saveUpdates: (sessionId, updates, explicitProjectId) => {
			const mismatch = mismatchFor(explicitProjectId, "saveUpdates");
			return mismatch
				? Effect.fail(mismatch)
				: state.saveUpdates(sessionId, updates);
		},
	};
};

export const makeProviderStateEffect = Effect.gen(function* () {
	const { projectId } = yield* PersistenceProjectTag;
	return bindProviderStateEffect(
		yield* makeUnboundProviderStateEffect,
		projectId,
	);
});
