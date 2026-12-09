import { Context, Deferred, Effect, Layer, Schema, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { getProviderDriver } from "../../../contracts/provider-instance.js";
import type { ProviderRuntimeEvent } from "../../../contracts/providers/provider-runtime-event.js";
import { sessionCreatedLineage } from "../../../contracts/session-ref.js";
import { RunnerWriteOrigin } from "../../../contracts/stored-event.js";
import { realWorkspacePath } from "../../../git/worktrees.js";
import { makeAppendEventsWithClaudeTurnCosts } from "../../../persistence/effect/claude-event-persist-effect.js";
import {
	type CommitAndSignalProject,
	currentRunnerWriteOrigin,
	guardCurrentWrite,
	makeCommitAndSignal,
} from "../../../persistence/effect/commit-and-signal.js";
import {
	EventStoreEffectTag,
	type EventStoreError,
} from "../../../persistence/effect/event-store-effect.js";
import { readOwedRealignment } from "../../../persistence/effect/head-realignment.js";
import type {
	ProjectionRunnerEffectTag,
	ProjectionRunnerError,
} from "../../../persistence/effect/projection-runner-effect.js";
import {
	type EndedOutboxRow,
	endedRowOutcome,
} from "../../../persistence/effect/run-ledger-arm.js";
import { loadLedger } from "../../../persistence/effect/run-ledger-store.js";
import { isSessionDeleted } from "../../../persistence/effect/session-seeder-effect.js";
import {
	type CanonicalEvent,
	canonicalEvent,
	EventId,
} from "../../../persistence/events.js";
import { SESSION_SUBTREE_SQL } from "../../../persistence/projectors/session-handlers.js";
import {
	emptyProviderRuntimeDomainMapperState,
	partKey,
	promptKey,
	requestId,
	restoreRuntimeToolStart,
	translateProviderRuntimeEventToDomain,
} from "../../../provider/provider-runtime-event-to-domain.js";
import { inputPlacement } from "../../../provider/run-ledger/run-ledger-decider.js";
import {
	commitRunnerOutput,
	createRunnerPermissionReplies,
	currentRunnerOutput,
	currentRunnerPermissionReply,
	ownsRunnerAttachment,
} from "../../../provider/runner/runner-receipts.js";
import {
	type RunSettlementOwner,
	settleSessionRuns,
} from "../../../provider/session-run-settlement.js";
import { turnEndedAlert } from "../../../provider/turn-ended-alert.js";
import type { TurnSettings } from "../../../provider/turn-settings.js";
import type { makeSessionCompactions } from "../../../session/session-compactions.js";
import type { makeSessionGoals } from "../../../session/session-goals.js";
import type { makeSessionRetries } from "../../../session/session-retries.js";
import { QuestionApprovalSchema } from "../../../shared-types.js";
import type { BrowserMessage } from "../../../types.js";
import { isRecord } from "../../../utils.js";
import type { DaemonTurns } from "../../daemon/Services/daemon-turns.js";
import type { UsageService } from "../../daemon/Services/usage.js";
import { ContinuationLive, ContinuationTag } from "./continuation.js";
import { InputDraftsLive, InputDraftsTag } from "./input-drafts.js";
import type { PendingInteractionService } from "./pending-interaction-service.js";
import { sessionPickEvents } from "./session-pick.js";

/** Terminal notifications can update an existing session, but cannot create one. */
export function canSeedSession(event: ProviderRuntimeEvent): boolean {
	switch (event.type) {
		case "session.deleted":
		case "turn.completed":
		case "turn.error":
		case "turn.interrupted":
		case "message.removed":
		case "message.part.removed":
		case "permission.resolved":
		case "question.resolved":
			return false;
		case "session.status":
			return (
				isRecord(event.data) &&
				(event.data["status"] === "busy" || event.data["status"] === "retry")
			);
		case "session.compaction":
			return isRecord(event.data) && event.data["state"] === "started";
		default:
			return true;
	}
}

export type ProviderRuntimeIngestionError =
	| EventStoreError
	| ProjectionRunnerError
	| SqlError;

export interface ProviderRuntimeIngestion {
	readonly ingest: (
		event: ProviderRuntimeEvent,
		onPrompt?: (id: string) => Effect.Effect<void>,
	) => Effect.Effect<number, ProviderRuntimeIngestionError>;
	readonly ingestBatch: (
		events: readonly ProviderRuntimeEvent[],
		options?: {
			readonly sessionPicks?: ReadonlyMap<string, TurnSettings>;
			readonly publishToBus?: boolean;
			readonly publishToBrowser?: boolean;
			/** Runs inside the append transaction, before any projection. */
			readonly beforeProject?: Effect.Effect<void, SqlError>;
			readonly beforeCommit?: Effect.Effect<void, SqlError>;
			/**
			 * Evidence events (CONTRACT.md 2.1 row 215) the write observes, read inside the append
			 * transaction and appended after the batch's session creation, ahead of its other events.
			 */
			readonly evidence?: Effect.Effect<readonly CanonicalEvent[], SqlError>;
			/**
			 * The outbox row the batch's terminal ends. A start writes its effect_outcome (CONTRACT.md
			 * 3.4) after the batch's events, so main's terminal still names the Run's end. A steer may
			 * have reached the provider and is placed as sent (row 206), so it writes none.
			 */
			readonly endedSend?: EndedOutboxRow;
			/** Read current owners and settle them inside the append transaction. */
			readonly settleRuns?: {
				readonly sessionId: string;
				readonly reason: string;
				readonly owners: Effect.Effect<readonly RunSettlementOwner[], SqlError>;
				readonly errorCode?: string;
			};
			readonly requeueFailedInputs?: false;
			readonly afterCommit?: Effect.Effect<void>;
			readonly endedRunEvents?: Set<string>;
		},
	) => Effect.Effect<number, ProviderRuntimeIngestionError>;
	readonly drain: () => Effect.Effect<void>;
}

export class ProviderRuntimeIngestionTag extends Context.Service<
	ProviderRuntimeIngestionTag,
	ProviderRuntimeIngestion
>()("ProviderRuntimeIngestion") {}

export interface ProviderRuntimeBrowserPublisher {
	readonly publish: (
		message: Extract<BrowserMessage, { type: "done" }>,
	) => Effect.Effect<void>;
}

export interface ProviderRuntimeIngestionLiveOptions {
	readonly pendingInteractions?: Pick<
		PendingInteractionService,
		"recordQuestionRequest"
	>;
	/** Resolve before any permit; the returned writer joins the ingestion receipt commit. */
	readonly workspaceChanged?: (
		event: Extract<ProviderRuntimeEvent, { type: "workspace.changed" }>,
	) => Effect.Effect<
		| ((
				project: CommitAndSignalProject,
		  ) => Effect.Effect<void, EventStoreError>)
		| undefined,
		EventStoreError
	>;
	readonly browserPublisher?: ProviderRuntimeBrowserPublisher;
	readonly usage?: Pick<UsageService, "turnEnded">;
	readonly compactions?: Pick<
		ReturnType<typeof makeSessionCompactions>,
		"observe"
	>;
	readonly retries?: Pick<ReturnType<typeof makeSessionRetries>, "observe">;
	readonly goals?: Pick<ReturnType<typeof makeSessionGoals>, "observe">;
	/** Sees each live commit's accepted events, after COMMIT; it never blocks. */
	readonly surfacing?: {
		readonly observe: (
			events: readonly CanonicalEvent[],
		) => Effect.Effect<void>;
	};
}

export const makeProviderRuntimeIngestionLive = (
	options: ProviderRuntimeIngestionLiveOptions = {},
): Layer.Layer<
	ProviderRuntimeIngestionTag | ContinuationTag,
	never,
	| DaemonTurns
	| EventStoreEffectTag
	| ProjectionRunnerEffectTag
	| SqlClient.SqlClient
> =>
	Layer.effect(
		ProviderRuntimeIngestionTag,
		Effect.gen(function* () {
			const commitAndSignal = yield* makeCommitAndSignal;
			const appendEvents = yield* makeAppendEventsWithClaudeTurnCosts;
			const sql = yield* SqlClient.SqlClient;
			const drafts = yield* InputDraftsTag;
			const eventStore = yield* EventStoreEffectTag;
			const continuation = yield* ContinuationTag;
			const services = yield* Effect.context<
				EventStoreEffectTag | ProjectionRunnerEffectTag | SqlClient.SqlClient
			>();
			let mapperState = emptyProviderRuntimeDomainMapperState;
			const ingestSemaphore = yield* Semaphore.make(1);

			const ingestBatch = (
				events: readonly ProviderRuntimeEvent[],
				ingestOptions: NonNullable<
					Parameters<ProviderRuntimeIngestion["ingestBatch"]>[1]
				> & {
					readonly onPrompt?: (id: string) => Effect.Effect<void>;
				} = {},
			): Effect.Effect<number, ProviderRuntimeIngestionError> =>
				Effect.gen(function* () {
					// Slow resolution must hold neither the project commit permit nor the
					// mapper's ingestion permit, so other sessions can keep appending.
					const prepared = yield* Effect.forEach(events, (event) =>
						Effect.gen(function* () {
							if (event.type !== "workspace.changed")
								return { event, record: undefined };
							if (
								yield* isSessionDeleted(event.sessionId).pipe(
									Effect.provideService(SqlClient.SqlClient, sql),
								)
							)
								return { event, record: undefined };
							const path =
								event.data.source === "start"
									? yield* realWorkspacePath(event.data.path).pipe(
											Effect.orElseSucceed(() => event.data.path),
										)
									: event.data.path;
							const normalized = { ...event, data: { ...event.data, path } };
							const record = yield* options.workspaceChanged?.(normalized) ??
								Effect.succeed(undefined);
							return { event: normalized, record };
						}),
					);
					return yield* ingestSemaphore.withPermits(1)(
						Effect.gen(function* () {
							const context = yield* currentRunnerOutput;
							const attributedRunnerId = events
								.map((event) => event[RunnerWriteOrigin])
								.find((id): id is string => typeof id === "string");
							const runnerId =
								attributedRunnerId ??
								context?.runnerId ??
								(events.some((event) =>
									event.rawSource.kind.startsWith("runner."),
								)
									? ((yield* currentRunnerWriteOrigin) ?? "unidentified-runner")
									: undefined);
							const permissionReply = yield* currentRunnerPermissionReply;
							const receipt =
								context && !context.consumed ? context : undefined;
							let nextState = mapperState;
							let domainEvents: CanonicalEvent[] = [];
							const promptIds: string[] = [];
							const seedableSessions = new Set(
								events.filter(canSeedSession).map((event) => event.sessionId),
							);

							for (const { event } of prepared) {
								const promptEvent =
									event.type.startsWith("permission.") ||
									event.type.startsWith("question.");
								let redelivered = false;
								let reconcileLegacyPrompt = false;
								let confirmation:
									| { id: string; providerProcessId: string }
									| undefined;
								if (promptEvent) {
									const data = isRecord(event.data) ? event.data : {};
									const providerRequestId = requestId(event, data);
									const processId = event.providerRefs.providerProcessId;
									const type = event.type.startsWith("permission.")
										? "permission"
										: "question";
									let [stored] = processId
										? yield* sql<{
												id: string;
												status: string;
											}>`SELECT id, status FROM pending_approvals WHERE session_id = ${event.sessionId} AND type = ${type} AND provider_process_id = ${processId} AND provider_request_id = ${providerRequestId}`
										: [];
									// Reconciled asks from any provider must retain legacy ids.
									// Unknown resolutions still require the process reference or
									// a previously observed ask (or a retained runner snapshot).
									if (
										!stored &&
										(event.type.endsWith(".asked") ||
											context?.consumed ||
											nextState.promptIds?.has(promptKey(event)))
									) {
										const [legacy] = yield* sql<{
											id: string;
											status: string;
											provider_request_id: string | null;
										}>`SELECT id, status, provider_request_id FROM pending_approvals WHERE session_id = ${event.sessionId} AND type = ${type} AND id = ${providerRequestId} AND provider_process_id IS NULL`;
										stored = legacy;
										// A current OpenCode ask proves the legacy id's native owner.
										reconcileLegacyPrompt =
											event.providerId === "opencode" &&
											processId?.startsWith("opencode:") === true &&
											event.type.endsWith(".asked") &&
											legacy?.status === "pending" &&
											legacy.provider_request_id === null;
									}
									// A late answer from a replaced process cannot resolve an
									// unrelated legacy row that happens to have its request id.
									if (
										processId &&
										event.type.endsWith(".resolved") &&
										!stored &&
										!nextState.promptIds?.has(promptKey(event))
									)
										continue;
									redelivered =
										event.type.endsWith(".asked") &&
										nextState.promptIds?.has(promptKey(event)) === true;
									if (stored) {
										nextState = {
											...nextState,
											promptIds: new Map(nextState.promptIds).set(
												promptKey(event),
												stored.id,
											),
										};
										redelivered =
											(event.type.endsWith(".asked") &&
												!reconcileLegacyPrompt) ||
											stored.status === "resolved";
										// 3.10, D61 (CONTRACT.md 1032-1033, 4764-4767): a Claude runner's own
										// resolution of a prompt main's answer resolved confirms that answer's
										// delivery; it is the ledger's evidence, never a second resolution.
										if (
											event.providerId === "claude" &&
											processId &&
											event.type.endsWith(".resolved") &&
											stored.status === "resolved"
										)
											confirmation = {
												id: stored.id,
												providerProcessId: processId,
											};
									}
								}
								if (context && event.type === "tool.completed") {
									const data = event.data as { partId?: string };
									const partId =
										data.partId ?? event.providerRefs.providerToolUseId;
									if (
										partId &&
										!nextState.startedToolPartIds.has(partKey(event, partId))
									) {
										const started = yield* sql<{
											message_id: string;
										}>`SELECT p.message_id FROM message_parts p JOIN messages m ON m.id = p.message_id WHERE p.id = ${partId} AND m.session_id = ${event.sessionId} AND p.type = 'tool' LIMIT 1`;
										if (started[0])
											nextState = restoreRuntimeToolStart(
												event,
												nextState,
												partId,
												started[0].message_id,
											);
									}
								}
								const result = translateProviderRuntimeEventToDomain(
									event,
									nextState,
								);
								// The mapper synthesizes a tool.started for an orphan
								// tool.completed so the UI can render something — but an
								// orphan means an upstream translator broke the tool
								// lifecycle (2026-07-15: a phantom "Unknown" tool card).
								// Surface it loudly instead of laundering it silently.
								const synthesized =
									event.type === "tool.completed" &&
									result.events.some(
										(domain) => domain.type === "tool.started",
									);
								if (synthesized) {
									yield* Effect.logWarning(
										"ingress synthesized tool.started for orphan tool.completed — upstream translator emitted completed without started",
									).pipe(
										Effect.annotateLogs({
											providerId: event.providerId,
											sessionId: event.sessionId,
											eventId: event.eventId,
											data: JSON.stringify(event.data),
										}),
									);
								}
								for (const domain of result.events) {
									if (
										domain.type === "permission.asked" ||
										domain.type === "question.asked"
									)
										promptIds.push(domain.data.id);
								}
								if (confirmation)
									domainEvents.push(
										canonicalEvent(
											"evidence.interaction_resolved",
											event.sessionId,
											confirmation,
											{
												eventId: event.eventId as EventId,
												provider: event.providerId,
											},
										),
									);
								if (!redelivered)
									domainEvents.push(
										...result.events.map((domain) =>
											reconcileLegacyPrompt &&
											(domain.type === "permission.asked" ||
												domain.type === "question.asked")
												? {
														...domain,
														metadata: {
															...domain.metadata,
															source: "conduit.control-reconciliation",
														},
													}
												: domain,
										),
									);
								nextState = result.state;
							}

							let appended = true;
							const endedRunEvents =
								ingestOptions.endedRunEvents ?? new Set<string>();
							const draftsToForget = new Set<string>();
							const acceptedLimits: string[] = [];
							const completedAccounts = new Set<string>();
							let skippedLimits = 0;
							const beforeCommit = Effect.gen(function* () {
								if (permissionReply) {
									yield* createRunnerPermissionReplies(sql);
									yield* sql`INSERT OR REPLACE INTO claude_runner_permission_replies (session_id, request_id, response_json) VALUES (${permissionReply.sessionId}, ${permissionReply.requestId}, ${JSON.stringify(permissionReply.response)})`;
								}
								if (options.usage)
									for (const event of events) {
										if (
											getProviderDriver(event.providerId)?.usageHarness ===
												undefined ||
											(event.type !== "turn.completed" &&
												event.type !== "turn.error" &&
												event.type !== "turn.interrupted")
										)
											continue;
										// After an auto-switch this reads the new account; the old one's
										// limit is already known and its own schedule reads it again.
										const [session] = yield* sql<{ provider: string }>`
											SELECT provider FROM sessions WHERE id = ${event.sessionId}
										`.pipe(
											Effect.catch((error) =>
												Effect.logWarning(
													"Could not refresh usage after turn",
													error,
												).pipe(Effect.as([])),
											),
										);
										if (session?.provider)
											completedAccounts.add(session.provider);
									}
							});
							const afterCommit = Effect.gen(function* () {
								if (appended) {
									if (options.pendingInteractions) {
										for (const event of domainEvents) {
											if (
												event.type !== "question.asked" ||
												event.data.delivery !== "async"
											)
												continue;
											const questions = Schema.decodeUnknownOption(
												QuestionApprovalSchema.fields.questions,
											)(event.data.questions);
											if (questions._tag === "None") {
												yield* Effect.logWarning(
													`Invalid async question ${event.data.id}`,
												);
												continue;
											}
											yield* guardCurrentWrite(
												options.pendingInteractions.recordQuestionRequest({
													requestId: event.data.id,
													sessionId: event.sessionId ?? event.data.sessionId,
													delivery: "async",
													questions: questions.value,
													...(event.data.providerProcessId
														? {
																providerProcessId: event.data.providerProcessId,
															}
														: {}),
													...(event.data.providerRequestId
														? {
																providerRequestId: event.data.providerRequestId,
															}
														: {}),
													...(event.data.providerId
														? { providerId: event.data.providerId }
														: {}),
													...(event.data.toolUseId
														? { toolCallId: event.data.toolUseId }
														: {}),
													...(event.data.messageId
														? { messageId: event.data.messageId }
														: {}),
													...(event.data.partId
														? { partId: event.data.partId }
														: {}),
												}),
											);
										}
									}
									for (const id of draftsToForget)
										yield* guardCurrentWrite(
											drafts
												.forget(id)
												.pipe(
													Effect.catch((cause) =>
														Effect.logError(
															`Could not forget input draft ${id}: ${cause}`,
														),
													),
												),
										);
									yield* guardCurrentWrite(() => {
										mapperState = nextState;
									});
									for (const id of promptIds)
										yield* guardCurrentWrite(
											ingestOptions.onPrompt?.(id) ?? Effect.void,
										);
									if (options.usage)
										for (const accountId of completedAccounts)
											yield* guardCurrentWrite(
												options.usage.turnEnded(accountId),
											);
									for (const sessionId of acceptedLimits)
										yield* guardCurrentWrite(
											continuation.queueLimitPolicy(sessionId),
										);
									yield* guardCurrentWrite(
										ingestOptions.afterCommit ?? Effect.void,
									);
								}
								if (receipt) {
									receipt.consumed = true;
									yield* Deferred.succeed(receipt.committed, undefined);
									if (appended)
										yield* guardCurrentWrite(() => receipt.onCommitted?.());
								}
							});
							const commitOptions = {
								...(ingestOptions.requeueFailedInputs === false
									? { requeueFailedInputs: ingestOptions.requeueFailedInputs }
									: {}),
								...(ingestOptions.beforeCommit
									? { beforeCommit: ingestOptions.beforeCommit }
									: {}),
								runnerId,
								publish: ingestOptions.publishToBus ?? true,
								endedRunEvents,
								afterCommit,
							};
							yield* commitAndSignal
								.write(
									(project, stamp) =>
										Effect.gen(function* () {
											yield* ingestOptions.beforeProject ?? Effect.void;
											// Claim inside the append transaction, before event IDs or
											// projections are written. Replayed and fenced frames are no-ops.
											if (context && (receipt || context.attachmentId))
												appended = receipt
													? yield* commitRunnerOutput(sql, receipt)
													: yield* ownsRunnerAttachment(sql, context);
											if (!appended) return;
											if (ingestOptions.evidence) {
												let at = 0;
												for (const [index, event] of domainEvents.entries())
													if (event.type === "session.created") at = index + 1;
												domainEvents.splice(
													at,
													0,
													...(yield* ingestOptions.evidence),
												);
											}
											if (ingestOptions.settleRuns) {
												const settlement = ingestOptions.settleRuns;
												const settlements = yield* settleSessionRuns(
													sql,
													settlement.sessionId,
													settlement.reason,
													Effect.succeed,
													{
														owners: yield* settlement.owners,
														...(settlement.errorCode
															? { errorCode: settlement.errorCode }
															: {}),
													},
												);
												for (const event of settlements) {
													const result = translateProviderRuntimeEventToDomain(
														event,
														nextState,
													);
													domainEvents.push(...result.events);
													nextState = result.state;
												}
											}
											if (ingestOptions.endedSend) {
												const row = ingestOptions.endedSend;
												const ledger = yield* loadLedger(row.session_id).pipe(
													Effect.provideService(SqlClient.SqlClient, sql),
												);
												if (
													ledger &&
													inputPlacement(ledger.state, row.command_id)
														?.steer === false
												)
													domainEvents.push(endedRowOutcome(row));
											}
											// Check under the same write permit and transaction as local
											// deletion. Neither seeding nor publication may revive a deletion.
											const sessionIds = new Set(
												domainEvents.map((event) => event.sessionId),
											);
											for (const { event, record } of prepared)
												if (record) sessionIds.add(event.sessionId);
											for (const event of domainEvents)
												if (event.type === "session.created")
													for (const id of sessionCreatedLineage(event.data))
														sessionIds.add(id);
											const deleted = new Set<string>();
											for (const id of sessionIds)
												if (yield* isSessionDeleted(id)) deleted.add(id);
											const ids = JSON.stringify(
												domainEvents.map((event) => event.sessionId),
											);
											const existing = new Set(
												(yield* sql<{ id: string }>`
										SELECT id FROM sessions WHERE id IN (SELECT value FROM json_each(${ids}))`).map(
													(row) => row.id,
												),
											);
											const accepted: CanonicalEvent[] = [];
											const pickedSessions = new Set<string>();
											for (let event of domainEvents) {
												if (deleted.has(event.sessionId)) continue;
												// A committed rewind already removed these messages locally.
												// Ignore OpenCode's later removals and stale content/backfills.
												if (
													"messageId" in event.data &&
													typeof event.data.messageId === "string"
												) {
													const [removed] = yield* sql<{
														message_id: string;
													}>`SELECT message_id
														FROM message_tombstones WHERE session_id = ${event.sessionId}
														AND message_id = ${event.data.messageId}
														AND NOT EXISTS (
															SELECT 1 FROM messages
															WHERE id = message_tombstones.message_id
																AND version > message_tombstones.version)`;
													// 82tn.51: a head move removed the provider's cut when it landed;
													// the provider's removal of it is the confirmation.
													if (
														removed &&
														!(
															event.type === "message.removed" &&
															(yield* readOwedRealignment(
																sql,
																event.sessionId,
																event.data.messageId,
															))
														)
													)
														continue;
												}
												if (
													event.type === "session.created" &&
													sessionCreatedLineage(event.data).some((id) =>
														deleted.has(id),
													)
												) {
													// Keep creation and death in one commit. The missing-lineage
													// projector skips creation; drain then reclaims its event.
													accepted.push(event);
													event = {
														...event,
														eventId: Schema.decodeUnknownSync(EventId)(
															`evt_parent_deleted_session_${event.sessionId}`,
														),
														type: "session.deleted",
														data: { sessionId: event.sessionId },
													};
												}
												if (
													!existing.has(event.sessionId) &&
													!seedableSessions.has(event.sessionId) &&
													event.type !== "session.deleted"
												)
													continue;
												if (event.type === "session.deleted") {
													deleted.add(event.sessionId);
													draftsToForget.add(event.sessionId);
													const subtree = yield* sql.unsafe<{ id: string }>(
														SESSION_SUBTREE_SQL,
														[event.sessionId],
													);
													for (const row of subtree) {
														deleted.add(row.id);
														draftsToForget.add(row.id);
													}
													for (const previous of accepted)
														if (
															previous.type === "session.created" &&
															previous.data.parentId &&
															deleted.has(previous.data.parentId)
														) {
															deleted.add(previous.sessionId);
															draftsToForget.add(previous.sessionId);
														}
												}
												accepted.push(event);
												if (
													event.type === "session.created" &&
													!existing.has(event.sessionId) &&
													!pickedSessions.has(event.sessionId)
												) {
													const pick = ingestOptions.sessionPicks?.get(
														event.sessionId,
													);
													if (pick) {
														accepted.push(
															...sessionPickEvents(event.sessionId, pick),
														);
														pickedSessions.add(event.sessionId);
													}
												}
											}
											domainEvents = accepted;
											// Started compactions and retries ride transient shell status;
											// their outcomes persist so they survive reloads.
											const persistentEvents = accepted.filter(
												(event) =>
													!(
														event.type === "session.compaction" &&
														event.data.state === "started"
													) &&
													!(
														event.type === "session.status" &&
														event.data.status === "retry"
													),
											);
											// Content for an unseen session needs a row for FK projection.
											// Explicit creation belongs to the session projector; deletion
											// and terminal-only notifications never need a seed.
											const createdHere = new Set(
												persistentEvents
													.filter((event) => event.type === "session.created")
													.map((event) => event.sessionId),
											);
											const needsSessionRow = new Map<string, string>();
											for (const event of persistentEvents) {
												if (
													event.type !== "session.deleted" &&
													!createdHere.has(event.sessionId)
												)
													needsSessionRow.set(event.sessionId, event.provider);
											}
											const seededSessionIds: string[] = [];
											for (const [sessionId, provider] of needsSessionRow) {
												const seededAt = Date.now();
												const seeded = yield* sql<{
													readonly id: string;
												}>`INSERT OR IGNORE INTO sessions
											(id, project_id, provider, title, status, created_at, updated_at)
											VALUES (${sessionId}, ${eventStore.projectId}, ${provider}, 'Untitled', 'idle', ${seededAt}, ${seededAt}) RETURNING id`;
												seededSessionIds.push(...seeded.map(({ id }) => id));
											}
											// A first provider event need not project a session touch.
											// Enroll actual inserts in the same committed advance.
											if (seededSessionIds.length > 0)
												yield* stamp((version) =>
													sql<{
														readonly id: string;
													}>`UPDATE sessions SET version = ${version}
												WHERE id IN (SELECT value FROM json_each(${JSON.stringify(seededSessionIds)})) RETURNING id`.pipe(
														Effect.map((rows) => rows.map(({ id }) => id)),
													),
												);
											for (const { event, record } of prepared)
												if (!deleted.has(event.sessionId))
													yield* record?.(project) ?? Effect.void;
											let pending: CanonicalEvent[] = [];
											const rewoundMessageIds = new Set<string>();
											for (const event of persistentEvents) {
												if (
													"messageId" in event.data &&
													typeof event.data.messageId === "string" &&
													rewoundMessageIds.has(event.data.messageId)
												) {
													domainEvents = domainEvents.filter(
														(candidate) => candidate.eventId !== event.eventId,
													);
													continue;
												}
												if (event.type === "message.removed") {
													// Include prior content in this same batch before computing the
													// cut. Upstream removal means the provider committed its tail.
													if (pending.length > 0) {
														yield* project(yield* appendEvents(pending));
														pending = [];
													}
													const rewind = yield* readOwedRealignment(
														sql,
														event.sessionId,
														event.data.messageId,
													);
													if (rewind) {
														for (const messageId of rewind.removedMessageIds)
															rewoundMessageIds.add(messageId);
														const events = rewind.events;
														yield* project(yield* appendEvents(events));
														domainEvents = domainEvents.flatMap((candidate) =>
															candidate.eventId === event.eventId
																? events
																: [candidate],
														);
														continue;
													}
												}
												if (event.type === "session.usage_limited") {
													if (pending.length > 0) {
														yield* project(yield* appendEvents(pending));
														pending = [];
													}
													if (yield* continuation.intakeLimit(event, project))
														acceptedLimits.push(event.sessionId);
													else skippedLimits++;
												} else pending.push(event);
											}
											if (pending.length > 0)
												yield* project(yield* appendEvents(pending));
											yield* beforeCommit;
										}),
									commitOptions,
								)
								.pipe(Effect.provideService(SqlClient.SqlClient, sql));
							if (!appended) return 0;
							if (options.surfacing)
								yield* guardCurrentWrite(
									options.surfacing.observe(domainEvents),
								);

							// A compaction in progress, a retry and a goal phase live in memory,
							// not the log (C1). Overlay their rows so the shell re-reads them.
							const transientSessions = yield* guardCurrentWrite(
								() =>
									new Set([
										...(options.compactions?.observe(domainEvents) ?? []),
										...(options.retries?.observe(domainEvents) ?? []),
										...(options.goals?.observe(domainEvents) ?? []),
									]),
							);
							const transientIds =
								transientSessions._tag === "Some"
									? [...transientSessions.value]
									: [];
							yield* guardCurrentWrite(
								commitAndSignal.write((_project, _stamp, overlay) =>
									overlay(transientIds),
								),
							).pipe(
								Effect.when(Effect.succeed(transientIds.length > 0)),
								Effect.provide(services),
								Effect.catchCause((cause) =>
									Effect.logWarning(
										"failed to announce transient status",
										cause,
									),
								),
							);

							if (
								options.browserPublisher &&
								ingestOptions.publishToBrowser !== false
							) {
								yield* guardCurrentWrite(
									publishBrowserMessages(
										// A wake has no Run of its own, so its turn_ended is its only end (82tn.32.30).
										domainEvents.filter(
											(event) =>
												endedRunEvents.has(event.eventId) ||
												event.type === "evidence.turn_ended",
										),
										options.browserPublisher,
									),
								);
							}

							return domainEvents.length - skippedLimits;
						}),
					);
				});

			return {
				ingest: (event, onPrompt) =>
					ingestBatch([event], onPrompt ? { onPrompt } : {}),
				ingestBatch,
				drain: () => Effect.void,
			} satisfies ProviderRuntimeIngestion;
		}),
	).pipe(
		Layer.provide(InputDraftsLive),
		// Suspended: this module sits on an import cycle back through ContinuationLive, so an eager caller would read it before it is initialised.
		Layer.provideMerge(Layer.suspend(() => ContinuationLive)),
	);

function publishBrowserMessages(
	events: readonly CanonicalEvent[],
	publisher: ProviderRuntimeBrowserPublisher,
): Effect.Effect<void> {
	return Effect.forEach(
		events,
		(event) => {
			const alert = turnEndedAlert(event);
			return alert ? publisher.publish(alert) : Effect.void;
		},
		{ discard: true },
	);
}
