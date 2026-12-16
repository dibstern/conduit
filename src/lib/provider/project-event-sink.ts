// Hands provider-emitted ProviderRuntimeEvents to ProviderRuntimeIngestion,
// which owns their translation and persistence.
// Used for the in-process Claude SDK path where there is no SSE stream to
// piggy-back on. Permissions and questions persist through the same path.

import { randomUUID } from "node:crypto";
import { Effect, Exit, Option, Schema } from "effect";
import { SqlError } from "effect/sql/SqlError";
import type { ProviderRuntimeEvent } from "../contracts/providers/provider-runtime-event.js";
import { RunnerWriteOrigin } from "../contracts/stored-event.js";
import {
	PendingInteractionCancelled,
	type PendingPermissionRequestInput,
} from "../domain/project-services/Services/pending-interaction-service.js";
import type { ProviderRuntimeIngestion } from "../domain/project-services/Services/provider-runtime-ingestion-service.js";
import * as Failure from "../effect/failure-classification.js";
import { createLogger } from "../logger.js";
import { AttachmentMissing } from "../persistence/attachment-store.js";
import { ClaudeEventPersistEffectError } from "../persistence/effect/claude-event-persist-effect.js";
import { guardCurrentWrite } from "../persistence/effect/commit-and-signal.js";
import { EventStoreError } from "../persistence/effect/event-store-effect.js";
import { ProjectionRunnerError } from "../persistence/effect/projection-runner-effect.js";
import { PersistenceError } from "../persistence/errors.js";
import { createEventId } from "../persistence/events.js";
import {
	type PermissionId,
	type SessionPermissionMode,
	SessionPermissionModeSchema,
} from "../shared-types.js";
import { isRecord } from "../utils.js";
import { MissingPendingInteractions } from "./errors.js";
import {
	type EventSinkError,
	EventSinkIngestionError,
} from "./event-sink-errors.js";
import { providerRefsFromRuntimeData } from "./provider-runtime-refs.js";
import {
	currentRunnerOutput,
	currentRunnerPermissionReply,
	currentRunnerProcessId,
} from "./runner/runner-receipts.js";
import type {
	EventSink,
	PermissionRequest,
	PermissionResponse,
	QuestionRequest,
} from "./types.js";

const log = createLogger("project-event-sink");

export interface ProjectEventSinkDeps {
	readonly sessionId: string;
	readonly providerId?: string;
	/**
	 * Optional hook for a permission mode the SDK reported as actually in force.
	 * The durable event and the client message both ride the normal translation
	 * path; this is the third place conduit keeps a mode -- the project's live
	 * per-session override, which the next turn reads.
	 */
	readonly applyReportedPermissionMode?: (
		mode: SessionPermissionMode,
	) => Effect.Effect<void, Error>;
	/** Durable runtime ingestion owner: translates and persists provider output. */
	readonly ingestion: Pick<ProviderRuntimeIngestion, "ingest">;
	/** Effect-owned pending interaction state. Required when permission/question methods are used. */
	readonly pendingInteractions?: {
		beginPermissionRequest(
			entry: PendingPermissionRequestInput,
		): Effect.Effect<{
			readonly awaitResponse: Effect.Effect<
				PermissionResponse,
				PendingInteractionCancelled
			>;
		}>;
		resolvePermissionRequest(
			requestId: string,
			response: PermissionResponse,
		): Effect.Effect<boolean | undefined>;
		beginQuestionRequest(entry: {
			requestId: string;
			sessionId: string;
			questions: Array<{
				question: string;
				header?: string;
				options?: unknown[];
				multiSelect?: boolean;
			}>;
			toolCallId?: string;
			providerId?: string;
		}): Effect.Effect<{
			readonly awaitAnswers: Effect.Effect<
				Record<string, unknown>,
				PendingInteractionCancelled
			>;
		}>;
		resolveQuestionRequest(
			requestId: string,
			answers: Record<string, unknown>,
		): Effect.Effect<boolean | undefined>;
		cancelSessionInteractions?(
			reason: string,
			options?: { readonly recoverQuestions?: boolean },
		): Effect.Effect<void>;
	};
}

