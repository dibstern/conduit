import { randomUUID } from "node:crypto";
import { Context, Deferred, Effect, Exit, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { MANAGED_OPENCODE_ACCOUNT_ID } from "../../../account-directory.js";
import type { Account } from "../../../contracts/account.js";
import { AccountUnroutable } from "../../../contracts/limit-recovery.js";
import {
	getProviderDriver,
	PROVIDER_DRIVERS,
} from "../../../contracts/provider-instance.js";
import { LAUNCHED_SOURCE } from "../../../contracts/session-workspace.js";
import type { SessionDeletedPayload } from "../../../contracts/stored-event.js";
import type { DraftAlreadySent } from "../../../contracts/ws-rpc.js";
import * as Failure from "../../../effect/failure-classification.js";
import { formatErrorDetail } from "../../../errors.js";
import type { SessionDetail } from "../../../instance/sdk-types.js";
import type {
	CommitAndSignalJoin,
	CommitAndSignalProject,
} from "../../../persistence/effect/commit-and-signal.js";
import {
	type EventStoreEffect,
	EventStoreEffectTag,
} from "../../../persistence/effect/event-store-effect.js";
import {
	type ProjectionRunnerEffect,
	ProjectionRunnerEffectTag,
} from "../../../persistence/effect/projection-runner-effect.js";
import {
	type ReadQueryEffect,
	ReadQueryEffectTag,
} from "../../../persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../persistence/events.js";
import { SESSION_SUBTREE_SQL } from "../../../persistence/projectors/session-handlers.js";
import { removeRunnerSessionSends } from "../../../provider/runner/runner-send-journal.js";
import {
	isPickRejection,
	ModelNotInCatalog,
	type PickRejection,
	PickRequired,
	type TurnSettings,
} from "../../../provider/turn-settings.js";
import { archiveIdleSessions } from "../../../session/auto-archive-sweep.js";
import { deleteArchivedSessions } from "../../../session/auto-delete-archived-sweep.js";
import { settleIdleSessions } from "../../../session/auto-settle-sweep.js";
import type { SessionPermissionMode } from "../../../shared-types.js";
import type { SessionInfo } from "../../../types.js";
import { AccountDirectory } from "../../daemon/Services/account-directory.js";
import {
	DaemonEventBusTag,
	publishSessionCreated,
	publishSessionDeleted,
} from "../../daemon/Services/daemon-pubsub.js";
import { OpenCodeInstancesTag } from "../../daemon/Services/opencode-instances-service.js";
import { hasNativeSession } from "../../daemon/Services/opencode-session-ids.js";
import { OwnerScopes } from "../../daemon/Services/owner-scopes.js";
import { SessionActivityTag } from "../../daemon/Services/session-activity.js";
import { EventRetentionSchedulerTag } from "../../persistence/Services/event-retention-scheduler.js";
import { PersistenceProjectTag } from "../../persistence/Services/persistence-service.js";
import { InputDraftsTag } from "./input-drafts.js";
import {
	ConfigTag,
	LoggerTag,
	OpenCodeModelServiceTag,
	OrchestrationEngineTag,
} from "./services.js";
import {
	applySessionCommand,
	normalizeSessionTitle,
	type SessionCommand,
	type SessionUpstreamAdapter,
	sessionUpstreamAdapter,
} from "./session-command.js";
import { SessionEventBusTag } from "./session-event-bus.js";
import { SessionManagerError } from "./session-manager-error.js";
import {
	makeSessionListOperations,
	sessionExists,
} from "./session-manager-list.js";
import { SessionManagerCoordinationTag } from "./session-manager-state.js";
import {
	markSessionRead,
	markSessionSeen,
	markSessionUnread,
	renameSession,
	setSessionArchived,
	setSessionAutoSettleDisabled,
	setSessionDiffBase,
	setSessionJev,
	setSessionPinned,
	setSessionSettled,
	snoozeSession,
	unsnoozeSession,
} from "./session-manager-triage.js";
import {
	clearSession,
	getDefaultPermissionMode,
	OverridesStateTag,
	setPermissionMode,
} from "./session-overrides-state.js";
import {
	loadServerSessionPick,
	resolveSessionCreationInstance,
} from "./session-pick.js";
import { SessionWorkspaceTag } from "./session-workspace.js";

const PROVIDER_CLEANUP_TIMEOUT = "2 seconds";
// Provider response bodies are untrusted; bound both durable receipts and the
// matching warning so one cleanup failure cannot create oversized diagnostics.
const PROVIDER_CLEANUP_DETAIL_MAX_LENGTH = 2_000;
const PROVIDER_CLEANUP_REASON_MAX_LENGTH = 4_000;
const PROVIDER_CLEANUP_TRUNCATION_MARKER = "... [truncated]";
const PROVIDER_CLEANUP_DETAIL_FALLBACK = "cleanup error detail unavailable";

function truncateProviderCleanupDiagnostic(
	detail: string,
	maximumLength: number,
): string {
	if (detail.length <= maximumLength) {
		return detail;
	}
	return `${detail.slice(
		0,
		maximumLength - PROVIDER_CLEANUP_TRUNCATION_MARKER.length,
	)}${PROVIDER_CLEANUP_TRUNCATION_MARKER}`;
}

function renderProviderCleanupDetail(error: unknown): string {
	try {
		return truncateProviderCleanupDiagnostic(
			// The upstream adapter wraps provider failures; its message is generic.
			formatErrorDetail(
				Failure.isUnknownException(error) ? error.cause : error,
			),
			PROVIDER_CLEANUP_DETAIL_MAX_LENGTH,
		);
	} catch {
		return PROVIDER_CLEANUP_DETAIL_FALLBACK;
	}
}

/** Syncs a delete upstream. Only a session on an OpenCode server has a folder and a client to sync through. */
const syncDeleteUpstream = (
	command: SessionCommand,
	provider: Account["driver"],
	instanceClients:
		| Context.Service.Shape<typeof OpenCodeInstancesTag>
		| undefined,
	instanceId: string,
	directory: string | undefined,
) =>
	Effect.gen(function* () {
		const adapter = yield* sessionUpstreamAdapter(
			provider,
			instanceClients === undefined
				? undefined
				: yield* instanceClients.use(instanceId, directory ?? null),
		);
		yield* adapter.sync(command);
	});

export type ListSessionsOptions = {
	limit?: number;
	roots?: boolean;
};

export interface CreateSessionOptions {
	readonly account?: Account;
	readonly pick?: TurnSettings;
	readonly permissionMode?: SessionPermissionMode;
	readonly sourceSessionId?: string;
	readonly directory?: string;
	/** Reserved locally before a draft creates its workspace. */
	readonly sessionId?: string;
	/** Another write to join the commit that appends session.created. */
	readonly alongside?: (
		sessionId: string,
	) => CommitAndSignalJoin<SqlError | DraftAlreadySent>;
	/** The MCP caller that launched it, recorded on session.created. */
	readonly launchedBy?: string | undefined;
	/** false when that MCP launch asked for no webhook, recorded on session.created. */
	readonly notify?: boolean | undefined;
}

export interface SetSessionSettledOptions {
	readonly settled: boolean;
	readonly automatic?: boolean;
}

export type SetSessionArchivedOptions =
	| { readonly archived: false; readonly cause?: "manual" | "send" }
	| { readonly archived: true; readonly automatic?: false }
	| {
			readonly archived: true;
			readonly automatic: true;
			readonly idleWindowMs: number;
			readonly now: number;
	  };

/**
 * Create a new session via the API.
 */
export const createLocalSessionId = (): string =>
	`ses_${randomUUID().replaceAll("-", "")}`;

const createLocalSession = (
	title: string | undefined,
	account: Account,
	reservedSessionId: string | undefined,
	pick: TurnSettings,
	permissionMode: SessionPermissionMode,
	alongside?: CreateSessionOptions["alongside"],
	launch: Pick<CreateSessionOptions, "launchedBy" | "notify"> = {},
	/** An OpenCode session's folder: its first turn creates the native session there. */
	nativeDirectory?: string,
) =>
	Effect.gen(function* () {
		const config = yield* ConfigTag;

		const provider = account.id;
		const sessionId = reservedSessionId ?? createLocalSessionId();
		const now = Date.now();
		const sessionTitle = normalizeSessionTitle(title);

		// The id is chosen here rather than upstream, so creation is one command:
		// the seam appends session.created and the projector's upsert is what
		// brings the sessions row into being.
		yield* applySessionCommand(
			{
				type: "session.created",
				data: {
					sessionId,
					title: sessionTitle,
					provider,
					permissionMode,
					...(nativeDirectory !== undefined && { driver: account.driver }),
					launchedBy: launch.launchedBy,
					notify: launch.notify,
				},
			},
			{
				pick,
				source: LAUNCHED_SOURCE,
				...(nativeDirectory !== undefined && { nativeDirectory }),
				upstreamAdapter: null,
				...(alongside ? { alongside: alongside(sessionId) } : {}),
			},
		).pipe(
			Effect.mapError(
				(cause) =>
					new SessionManagerError({ operation: "createLocalSession", cause }),
			),
		);

		return {
			id: sessionId,
			projectID: "",
			directory: nativeDirectory ?? config.projectDir,
			title: sessionTitle,
			version: "",
			time: { created: now, updated: now },
			providerID: provider,
		} satisfies SessionDetail;
	}).pipe(Effect.withSpan("session.createLocalSession"));

/** Delete a session locally, then best-effort upstream, and clear associated state. */
export const deleteSession = (
	sessionId: string,
	beforeWrite?: (
		project: CommitAndSignalProject,
	) => Effect.Effect<boolean, unknown>,
	confirmed?: number,
	closeCommandId: string = randomUUID(),
	deletion?: Pick<
		SessionDeletedPayload,
		"cause" | "worktreeOwnership" | "returnedTo"
	>,
) =>
	Effect.gen(function* () {
		const logOption = yield* Effect.serviceOption(LoggerTag);
		const engineOption = yield* Effect.serviceOption(OrchestrationEngineTag);
		const configOption = yield* Effect.serviceOption(ConfigTag);
		const eventStoreOption = yield* Effect.serviceOption(EventStoreEffectTag);
		const readQueryOption = yield* Effect.serviceOption(ReadQueryEffectTag);
		const projectId = (yield* EventStoreEffectTag).projectId;
		const sql = yield* SqlClient.SqlClient;

		const sessions =
			readQueryOption._tag === "Some"
				? yield* readQueryOption.value
						.getSessionLineage({ projectIds: [projectId] })
						.pipe(
							Effect.mapError(
								(cause) =>
									new SessionManagerError({
										operation: "deleteSession.snapshot",
										cause,
									}),
							),
						)
				: [];
		// The provider that owns the session is row-only state, never on the wire.
		const row =
			readQueryOption._tag === "Some"
				? yield* readQueryOption.value.getSession(sessionId).pipe(
						Effect.mapError(
							(cause) =>
								new SessionManagerError({
									operation: "deleteSession.row",
									cause,
								}),
						),
					)
				: undefined;
		const childSessionIds: string[] = [];
		const discovered = new Set([sessionId]);
		const pendingParents = [sessionId];
		for (const parentId of pendingParents) {
			for (const candidate of sessions) {
				if (candidate.parent_id === parentId && !discovered.has(candidate.id)) {
					discovered.add(candidate.id);
					childSessionIds.push(candidate.id);
					pendingParents.push(candidate.id);
				}
			}
		}

		const bindingExit =
			engineOption._tag === "Some"
				? yield* Effect.exit(
						engineOption.value.getProviderForSessionEffect(sessionId),
					)
				: undefined;

		const cleanupFailures: string[] = [];
		const capturedBinding =
			bindingExit !== undefined && Exit.isSuccess(bindingExit)
				? bindingExit.value
				: undefined;
		if (bindingExit !== undefined && Exit.isFailure(bindingExit)) {
			cleanupFailures.push(
				`binding_resolution: ${renderProviderCleanupDetail(
					Failure.squashCause(bindingExit.cause),
				)}`,
			);
		}

		const capturedIdentity = capturedBinding ?? row?.provider;
		const accountsOption = yield* Effect.serviceOption(AccountDirectory);
		const providerResolutionExit =
			capturedIdentity === undefined
				? undefined
				: yield* Effect.exit(
						accountsOption._tag === "Some"
							? accountsOption.value.resolve({
									_tag: "Id",
									id: capturedIdentity,
								})
							: Effect.fail(new Error("Account directory is unavailable")),
					);
		const account =
			providerResolutionExit !== undefined &&
			Exit.isSuccess(providerResolutionExit)
				? providerResolutionExit.value
				: undefined;
		const provider = account?.driver;
		const capturedInstanceId = account?.id;
		const capturedDirectory =
			account !== undefined &&
			PROVIDER_DRIVERS[account.driver].runsOpenCodeServer
				? yield* (yield* SessionWorkspaceTag).get(sessionId).pipe(
						Effect.mapError(
							(cause) =>
								new SessionManagerError({
									operation: "deleteSession.workspace",
									cause,
								}),
						),
					)
				: undefined;
		const instanceClients =
			capturedDirectory === undefined ? undefined : yield* OpenCodeInstancesTag;
		if (
			providerResolutionExit !== undefined &&
			Exit.isFailure(providerResolutionExit)
		) {
			cleanupFailures.push(
				`provider_resolution: ${renderProviderCleanupDetail(Failure.squashCause(providerResolutionExit.cause))}`,
			);
		}
		if (account === undefined) {
			cleanupFailures.push(
				"provider_route: no provider route could be determined, so cleanup was skipped",
			);
		}
		// Deletion projects its tombstone before provider cleanup runs. Resolve
		// ownership while the row still exists, including drafts with no turn outbox.
		const capturedCallExit =
			engineOption._tag === "Some" && account !== undefined
				? yield* Effect.exit(
						engineOption.value.resolveSessionCallContextEffect(
							sessionId,
							account,
							{
								includeSettledForProviderId: account.id,
								providerId: account.id,
							},
						),
					)
				: undefined;
		const capturedCall =
			capturedCallExit && Exit.isSuccess(capturedCallExit)
				? capturedCallExit.value
				: undefined;
		if (capturedCallExit && Exit.isFailure(capturedCallExit))
			cleanupFailures.push(
				`call_context: ${renderProviderCleanupDetail(Failure.squashCause(capturedCallExit.cause))}`,
			);

		/** Ends the session's process; true once End is accepted. */
		const endSession = (targetProviderId: string) =>
			Effect.gen(function* () {
				if (engineOption._tag === "None") {
					cleanupFailures.push(
						"end_session: orchestration engine is unavailable",
					);
					return false;
				}
				const engine = engineOption.value;
				const endSessionExit = yield* Effect.exit(
					Effect.suspend(() =>
						engine.dispatchEffect({
							type: "end_session",
							commandId: closeCommandId,
							sessionId,
							targetProviderId,
							...(capturedCall ? { call: capturedCall } : {}),
							...(account ? { account } : {}),
							...(confirmed === undefined ? {} : { confirmed }),
						}),
					),
				);
				if (Exit.isSuccess(endSessionExit)) return true;
				if (Failure.isInterrupted(endSessionExit.cause))
					return yield* Effect.interrupt;
				cleanupFailures.push(
					`end_session: ${renderProviderCleanupDetail(
						Failure.squashCause(endSessionExit.cause),
					)}`,
				);
				return false;
			});
		// 8.4 2880 "a confirm must match": a user's delete settles its close before the row goes, so
		// a snapshot after the browser's check holds the close with the session still there to ask
		// on; the caller withdraws it and asks again. A retention delete (beforeWrite) keeps the
		// close after its write: its check refuses sessions with live work.
		const closedFirst =
			beforeWrite === undefined &&
			capturedInstanceId !== undefined &&
			provider !== undefined
				? Option.getOrElse(
						yield* endSession(capturedInstanceId).pipe(
							Effect.timeoutOption(PROVIDER_CLEANUP_TIMEOUT),
						),
						() => {
							cleanupFailures.push("end_session: timed out after 2s");
							return false;
						},
					)
				: undefined;
		if (closedFirst !== undefined) {
			const [held] = yield* sql<{ held: number }>`
				SELECT 1 AS held FROM provider_command_outbox
				WHERE command_id = ${closeCommandId} AND status = 'held'`.pipe(
				Effect.mapError(
					(cause) =>
						new SessionManagerError({
							operation: "deleteSession.close",
							cause,
						}),
				),
			);
			if (held) return false;
		}
		// A launched session's first turn creates its native session, so before it OpenCode has
		// nothing to delete. Read it while the session's row still says so.
		const syncsUpstream =
			instanceClients === undefined || (yield* hasNativeSession(sessionId));

		const providerCleanup = (command: SessionCommand) =>
			Effect.gen(function* () {
				if (capturedInstanceId === undefined || provider === undefined) {
					return;
				}

				const runnerStopped =
					closedFirst ?? (yield* endSession(capturedInstanceId));

				const providerDeleteExit = yield* Effect.exit(
					Effect.gen(function* () {
						if (syncsUpstream)
							yield* syncDeleteUpstream(
								command,
								provider,
								instanceClients,
								capturedInstanceId,
								capturedDirectory,
							);
						if (
							runnerStopped &&
							getProviderDriver(provider)?.usesLocalSessions
						) {
							const config =
								configOption._tag === "Some" ? configOption.value : undefined;
							const configDir = config?.configDir;
							if (config === undefined || configDir === undefined) {
								return yield* Effect.fail(
									new SessionManagerError({
										operation: "deleteSession.runnerJournal",
										cause:
											"Runner cleanup requires the project and config directories",
									}),
								);
							}
							yield* Effect.try(() =>
								removeRunnerSessionSends(
									config.projectDir,
									configDir,
									sessionId,
								),
							);
						}
					}).pipe(Effect.scoped),
				);
				if (Exit.isFailure(providerDeleteExit)) {
					if (Failure.isInterrupted(providerDeleteExit.cause)) {
						return yield* Effect.failCause(providerDeleteExit.cause);
					}
					cleanupFailures.push(
						`provider_delete: ${renderProviderCleanupDetail(
							Failure.squashCause(providerDeleteExit.cause),
						)}`,
					);
				}
			});

		const upstreamAdapter: SessionUpstreamAdapter = {
			provider: getProviderDriver(provider)?.usesLocalSessions
				? "claude"
				: "opencode",
			sync: (command) =>
				Effect.gen(function* () {
					const cleanupExit = yield* Effect.exit(
						providerCleanup(command).pipe(
							Effect.timeout(PROVIDER_CLEANUP_TIMEOUT),
						),
					);
					if (Exit.isFailure(cleanupExit)) {
						const failure = Failure.firstFailure(cleanupExit.cause);
						cleanupFailures.push(
							Option.isSome(failure) &&
								Failure.isTimeoutException(failure.value)
								? "cleanup: timed out after 2s"
								: `cleanup: ${renderProviderCleanupDetail(
										Failure.squashCause(cleanupExit.cause),
									)}`,
						);
					}
				}),
		};

		let applied = beforeWrite === undefined;
		const deleted = new Set([sessionId, ...childSessionIds]);
		yield* applySessionCommand(
			{
				type: "session.deleted",
				data: {
					sessionId,
					...deletion,
					...(childSessionIds.length > 0 && { childSessionIds }),
				},
			},
			{
				upstreamAdapter,
				...((row !== undefined || beforeWrite !== undefined) && {
					beforeWrite: (project) =>
						Effect.gen(function* () {
							applied = beforeWrite ? yield* beforeWrite(project) : true;
							if (applied) {
								// Capture the actual cascade under the canonical transaction, since
								// ingress may have added children after the earlier lineage snapshot.
								const subtree = yield* sql.unsafe<{ id: string }>(
									SESSION_SUBTREE_SQL,
									[sessionId],
								);
								for (const row of subtree) deleted.add(row.id);
							}
							return applied;
						}),
				}),
			},
		).pipe(
			Effect.mapError(
				(cause) =>
					new SessionManagerError({ operation: "deleteSession", cause }),
			),
		);
		if (!applied) return false;
		const overrides = yield* Effect.serviceOption(OverridesStateTag);
		if (overrides._tag === "Some")
			yield* Effect.forEach(deleted, (id) => clearSession(id), {
				discard: true,
			}).pipe(Effect.provideService(OverridesStateTag, overrides.value));

		const drafts = yield* InputDraftsTag;
		yield* Effect.forEach(deleted, (id) =>
			drafts
				.forget(id)
				.pipe(
					Effect.catch((cause) =>
						Effect.logError(`Could not forget input draft ${id}: ${cause}`),
					),
				),
		);
		// After the committed delete and its provider cleanup: closing first would
		// interrupt cleanup the session's own resources depend on.
		const owners = yield* Effect.serviceOption(OwnerScopes);
		if (Option.isSome(owners))
			yield* Effect.forEach(
				deleted,
				(id) =>
					owners.value
						.close({ kind: "session", sessionId: id }, "remove")
						.pipe(
							Effect.catch((error) =>
								Effect.logWarning(`Could not close session ${id}`, error),
							),
						),
				{ discard: true },
			);

		if (cleanupFailures.length > 0) {
			const reason = truncateProviderCleanupDiagnostic(
				cleanupFailures.join("; "),
				PROVIDER_CLEANUP_REASON_MAX_LENGTH,
			);
			const payload = {
				sessionId,
				provider: provider ?? capturedInstanceId ?? "unknown",
				...(capturedInstanceId !== undefined &&
				capturedInstanceId !== MANAGED_OPENCODE_ACCOUNT_ID
					? { instanceId: capturedInstanceId }
					: {}),
				reason,
			};
			const receiptExit =
				eventStoreOption._tag === "Some"
					? yield* Effect.exit(
							eventStoreOption.value
								.append(
									canonicalEvent(
										"session.provider_cleanup_failed",
										sessionId,
										payload,
										{ provider: payload.provider },
									),
								)
								.pipe(Effect.asVoid),
						)
					: undefined;
			const receiptFailure =
				receiptExit !== undefined && Exit.isFailure(receiptExit)
					? ` receipt_append_failed=${renderProviderCleanupDetail(
							Failure.squashCause(receiptExit.cause),
						)}`
					: eventStoreOption._tag === "None"
						? " receipt_append_failed=event store unavailable"
						: "";

			if (logOption._tag === "Some") {
				yield* Effect.exit(
					Effect.sync(() =>
						logOption.value.warn(
							`Provider cleanup failed: session=${sessionId} provider=${payload.provider}` +
								`${payload.instanceId ? ` instanceId=${payload.instanceId}` : ""}` +
								` reason=${reason}${receiptFailure}`,
						),
					),
				);
			}
		}
		return true;
	}).pipe(
		Effect.annotateLogs("sessionId", sessionId),
		Effect.withSpan("session.deleteSession", { attributes: { sessionId } }),
	);

export interface SessionManagerService {
	listSessions(
		options?: ListSessionsOptions,
	): Effect.Effect<SessionInfo[], SessionManagerError>;
	sessionExists(sessionId: string): Effect.Effect<boolean, SessionManagerError>;
	createSession(
		title?: string,
		options?: CreateSessionOptions,
	): Effect.Effect<
		SessionDetail,
		SessionManagerError | PickRejection | AccountUnroutable
	>;
	deleteSession(
		sessionId: string,
		options?: {
			readonly keepWorktrees?: boolean;
			readonly retentionVersions?: ReadonlyMap<string, number>;
			/** 8.4: the snapshot entry the user confirmed the delete at. */
			readonly confirmed?: number;
			/** The delete's end_session command; a held one leaves the session undeleted. */
			readonly closeCommandId?: string;
			/** Why the session went; retention deletes say so themselves. */
			readonly cause?: "user" | "launch-failed";
			/**
			 * A preparing session's launch ending: `admit` joins the delete's commit and declines
			 * it once the session is no longer preparing; `leftoverPaths` are what its undo left;
			 * `returnedTo` is the draft `admit` hands the first message back to.
			 */
			readonly ending?: {
				readonly admit: (
					project: CommitAndSignalProject,
				) => Effect.Effect<boolean, unknown>;
				readonly leftoverPaths: readonly string[];
				readonly returnedTo?: string;
			};
		},
	): Effect.Effect<boolean, SessionManagerError>;
	deleteArchivedSessions(
		windowMs: number,
		now: number,
	): Effect.Effect<number, SessionManagerError>;
	/** The automatic settle sweep: settles idle sessions no tab views. */
	settleIdleSessions(
		idleWindowMs: number,
		now: number,
	): Effect.Effect<number, SessionManagerError>;
	/** The automatic archive sweep over idle sessions. */
	archiveIdleSessions(
		idleWindowMs: number,
		now: number,
	): Effect.Effect<number, SessionManagerError>;
	renameSession(
		sessionId: string,
		title: string,
	): Effect.Effect<void, SessionManagerError>;
	markSessionRead(sessionId: string): Effect.Effect<void, SessionManagerError>;
	markSessionSeen(
		sessionId: string,
		upTo: number,
	): Effect.Effect<boolean, SessionManagerError>;
	setSessionSettled(
		sessionId: string,
		options: SetSessionSettledOptions,
	): Effect.Effect<boolean, SessionManagerError>;
	setSessionArchived(
		sessionId: string,
		options: SetSessionArchivedOptions,
	): Effect.Effect<boolean, SessionManagerError>;
	restoreSessionForSend(
		sessionId: string,
	): Effect.Effect<void, SessionManagerError>;
	setSessionAutoSettleDisabled(
		sessionId: string,
		disabled: boolean,
	): Effect.Effect<boolean, SessionManagerError>;
	setSessionJev(
		sessionId: string,
		jev: "on" | "off" | null,
	): Effect.Effect<boolean, SessionManagerError>;
	setSessionDiffBase(
		sessionId: string,
		base: string | null,
	): Effect.Effect<boolean, SessionManagerError>;
	setSessionPinned(
		sessionId: string,
		pinned: boolean,
	): Effect.Effect<boolean, SessionManagerError>;
	snoozeSession(
		sessionId: string,
		until: number | null,
	): Effect.Effect<boolean, SessionManagerError>;
	unsnoozeSession(
		sessionId: string,
	): Effect.Effect<boolean, SessionManagerError>;
	markSessionUnread(
		sessionId: string,
	): Effect.Effect<void, SessionManagerError>;
	/**
	 * Open the session's owner scope. Create does this itself; fork callers
	 * call it once the fork commits. False once the session was deleted.
	 */
	holdSession(sessionId: string): Effect.Effect<boolean, SessionManagerError>;
	/**
	 * Child-to-parent edges read from the session rows, which own lineage.
	 * `activityOnly` leaves out Side Threads: activity and completion alerts
	 * stop at them.
	 */
	getSessionParentMap(options?: {
		readonly activityOnly?: boolean;
	}): Effect.Effect<Map<string, string>, SessionManagerError>;
}

/**
 * What the session manager runs with for one project: the daemon builds it
 * from the registry (82tn.16); a standalone test harness is its own daemon.
 */
export type ProjectSessionManagerParts =
	| AccountDirectory
	| SessionManagerCoordinationTag
	| InputDraftsTag
	| LoggerTag
	| ConfigTag
	| OpenCodeInstancesTag
	| SessionActivityTag
	| OverridesStateTag
	| DaemonEventBusTag
	| OrchestrationEngineTag
	| ReadQueryEffectTag
	| EventStoreEffectTag
	| ProjectionRunnerEffectTag
	| SqlClient.SqlClient
	| SessionWorkspaceTag
	| SessionManagerServiceTag;

/** The daemon's one session manager; every call names its project. */
export interface SessionManagers {
	readonly forProject: (projectId: string) => SessionManagerService;
	/** The parts a call naming the project runs with. */
	readonly parts: (
		projectId: string,
	) => Effect.Effect<
		Context.Context<ProjectSessionManagerParts>,
		SessionManagerError
	>;
}

export class SessionManagerServiceTag extends Context.Service<
	SessionManagerServiceTag,
	SessionManagers
>()("SessionManagerService") {}

const makeServiceCreateSession = ({
	accounts,
	readQuery,
	eventStore,
	projectionRunner,
	sql,
}: {
	accounts: Context.Service.Shape<typeof AccountDirectory>;
	readQuery: ReadQueryEffect;
	eventStore: EventStoreEffect;
	projectionRunner: ProjectionRunnerEffect;
	sql: SqlClient.SqlClient;
}) => {
	const serviceCreateSession = (
		title?: string,
		options?: CreateSessionOptions,
	) =>
		Effect.gen(function* () {
			const { account, instanceId, harness } =
				yield* resolveSessionCreationInstance(options).pipe(
					Effect.provideService(AccountDirectory, accounts),
				);
			const source = options?.sourceSessionId
				? yield* readQuery.getSession(options.sourceSessionId)
				: undefined;
			if (options?.sourceSessionId && !source) return yield* new PickRequired();
			const pick =
				options?.pick ??
				(yield* loadServerSessionPick(harness, instanceId, source));
			if (pick.harness !== harness)
				return yield* new ModelNotInCatalog({ harness, ...pick.model });
			const permissionMode =
				options?.permissionMode ?? (yield* getDefaultPermissionMode());
			const { sessionId, alongside, launchedBy, notify }: CreateSessionOptions =
				options ?? {};
			const session = yield* Effect.scoped(
				Effect.gen(function* () {
					if (PROVIDER_DRIVERS[account.driver].usesLocalSessions)
						return yield* createLocalSession(
							title,
							account,
							sessionId,
							pick,
							permissionMode,
							alongside,
							{ launchedBy, notify },
						);
					if (PROVIDER_DRIVERS[account.driver].runsOpenCodeServer)
						return yield* createLocalSession(
							title,
							account,
							sessionId,
							pick,
							permissionMode,
							alongside,
							{ launchedBy, notify },
							options?.directory ?? (yield* ConfigTag).projectDir,
						);
					return yield* new SessionManagerError({
						operation: "createSession",
						cause: `Driver "${account.driver}" does not support session creation`,
					});
				}),
			).pipe(
				Effect.provideService(AccountDirectory, accounts),
				Effect.provideService(ReadQueryEffectTag, readQuery),
				Effect.provideService(EventStoreEffectTag, eventStore),
				Effect.provideService(ProjectionRunnerEffectTag, projectionRunner),
				Effect.provideService(SqlClient.SqlClient, sql),
				Effect.mapError(
					(cause) =>
						new SessionManagerError({ operation: "createSession", cause }),
				),
			);
			yield* setPermissionMode(session.id, permissionMode);
			return session;
		}).pipe(
			Effect.mapError((cause) =>
				isPickRejection(cause) ||
				cause instanceof AccountUnroutable ||
				cause instanceof SessionManagerError
					? cause
					: new SessionManagerError({ operation: "createSession", cause }),
			),
		);
	return serviceCreateSession;
};

/** One project's operations over the parts its services lent. Holds no state of its own. */
const makeProjectSessionManager: Effect.Effect<
	SessionManagerService,
	never,
	ProjectSessionManagerParts
> = Effect.gen(function* () {
	const log = yield* LoggerTag;
	const eventBus = yield* DaemonEventBusTag;
	const config = yield* ConfigTag;
	const engine = yield* OrchestrationEngineTag;
	const readQuery = yield* ReadQueryEffectTag;
	const eventStore = yield* EventStoreEffectTag;
	const projectionRunner = yield* ProjectionRunnerEffectTag;
	const sql = yield* SqlClient.SqlClient;
	const drafts = yield* InputDraftsTag;
	const activity = yield* SessionActivityTag;
	const instanceClients = yield* OpenCodeInstancesTag;
	const accounts = yield* AccountDirectory;
	const overrides = yield* OverridesStateTag;
	const workspace = yield* SessionWorkspaceTag;
	// The archive sweep deletes through the daemon's service, as any caller does.
	const managers = yield* SessionManagerServiceTag;
	const modelService = yield* Effect.serviceOption(OpenCodeModelServiceTag);
	// Captured here, not read at call time: the auto-settle sweep calls in from
	// a daemon fiber that lacks the project's bus, and a commit without it
	// never reaches the sidebar's shell subscription.
	const sessionEventBus = yield* Effect.serviceOption(SessionEventBusTag);
	// The daemon's archive sweep also lacks the project's retention scheduler.
	const retentionScheduler = yield* Effect.serviceOption(
		EventRetentionSchedulerTag,
	);
	// The daemon shares one per project, so a rebuilt or overlapping generation
	// waits on the same triage lock and delete table.
	const { triageLock, inFlightDeletes, hold } =
		yield* SessionManagerCoordinationTag;
	// The automatic sweeps read the project's store, as the delete sweep does.
	const withSweepStore =
		(operation: string) =>
		<A, E>(
			sweep: Effect.Effect<A, E, SqlClient.SqlClient | PersistenceProjectTag>,
		) =>
			sweep.pipe(
				Effect.provideService(SqlClient.SqlClient, sql),
				Effect.provideService(PersistenceProjectTag, {
					projectId: eventStore.projectId,
				}),
				Effect.mapError(
					(cause) => new SessionManagerError({ operation, cause }),
				),
			);
	const { serviceListSessions, getSessionParentMap } =
		makeSessionListOperations({
			readQuery,
			sql,
			accounts,
			activity,
			projectFolders: [config.projectDir, ...(config.extraFolders ?? [])],
			projectSlug: config.slug,
		});
	const serviceCreateSession = makeServiceCreateSession({
		accounts,
		readQuery,
		eventStore,
		projectionRunner,
		sql,
	});
	const createSessionWithServices = (
		title?: string,
		options?: CreateSessionOptions,
	) => {
		const create = serviceCreateSession(title, options).pipe(
			// A new session's owner scope opens with it.
			Effect.tap((session) => hold(session.id)),
			Effect.provideService(AccountDirectory, accounts),
			Effect.provideService(ConfigTag, config),
			Effect.provideService(LoggerTag, log),
			Effect.provideService(OrchestrationEngineTag, engine),
			Effect.provideService(OverridesStateTag, overrides),
		);
		return modelService._tag === "Some"
			? create.pipe(
					Effect.provideService(OpenCodeModelServiceTag, modelService.value),
				)
			: create;
	};

	const withSessionCommandServices = <A, E>(
		effect: Effect.Effect<
			A,
			E,
			| AccountDirectory
			| ReadQueryEffectTag
			| EventStoreEffectTag
			| ProjectionRunnerEffectTag
			| SqlClient.SqlClient
			| ConfigTag
			| LoggerTag
			| SessionActivityTag
		>,
	): Effect.Effect<A, E> => {
		const provided = effect.pipe(
			Effect.provideService(SessionActivityTag, activity),
			Effect.provideService(AccountDirectory, accounts),
			Effect.provideService(ReadQueryEffectTag, readQuery),
			Effect.provideService(EventStoreEffectTag, eventStore),
			Effect.provideService(ProjectionRunnerEffectTag, projectionRunner),
			Effect.provideService(SqlClient.SqlClient, sql),
			Effect.provideService(ConfigTag, config),
			Effect.provideService(LoggerTag, log),
		);
		return Option.isSome(sessionEventBus)
			? Effect.provideService(
					provided,
					SessionEventBusTag,
					sessionEventBus.value,
				)
			: provided;
	};

	const service: SessionManagerService = {
		listSessions: serviceListSessions,
		sessionExists: (sessionId) =>
			sessionExists(sessionId).pipe(
				Effect.provideService(ReadQueryEffectTag, readQuery),
			),
		createSession: (title, options) =>
			Effect.gen(function* () {
				const session = yield* createSessionWithServices(title, options);
				yield* publishSessionCreated(session.id).pipe(
					Effect.provideService(DaemonEventBusTag, eventBus),
				);
				return session;
			}),
		deleteSession: (sessionId, options) =>
			Effect.gen(function* () {
				const completion = yield* Deferred.make<void, SessionManagerError>();
				const existing = inFlightDeletes.get(sessionId);
				if (existing) {
					yield* Deferred.await(existing);
					return false;
				}
				inFlightDeletes.set(sessionId, completion);
				const exit = yield* Effect.exit(
					Effect.gen(function* () {
						const versions = options?.retentionVersions;
						const beforeWrite =
							versions === undefined
								? options?.ending?.admit
								: () =>
										Effect.gen(function* () {
											// Compare the batch snapshot in the canonical transaction. Runtime
											// ingress can change descendants without taking the triage lock.
											const [row] = yield* sql<{ matches: number }>`
									WITH RECURSIVE tree(id) AS (
										SELECT id FROM sessions WHERE id = ${sessionId} AND parent_id IS NULL
										UNION SELECT s.id FROM sessions s JOIN tree ON s.parent_id = tree.id
									), expected AS (SELECT key AS id, value AS version FROM json_each(${JSON.stringify(Object.fromEntries(versions))}))
									SELECT ((SELECT COUNT(*) FROM tree) = (SELECT COUNT(*) FROM expected)
										AND NOT EXISTS(SELECT 1 FROM tree JOIN sessions s ON s.id = tree.id
											LEFT JOIN expected e ON e.id = s.id WHERE e.id IS NULL OR e.version != s.version)) AS matches`;
											return (
												row?.matches === 1 &&
												![...versions.keys()].some(
													activity.background.hasLiveWork,
												)
											);
										});
						const deleted = yield* deleteSession(
							sessionId,
							beforeWrite,
							options?.confirmed,
							options?.closeCommandId,
							options?.retentionVersions
								? { cause: "retention" }
								: {
										...(options?.cause && { cause: options.cause }),
										...(options?.ending?.returnedTo && {
											returnedTo: options.ending.returnedTo,
										}),
										// An undo that failed hands its paths to post-delete cleanup.
										...(options?.ending?.leftoverPaths.length && {
											worktreeOwnership: {
												_tag: "Owned",
												ownership: [],
												discoveryPaths: options.ending.leftoverPaths,
											},
										}),
									},
						).pipe(
							Effect.provideService(AccountDirectory, accounts),
							Effect.provideService(OrchestrationEngineTag, engine),
							Effect.provideService(OpenCodeInstancesTag, instanceClients),
							Effect.provideService(ReadQueryEffectTag, readQuery),
							Effect.provideService(EventStoreEffectTag, eventStore),
							Effect.provideService(
								ProjectionRunnerEffectTag,
								projectionRunner,
							),
							Effect.provideService(SqlClient.SqlClient, sql),
							Effect.provideService(InputDraftsTag, drafts),
							Effect.provideService(ConfigTag, config),
							Effect.provideService(OverridesStateTag, overrides),
							Effect.provideService(SessionWorkspaceTag, workspace),
							Effect.provideService(LoggerTag, log),
						);
						if (deleted)
							yield* publishSessionDeleted(sessionId).pipe(
								Effect.provideService(DaemonEventBusTag, eventBus),
							);
						return deleted;
					}),
				);
				yield* Deferred.done(
					completion,
					Exit.map(exit, () => undefined),
				);
				inFlightDeletes.delete(sessionId);
				return yield* Effect.matchCauseEffectEager(exit, {
					onFailure: Effect.failCause,
					onSuccess: Effect.succeed,
				});
			}).pipe(
				Effect.tap((deleted) =>
					deleted && !options?.keepWorktrees
						? (config.requestWorktreeCleanup?.() ?? Effect.void)
						: Effect.void,
				),
			),
		deleteArchivedSessions: (windowMs, now) => {
			// Fork initialization and triage changes must not invalidate this batch's facts.
			const sweep = triageLock
				.withPermits(1)(
					deleteArchivedSessions(
						{
							hasLiveBackgroundWork: activity.background.hasLiveWork,
							deleteSession: (id, retentionVersions) =>
								managers.forProject(config.slug).deleteSession(id, {
									keepWorktrees: true,
									retentionVersions,
								}),
						},
						windowMs,
						now,
					),
				)
				.pipe(
					Effect.provideService(SqlClient.SqlClient, sql),
					Effect.provideService(PersistenceProjectTag, {
						projectId: eventStore.projectId,
					}),
					Effect.mapError(
						(cause) =>
							new SessionManagerError({
								operation: "deleteArchivedSessions",
								cause,
							}),
					),
				);
			return workspace
				.withProjectLaunch(
					Option.isSome(retentionScheduler)
						? Effect.provideService(
								sweep,
								EventRetentionSchedulerTag,
								retentionScheduler.value,
							)
						: sweep,
				)
				.pipe(Effect.provideService(ConfigTag, config));
		},
		// Each change goes through the daemon's service, which takes the triage lock.
		settleIdleSessions: (idleWindowMs, now) =>
			settleIdleSessions(
				{
					projectDir: config.projectDir,
					hasViewer: activity.hasViewers,
					hasLiveBackgroundWork: (id) => activity.background.hasLiveWork(id),
					setSettled: (id) =>
						managers
							.forProject(config.slug)
							.setSessionSettled(id, { settled: true, automatic: true }),
				},
				idleWindowMs,
				now,
			).pipe(withSweepStore("settleIdleSessions")),
		archiveIdleSessions: (idleWindowMs, now) =>
			archiveIdleSessions(
				{
					hasLiveBackgroundWork: activity.background.hasLiveWork,
					setArchived: (id) =>
						managers.forProject(config.slug).setSessionArchived(id, {
							archived: true,
							automatic: true,
							idleWindowMs,
							now,
						}),
				},
				idleWindowMs,
				now,
			).pipe(withSweepStore("archiveIdleSessions")),
		renameSession: (sessionId, title) =>
			withSessionCommandServices(renameSession(sessionId, title)),
		markSessionSeen: (sessionId, upTo) =>
			withSessionCommandServices(markSessionSeen(sessionId, upTo)),
		markSessionRead: (sessionId) =>
			withSessionCommandServices(markSessionRead(sessionId)),
		markSessionUnread: (sessionId) =>
			withSessionCommandServices(markSessionUnread(sessionId)),
		setSessionSettled: (sessionId, options) =>
			triageLock
				.withPermits(1)(
					withSessionCommandServices(setSessionSettled(sessionId, options)),
				)
				.pipe(
					Effect.tap((changed) =>
						changed && options.settled
							? (config.requestWorktreeCleanup?.() ?? Effect.void)
							: Effect.void,
					),
				),
		setSessionArchived: (sessionId, options) =>
			triageLock.withPermits(1)(
				withSessionCommandServices(setSessionArchived(sessionId, options)),
			),
		restoreSessionForSend: (sessionId) =>
			triageLock.withPermits(1)(
				Effect.gen(function* () {
					// A sweep must see either the old state or the fully restored state.
					for (const operation of [
						setSessionArchived(sessionId, { archived: false, cause: "send" }),
						unsnoozeSession(sessionId),
						setSessionSettled(sessionId, { settled: false }),
					]) {
						yield* withSessionCommandServices(operation).pipe(
							Effect.catch((error) =>
								Effect.sync(() =>
									log.warn(
										`Failed to restore ${sessionId} on send: ${String(error)}`,
									),
								),
							),
						);
					}
				}),
			),
		setSessionAutoSettleDisabled: (sessionId, disabled) =>
			triageLock.withPermits(1)(
				withSessionCommandServices(
					setSessionAutoSettleDisabled(sessionId, disabled),
				),
			),
		setSessionJev: (sessionId, jev) =>
			triageLock.withPermits(1)(
				withSessionCommandServices(setSessionJev(sessionId, jev)),
			),
		setSessionDiffBase: (sessionId, base) =>
			triageLock.withPermits(1)(
				withSessionCommandServices(setSessionDiffBase(sessionId, base)),
			),
		setSessionPinned: (sessionId, pinned) =>
			triageLock.withPermits(1)(
				withSessionCommandServices(setSessionPinned(sessionId, pinned)),
			),
		snoozeSession: (sessionId, until) =>
			triageLock.withPermits(1)(
				withSessionCommandServices(snoozeSession(sessionId, until)),
			),
		unsnoozeSession: (sessionId) =>
			triageLock.withPermits(1)(
				withSessionCommandServices(unsnoozeSession(sessionId)),
			),
		holdSession: hold,
		getSessionParentMap,
	};
	return service;
});

/**
 * One delegating service per project. Each call builds the manager from the
 * project's parts as they are now, so it never holds a stale view.
 */
export const makeSessionManagers = (
	resolve: (
		projectId: string,
	) => Effect.Effect<
		Context.Context<
			Exclude<ProjectSessionManagerParts, SessionManagerServiceTag>
		>,
		SessionManagerError
	>,
): SessionManagers => {
	const services = new Map<string, SessionManagerService>();
	const project = (projectId: string) =>
		Effect.flatMap(managers.parts(projectId), (parts) =>
			Effect.provide(makeProjectSessionManager, parts),
		);
	const managers: SessionManagers = {
		parts: (projectId) =>
			Effect.map(resolve(projectId), (parts) =>
				Context.add(parts, SessionManagerServiceTag, managers),
			),
		forProject: (projectId) => {
			const existing = services.get(projectId);
			if (existing) return existing;
			const run = <A, E>(
				use: (service: SessionManagerService) => Effect.Effect<A, E>,
			) => Effect.flatMap(project(projectId), use);
			const service: SessionManagerService = {
				listSessions: (options) => run((s) => s.listSessions(options)),
				sessionExists: (id) => run((s) => s.sessionExists(id)),
				createSession: (title, options) =>
					run((s) => s.createSession(title, options)),
				deleteSession: (id, options) =>
					run((s) => s.deleteSession(id, options)),
				deleteArchivedSessions: (windowMs, now) =>
					run((s) => s.deleteArchivedSessions(windowMs, now)),
				settleIdleSessions: (idleWindowMs, now) =>
					run((s) => s.settleIdleSessions(idleWindowMs, now)),
				archiveIdleSessions: (idleWindowMs, now) =>
					run((s) => s.archiveIdleSessions(idleWindowMs, now)),
				renameSession: (id, title) => run((s) => s.renameSession(id, title)),
				markSessionRead: (id) => run((s) => s.markSessionRead(id)),
				markSessionSeen: (id, upTo) => run((s) => s.markSessionSeen(id, upTo)),
				setSessionSettled: (id, options) =>
					run((s) => s.setSessionSettled(id, options)),
				setSessionArchived: (id, options) =>
					run((s) => s.setSessionArchived(id, options)),
				restoreSessionForSend: (id) => run((s) => s.restoreSessionForSend(id)),
				setSessionAutoSettleDisabled: (id, disabled) =>
					run((s) => s.setSessionAutoSettleDisabled(id, disabled)),
				setSessionJev: (id, jev) => run((s) => s.setSessionJev(id, jev)),
				setSessionDiffBase: (id, base) =>
					run((s) => s.setSessionDiffBase(id, base)),
				setSessionPinned: (id, pinned) =>
					run((s) => s.setSessionPinned(id, pinned)),
				snoozeSession: (id, until) => run((s) => s.snoozeSession(id, until)),
				unsnoozeSession: (id) => run((s) => s.unsnoozeSession(id)),
				markSessionUnread: (id) => run((s) => s.markSessionUnread(id)),
				holdSession: (id) => run((s) => s.holdSession(id)),
				getSessionParentMap: (options) =>
					run((s) => s.getSessionParentMap(options)),
			};
			services.set(projectId, service);
			return service;
		},
	};
	return managers;
};

/** The daemon's session manager for the caller's project. */
export const projectSessionManager = Effect.map(
	Effect.all([SessionManagerServiceTag, ConfigTag]),
	([managers, config]) => managers.forProject(config.slug),
);
