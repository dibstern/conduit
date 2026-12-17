import { Context, Data, Deferred, Effect, Layer, Ref } from "effect";
import type {
	OpenCodeDecision,
	ProviderPermissionUpdate,
} from "../../../types.js";

/**
 * The in-process waiters of committed asks, keyed by interaction id.
 *
 * Handles, never facts: an ask's payload and whether it is still pending live
 * in its `pending_approvals` row (sole writer the approval projector). A
 * pending row with no handle here is one no process waits on any more.
 */

export class PendingInteractionCancelled extends Data.TaggedError(
	"PendingInteractionCancelled",
)<{
	readonly requestId: string;
	readonly sessionId: string;
	readonly reason: string;
	/** The question outlives its waiter as a recovered question, still pending. */
	readonly recovered?: true;
}> {}

/** A committed ask a waiter registers under: its row id and the session it scopes to. */
export interface InteractionKey {
	readonly requestId: string;
	readonly sessionId: string;
}

export interface PendingPermissionResponse {
	readonly decision: OpenCodeDecision;
	readonly permissionUpdates?: readonly ProviderPermissionUpdate[];
}

export interface PendingInteractionService {
	beginPermissionRequest(key: InteractionKey): Effect.Effect<{
		readonly awaitResponse: Effect.Effect<
			PendingPermissionResponse,
			PendingInteractionCancelled
		>;
	}>;
	beginQuestionRequest(key: InteractionKey): Effect.Effect<{
		readonly awaitAnswers: Effect.Effect<
			Record<string, unknown>,
			PendingInteractionCancelled
		>;
	}>;
	/** Deliver an answer to the ask's waiter; false when none waits. */
	resolvePermissionRequest(
		requestId: string,
		response: PendingPermissionResponse,
	): Effect.Effect<boolean>;
	resolveQuestionRequest(
		requestId: string,
		answers: Record<string, unknown>,
	): Effect.Effect<boolean>;
	/** Fail the session's waiters; `recoverQuestions` leaves its questions pending. */
	cancelSessionInteractions(
		sessionId: string,
		reason: string,
		options?: {
			readonly recoverQuestions?: boolean;
			readonly requestIds?: ReadonlySet<string>;
		},
	): Effect.Effect<void>;
	/** Ids of the asks a waiter holds, in the session when given. */
	liveRequestIds(sessionId?: string): Effect.Effect<ReadonlySet<string>>;
}

export class PendingInteractionServiceTag extends Context.Service<
	PendingInteractionServiceTag,
	PendingInteractionService
>()("PendingInteractionService") {}

type Handle =
	| {
			readonly kind: "permission";
			readonly sessionId: string;
			readonly waiter: Deferred.Deferred<
				PendingPermissionResponse,
				PendingInteractionCancelled
			>;
	  }
	| {
			readonly kind: "question";
			readonly sessionId: string;
			readonly waiter: Deferred.Deferred<
				Record<string, unknown>,
				PendingInteractionCancelled
			>;
	  };

export const makePendingInteractionServiceLive = () =>
	Layer.effect(
		PendingInteractionServiceTag,
		Effect.gen(function* () {
			const handles = yield* Ref.make(new Map<string, Handle>());

			const register = (requestId: string, handle: Handle) =>
				Ref.update(handles, (current) =>
					new Map(current).set(requestId, handle),
				);

			const take = <K extends Handle["kind"]>(requestId: string, kind: K) =>
				Ref.modify(handles, (current) => {
					const handle = current.get(requestId);
					if (handle?.kind !== kind) return [undefined, current] as const;
					const next = new Map(current);
					next.delete(requestId);
					return [handle as Extract<Handle, { kind: K }>, next] as const;
				});

			return {
				beginPermissionRequest: ({ requestId, sessionId }) =>
					Effect.gen(function* () {
						const waiter = yield* Deferred.make<
							PendingPermissionResponse,
							PendingInteractionCancelled
						>();
						yield* register(requestId, {
							kind: "permission",
							sessionId,
							waiter,
						});
						return { awaitResponse: Deferred.await(waiter) };
					}),
				beginQuestionRequest: ({ requestId, sessionId }) =>
					Effect.gen(function* () {
						const waiter = yield* Deferred.make<
							Record<string, unknown>,
							PendingInteractionCancelled
						>();
						yield* register(requestId, { kind: "question", sessionId, waiter });
						return { awaitAnswers: Deferred.await(waiter) };
					}),
				resolvePermissionRequest: (requestId, response) =>
					take(requestId, "permission").pipe(
						Effect.flatMap((handle) =>
							handle
								? Deferred.succeed(handle.waiter, response).pipe(
										Effect.as(true),
									)
								: Effect.succeed(false),
						),
					),
				resolveQuestionRequest: (requestId, answers) =>
					take(requestId, "question").pipe(
						Effect.flatMap((handle) =>
							handle
								? Deferred.succeed(handle.waiter, answers).pipe(Effect.as(true))
								: Effect.succeed(false),
						),
					),
				cancelSessionInteractions: (sessionId, reason, options) =>
					Effect.gen(function* () {
						const cancelled = yield* Ref.modify(handles, (current) => {
							const next = new Map(current);
							const taken: [string, Handle][] = [];
							for (const [id, handle] of current) {
								if (
									handle.sessionId !== sessionId ||
									(options?.requestIds && !options.requestIds.has(id))
								)
									continue;
								taken.push([id, handle]);
								next.delete(id);
							}
							return [taken, next] as const;
						});
						yield* Effect.forEach(
							cancelled,
							([requestId, handle]) => {
								const fields = { requestId, sessionId, reason };
								return handle.kind === "permission"
									? Deferred.fail(
											handle.waiter,
											new PendingInteractionCancelled(fields),
										)
									: Deferred.fail(
											handle.waiter,
											new PendingInteractionCancelled(
												options?.recoverQuestions
													? { ...fields, recovered: true }
													: fields,
											),
										);
							},
							{ discard: true },
						);
					}),
				liveRequestIds: (sessionId) =>
					Ref.get(handles).pipe(
						Effect.map(
							(current) =>
								new Set(
									[...current]
										.filter(
											([, handle]) =>
												sessionId == null || handle.sessionId === sessionId,
										)
										.map(([id]) => id),
								),
						),
					),
			} satisfies PendingInteractionService;
		}),
	);

export const PendingInteractionServiceLive =
	makePendingInteractionServiceLive();