export function createProjectEventSink(deps: ProjectEventSinkDeps): EventSink {
	const { sessionId } = deps;
	let detachingInteractions = false;
	const localProcessId = randomUUID();
	const promptIds = new Map<string, string>();

	function missingPendingInteractions(
		operation: "requestPermission" | "requestQuestion",
	): MissingPendingInteractions {
		return new MissingPendingInteractions({
			operation,
			sessionId,
		});
	}

	const applyReportedPermissionMode = (
		event: ProviderRuntimeEvent,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const apply = deps.applyReportedPermissionMode;
			if (!apply) return;
			const mode = Schema.decodeUnknownOption(SessionPermissionModeSchema)(
				isRecord(event.data) ? event.data["mode"] : undefined,
			);
			if (Option.isNone(mode)) return;
			const result = yield* Effect.result(guardCurrentWrite(apply(mode.value)));
			if (result._tag === "Failure") {
				log.warn(
					`Failed to apply SDK-reported permission mode ${mode.value} (session=${sessionId}): ${result.failure instanceof Error ? result.failure.message : result.failure}`,
				);
			}
		});

	// Asks and their resolutions are canonical events, as they are for
	// OpenCode: the store is what wakes a snoozed session and what the snooze
	// guard reads. A failed ask is logged and leaves no waiter registered.
	const recordInteraction = (
		type:
			| "permission.asked"
			| "permission.resolved"
			| "question.asked"
			| "question.resolved",
		data: Record<string, unknown>,
		onPrompt?: (id: string) => Effect.Effect<void>,
		runId?: string,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const receipt = yield* currentRunnerOutput;
			const processId = yield* currentRunnerProcessId;
			const event: ProviderRuntimeEvent = {
				eventId: createEventId(),
				type,
				providerId: deps.providerId ?? "claude",
				sessionId,
				providerRefs: {
					...providerRefsFromRuntimeData(type, data),
					providerProcessId: receipt?.runnerId ?? processId ?? localProcessId,
				},
				rawSource: { kind: "conduit.event-sink" },
				...(receipt ? { [RunnerWriteOrigin]: receipt.runnerId } : {}),
				createdAt: Date.now(),
				data,
				...(runId ? { runId } : {}),
			};
			yield* guardCurrentWrite(deps.ingestion.ingest(event, onPrompt));
		}).pipe(
			Effect.catch((cause) =>
				Effect.sync(() => {
					log.warn(
						`Failed to record ${type} ${String(data["id"])} (session=${sessionId}): ${cause instanceof Error ? cause.message : cause}`,
					);
				}),
			),
		);

	const sink: EventSink = {
		detachInteractions: () =>
			guardCurrentWrite(() => {
				detachingInteractions = true;
			}).pipe(Effect.asVoid),
		push(event: ProviderRuntimeEvent): Effect.Effect<void, EventSinkError> {
			return Effect.gen(function* () {
				// A write that lost its authority drops the whole event.
				if (Option.isNone(yield* guardCurrentWrite(Effect.void))) return;
				// The live override has to track the SDK too, and it is project
				// state rather than an event, so ingestion never sees it.
				if (event.type === "session.permission_mode_changed") {
					yield* applyReportedPermissionMode(event);
				}
				yield* guardCurrentWrite(
					deps.ingestion.ingest(event).pipe(Effect.mapError(toEventSinkError)),
				);
			});
		},

		requestPermission(
			request: PermissionRequest,
		): Effect.Effect<
			PermissionResponse,
			MissingPendingInteractions | PendingInteractionCancelled
		> {
			return Effect.gen(function* () {
				// Approval policy is delegated to the Claude Agent SDK via
				// `permissionMode` at query creation, so an ask reaching here has
				// already survived the SDK's own auto-approval. Re-deciding it
				// locally would be a second enforcement point guessing at a tool
				// taxonomy the SDK owns.
				const pendingInteractions = deps.pendingInteractions;
				if (!pendingInteractions) {
					return yield* Effect.fail(
						missingPendingInteractions("requestPermission"),
					);
				}
				let conduitId: string | undefined;
				let awaitResponse: Effect.Effect<
					PermissionResponse,
					PendingInteractionCancelled
				> = Effect.fail(
					new PendingInteractionCancelled({
						requestId: request.requestId,
						sessionId,
						reason: "Permission request was not persisted",
					}),
				);
				const ask = Effect.gen(function* () {
					// Browsers see the card through the approvals subscription, so
					// the record carries everything the card shows.
					yield* recordInteraction(
						"permission.asked",
						{
							id: request.requestId,
							sessionId,
							toolName: request.toolName,
							input: request.toolInput,
							always: request.always ?? [],
							...(request.permissionSuggestions != null
								? { permissionSuggestions: request.permissionSuggestions }
								: {}),
							...(request.permissionTitle != null
								? { permissionTitle: request.permissionTitle }
								: {}),
							...(request.permissionDisplayName != null
								? { permissionDisplayName: request.permissionDisplayName }
								: {}),
							...(request.permissionDescription != null
								? { permissionDescription: request.permissionDescription }
								: {}),
							...(request.permissionReason != null
								? { permissionReason: request.permissionReason }
								: {}),
						},
						(id) =>
							Effect.gen(function* () {
								if (
									Option.isNone(
										yield* guardCurrentWrite(() => {
											conduitId = id;
											promptIds.set(request.requestId, id);
										}),
									)
								)
									return;
								const pending = yield* guardCurrentWrite(
									pendingInteractions.beginPermissionRequest({
										requestId: id as PermissionId,
										sessionId,
										toolName: request.toolName,
										toolInput: request.toolInput as Record<string, unknown>,
										always: request.always ?? [],
										...(request.permissionSuggestions != null
											? { permissionSuggestions: request.permissionSuggestions }
											: {}),
										...(request.permissionTitle != null
											? { permissionTitle: request.permissionTitle }
											: {}),
										...(request.permissionDisplayName != null
											? { permissionDisplayName: request.permissionDisplayName }
											: {}),
										...(request.permissionDescription != null
											? { permissionDescription: request.permissionDescription }
											: {}),
										...(request.permissionReason != null
											? { permissionReason: request.permissionReason }
											: {}),
									}),
								);
								if (Option.isSome(pending))
									awaitResponse = pending.value.awaitResponse;
							}),
						request.runId,
					);
					return yield* awaitResponse;
				});
				// Closing the project detaches its waiter. Cancellation or failure
				// resolves the request as a rejection.
				return yield* ask.pipe(
					Effect.onExit((exit) =>
						Effect.gen(function* () {
							if (detachingInteractions && Exit.isFailure(exit)) return;
							if (Exit.isFailure(exit) && conduitId) {
								yield* guardCurrentWrite(
									pendingInteractions.resolvePermissionRequest(conduitId, {
										decision: "reject",
									}),
								);
							}
							yield* recordInteraction(
								"permission.resolved",
								{
									id: request.requestId,
									decision: Exit.isSuccess(exit)
										? exit.value.decision
										: "reject",
								},
								undefined,
								request.runId,
							).pipe(
								Effect.provideService(
									currentRunnerPermissionReply,
									Exit.isSuccess(exit) && conduitId
										? {
												sessionId,
												requestId: conduitId,
												response: exit.value,
											}
										: undefined,
								),
							);
						}),
					),
				);
			});
		},

		requestQuestion(
			request: QuestionRequest,
		): Effect.Effect<
			Record<string, unknown>,
			MissingPendingInteractions | PendingInteractionCancelled
		> {
			return Effect.gen(function* () {
				const pendingInteractions = deps.pendingInteractions;
				if (!pendingInteractions) {
					return yield* Effect.fail(
						missingPendingInteractions("requestQuestion"),
					);
				}
				const questions = request.questions.map((q) => ({
					question: q.question,
					header: q.header,
					options: q.options,
					multiSelect: q.multiSelect ?? false,
					...(q.isOther != null && { isOther: q.isOther }),
					...(q.isSecret != null && { isSecret: q.isSecret }),
				}));
				let conduitId: string | undefined;
				let awaitAnswers: Effect.Effect<
					Record<string, unknown>,
					PendingInteractionCancelled
				> = Effect.fail(
					new PendingInteractionCancelled({
						requestId: request.requestId,
						sessionId,
						reason: "Question request was not persisted",
					}),
				);
				const askedQuestions = request.questions.map((q) => ({
					question: q.question,
					header: q.header,
					options: q.options,
					multiSelect: q.multiSelect ?? false,
					custom: q.custom ?? true,
					...(q.isOther != null && { isOther: q.isOther }),
					...(q.isSecret != null && { isSecret: q.isSecret }),
				}));
				const ask = Effect.gen(function* () {
					yield* recordInteraction(
						"question.asked",
						{
							id: request.requestId,
							sessionId,
							questions: askedQuestions,
							...(request.toolUseId != null
								? { toolUseId: request.toolUseId }
								: {}),
							...(deps.providerId != null
								? { providerId: deps.providerId }
								: {}),
						},
						(id) =>
							Effect.gen(function* () {
								if (
									Option.isNone(
										yield* guardCurrentWrite(() => {
											conduitId = id;
											promptIds.set(request.requestId, id);
										}),
									)
								)
									return;
								const pending = yield* guardCurrentWrite(
									pendingInteractions.beginQuestionRequest({
										requestId: id,
										sessionId,
										questions,
										...(request.toolUseId != null
											? { toolCallId: request.toolUseId }
											: {}),
										...(deps.providerId != null
											? { providerId: deps.providerId }
											: {}),
									}),
								);
								if (Option.isSome(pending))
									awaitAnswers = pending.value.awaitAnswers;
							}),
						request.runId,
					);
					return yield* awaitAnswers;
				});
				// Closing the project and questions kept for recovery leave the ask pending.
				// Other exits resolve it here.
				return yield* ask.pipe(
					Effect.onExit((exit) =>
						Effect.gen(function* () {
							if (detachingInteractions && Exit.isFailure(exit)) return;
							if (Exit.isSuccess(exit)) {
								return yield* recordInteraction(
									"question.resolved",
									{
										id: request.requestId,
										// Keep the live reply intact; every durable consumer gets this copy.
										answers: Object.fromEntries(
											Object.entries(exit.value).map(([index, answer]) => [
												index,
												request.questions[Number(index)]?.isSecret
													? "[redacted]"
													: answer,
											]),
										),
									},
									undefined,
									request.runId,
								);
							}
							const failure = Failure.firstFailure(exit.cause);
							const keptForRecovery =
								Option.isSome(failure) &&
								failure.value instanceof PendingInteractionCancelled &&
								failure.value.recovered === true;
							if (keptForRecovery) return;
							if (conduitId)
								yield* guardCurrentWrite(
									pendingInteractions.resolveQuestionRequest(conduitId, {}),
								);
							return yield* recordInteraction(
								"question.resolved",
								{
									id: request.requestId,
									answers: {},
								},
								undefined,
								request.runId,
							);
						}),
					),
				);
			});
		},

		resolvePermission(
			requestId: string,
			response: PermissionResponse,
		): Effect.Effect<void> {
			return Effect.gen(function* () {
				if (!deps.pendingInteractions) {
					yield* Effect.sync(() => {
						log.warn(
							`resolvePermission: no pending interaction port for ${requestId} (session=${sessionId})`,
						);
					});
					return;
				}
				yield* guardCurrentWrite(
					deps.pendingInteractions.resolvePermissionRequest(
						promptIds.get(requestId) ?? requestId,
						response,
					),
				);
			});
		},

		resolveQuestion(
			requestId: string,
			answers: Record<string, unknown>,
		): Effect.Effect<void> {
			return Effect.gen(function* () {
				if (!deps.pendingInteractions) {
					yield* Effect.sync(() => {
						log.warn(
							`resolveQuestion: no pending interaction port for ${requestId} (session=${sessionId})`,
						);
					});
					return;
				}
				yield* guardCurrentWrite(
					deps.pendingInteractions.resolveQuestionRequest(
						promptIds.get(requestId) ?? requestId,
						answers,
					),
				);
			});
		},

		cancelSessionInteractions(
			reason: string,
			options?: { readonly recoverQuestions?: boolean },
		): Effect.Effect<void> {
			if (deps.pendingInteractions?.cancelSessionInteractions) {
				return guardCurrentWrite(
					deps.pendingInteractions.cancelSessionInteractions(reason, options),
				).pipe(Effect.asVoid);
			}
			return Effect.void;
		},
	};
	return sink;
}

export function toEventSinkError(cause: unknown): EventSinkError {
	if (
		cause instanceof AttachmentMissing ||
		cause instanceof PersistenceError ||
		cause instanceof EventStoreError ||
		cause instanceof ClaudeEventPersistEffectError ||
		cause instanceof ProjectionRunnerError ||
		cause instanceof SqlError ||
		cause instanceof MissingPendingInteractions ||
		cause instanceof PendingInteractionCancelled
	)
		return cause;
	return new EventSinkIngestionError({ cause });
}
