import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { ProviderRuntimeEvent } from "../../../contracts/providers/provider-runtime-event.js";
import { formatErrorDetail } from "../../../errors.js";
import type { EndedOutboxRow } from "../../../persistence/effect/run-ledger-arm.js";
import { createEventId } from "../../../persistence/events.js";
import { ProviderRuntimeIngestionTag } from "./provider-runtime-ingestion-service.js";
import { LoggerTag } from "./services.js";

export type TurnFailureOwner =
	| { readonly runId: string }
	| { readonly inputId: string; readonly runId?: undefined };

/**
 * End a turn that Conduit itself failed: a send that never reached the
 * provider. The failure is a
 * canonical `turn.error`, so the transcript shows it and keeps it across a
 * reload. The idle status settles the shell row, the client's busy signal.
 *
 * Only for failures Conduit owns. A provider that fails a turn it was handed
 * records its own `turn.error`, so calling this too would show it twice.
 *
 * Resolved up front so a timeout callback, which runs with no services, can
 * call it.
 */
export const makeFailTurn = Effect.gen(function* () {
	const ingestion = yield* ProviderRuntimeIngestionTag;
	const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
	const log = yield* LoggerTag;
	return (
		sessionId: string,
		error: string,
		code: string,
		owner: TurnFailureOwner,
		{
			beforeCommit,
			beforeProject,
			requeueFailedInputs,
			settleSession = true,
			retryable = false,
			endedSend,
		}: {
			beforeCommit?: Effect.Effect<void, SqlError>;
			beforeProject?: Effect.Effect<void, SqlError>;
			requeueFailedInputs?: false;
			settleSession?: boolean;
			retryable?: boolean;
			/** The outbox row the turn.error ends (CONTRACT.md 3.4). */
			endedSend?: EndedOutboxRow;
		} = {},
	): Effect.Effect<void> => {
		const runId = owner.runId;
		const inputId = runId === undefined ? owner.inputId : undefined;
		const errorId = createEventId();
		const event = <K extends ProviderRuntimeEvent["type"]>(
			eventId: string,
			type: K,
			data: Record<string, unknown>,
		) => ({
			eventId,
			type,
			providerId: "conduit",
			sessionId,
			providerRefs: {},
			rawSource: { kind: "conduit.turn-failure" },
			createdAt: Date.now(),
			data,
		});
		const events = [
			// Its own id: no assistant message of this turn may exist, and the
			// mapper would otherwise fall back to the previous turn's.
			event(errorId, "turn.error", {
				messageId: errorId,
				error,
				code,
				retryable,
			}),
			...(settleSession
				? [
						event(createEventId(), "session.status", {
							sessionId,
							status: "idle",
						}),
					]
				: []),
		];
		return Effect.gen(function* () {
			const [reservation] =
				!runId && inputId && Option.isSome(sql)
					? yield* sql.value<{ run_id: string | null }>`SELECT COALESCE(
				(SELECT run_id FROM provider_command_outbox
				 WHERE session_id = ${sessionId} AND effect_type = 'send_turn' AND command_id = ${inputId}
				 ORDER BY request_sequence DESC LIMIT 1),
				(SELECT run_id FROM turns WHERE session_id = ${sessionId} AND (id = ${inputId}
				 OR user_message_id IN (SELECT id FROM messages WHERE session_id = ${sessionId} AND input_id = ${inputId})))) AS run_id`
					: [];
			const reservedRunId = runId ?? reservation?.run_id ?? undefined;
			const [resolved] =
				reservedRunId && Option.isSome(sql)
					? yield* sql.value<{
							run_id: string;
						}>`SELECT COALESCE(joined_into, id) AS run_id FROM provider_runs
					WHERE session_id = ${sessionId} AND id = ${reservedRunId}`
					: [];
			const effectiveRunId = resolved?.run_id ?? reservedRunId;
			const ownedEvents = events.map((event) =>
				effectiveRunId ? { ...event, runId: effectiveRunId } : event,
			);
			return yield* (
				beforeCommit ||
				beforeProject ||
				endedSend ||
				requeueFailedInputs === false
					? ingestion.ingestBatch(ownedEvents, {
							...(requeueFailedInputs === false ? { requeueFailedInputs } : {}),
							...(beforeCommit ? { beforeCommit } : {}),
							...(beforeProject ? { beforeProject } : {}),
							...(endedSend ? { endedSend } : {}),
						})
					: ingestion.ingestBatch(ownedEvents)
			).pipe(
				Effect.asVoid,
				Effect.catch((cause) =>
					Effect.sync(() => {
						log.warn(
							`session=${sessionId} Could not record turn failure: ${formatErrorDetail(cause)}`,
						);
					}),
				),
			);
		}).pipe(Effect.catch(() => Effect.void));
	};
});
