// Session Launch: a session from the send that starts it to ready. It chooses the session id and
// composes each module's own write into the launch's commit: the session command its creation,
// the draft its promotion, the inbox its first message's admission. A new worktree launch is
// then preparing until a second commit records its workspace and readiness, or its ending
// deletes it and hands the draft back. It never touches providers.

import { Effect, Fiber, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Account } from "../../../contracts/account.js";
import {
	PROVIDER_DRIVERS,
	PROVIDER_SESSION_CAPABILITIES,
} from "../../../contracts/provider-instance.js";
import {
	WorkspaceIntentSchema,
	WorkspaceMoveError,
} from "../../../contracts/session-workspace.js";
import * as Failure from "../../../effect/failure-classification.js";
import { formatErrorDetail } from "../../../errors.js";
import { sessionInputRequest } from "../../../handlers/prompt.js";
import {
	type CommitAndSignalProject,
	makeCommitAndSignal,
} from "../../../persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import { canonicalEvent } from "../../../persistence/events.js";
import type { TurnSettings } from "../../../provider/turn-settings.js";
import type { ProviderCall } from "../../../provider/types.js";
import type { SessionPermissionMode } from "../../../shared-types.js";
import { publishSessionCreated } from "../../daemon/Services/daemon-pubsub.js";
import { OwnerScopes } from "../../daemon/Services/owner-scopes.js";
import { SessionActivityTag } from "../../daemon/Services/session-activity.js";
import * as WorkspacePreparation from "../../daemon/Services/workspace-preparation.js";
import type { LaunchStepReport } from "../../daemon/Services/worktree-service.js";
import { DraftPreWarmTag } from "./draft-prewarm.js";
import { InputDraftsTag } from "./input-drafts.js";
import { ConfigTag } from "./services.js";
import {
	applySessionCommand,
	normalizeSessionTitle,
} from "./session-command.js";
import { inputSessionId, SessionInboxTag } from "./session-inbox.js";
import { SessionManagerError } from "./session-manager-error.js";
import {
	createLocalSessionId,
	projectSessionManager,
} from "./session-manager-service.js";
import { clearSession, setPermissionMode } from "./session-overrides-state.js";
import { SessionSetupTag } from "./session-setup.js";
import {
	type ResolvedWorkspaceTarget,
	SessionWorkspaceTag,
} from "./session-workspace.js";

/** A send from a draft into a new session. */
interface LaunchPlanBase {
	/** The browser that sent it. */
	readonly originId: string;
	readonly title?: string;
	readonly account: Account;
	readonly pick: TurnSettings;
	readonly permissionMode: SessionPermissionMode;
	readonly draft: {
		readonly id: string;
		/** The composer's text when sent; the promotion tells the draft's other composers. */
		readonly text: string;
		/** The draft's launch settings: a session prewarmed with the same key is adopted. */
		readonly launchKey?: string;
		/** Ends an adopted prewarmed session's runner if the launch fails. */
		readonly prewarmCall?: Omit<ProviderCall, "sessionId">;
	};
	readonly firstMessage?: {
		/** A retry with the same id returns the session it already started. */
		readonly inputId: string;
		readonly text: string;
		/** The composer text before command and reference expansion. */
		readonly draftText?: string | undefined;
		readonly attachmentIds?: readonly string[] | undefined;
	};
}

/** A session in the project folder itself, ready in its first commit. */
export interface LocalLaunchPlan extends LaunchPlanBase {
	readonly kind: "local";
}

/** A session in a new worktree of every project folder, preparing until Git is done. */
export interface NewWorktreeLaunchPlan extends LaunchPlanBase {
	readonly kind: "new-worktree";
	readonly worktree: {
		/** The project folder's local start branch. */
		readonly base?: string | undefined;
		readonly fromOrigin?: boolean | undefined;
	};
}

export type LaunchPlan = LocalLaunchPlan | NewWorktreeLaunchPlan;

/**
 * Launch a session: its first commit holds the session with its launch, the first message's
 * admission and the draft's promotion; a local launch's also holds its ready mark. A draft
 * already sent is refused there, so nothing is recorded. Runs to completion whether or not the
 * caller waits; a new worktree's preparation runs on after it returns.
 */
export const launch = (plan: LaunchPlan) =>
	Effect.forkDetach(launchSession(plan)).pipe(Effect.flatMap(Fiber.join));

const launchSession = (plan: LaunchPlan) =>
	Effect.gen(function* () {
		const driver = PROVIDER_DRIVERS[plan.account.driver];
		if (!driver.usesLocalSessions && !driver.runsOpenCodeServer)
			return yield* new SessionManagerError({
				operation: "createSession",
				cause: `Driver "${plan.account.driver}" does not support session creation`,
			});
		if (
			plan.kind === "new-worktree" &&
			!PROVIDER_SESSION_CAPABILITIES[plan.account.driver].supportsNewWorktree
		)
			return yield* new WorkspaceMoveError({
				path: (yield* ConfigTag).projectDir,
				reason: "unsupported-provider",
			});
		const commit = yield* makeCommitAndSignal;
		const { sessionId, discardReserved } = yield* reserveSession(plan);
		const launched = yield* commit
			.write(writeLaunch(plan, sessionId))
			.pipe(
				Effect.onError(() =>
					Effect.andThen(clearSession(sessionId), discardReserved),
				),
			);
		if (launched.published === undefined) {
			yield* discardReserved;
			return { sessionId: launched.sessionId };
		}
		// Every client sees the draft promoted before its launch can end and hand it back.
		yield* publishSessionCreated(sessionId).pipe(
			Effect.andThen(launched.published),
			Effect.ensuring(
				plan.kind === "new-worktree"
					? forkPreparation(plan, sessionId)
					: Effect.void,
			),
		);
		return { sessionId };
	}).pipe(Effect.withSpan("session.launch"));

/** The draft's prewarmed session when its launch settings match, else a new id. */
const reserveSession = (plan: LaunchPlan) =>
	Effect.gen(function* () {
		const { draft } = plan;
		const prewarm = yield* Effect.serviceOption(DraftPreWarmTag);
		// A mismatched or missing key discards the reservation instead of adopting it. A prewarmed
		// session runs in the project folder, so a new worktree's launch never adopts one.
		const reserved = Option.isSome(prewarm)
			? yield* prewarm.value.take(
					plan.originId,
					draft.id,
					plan.kind === "local" ? draft.launchKey : undefined,
				)
			: undefined;
		return reserved === undefined || Option.isNone(prewarm)
			? { sessionId: createLocalSessionId(), discardReserved: Effect.void }
			: {
					sessionId: reserved,
					discardReserved: prewarm.value.discardSession(
						reserved,
						draft.prewarmCall && { ...draft.prewarmCall, sessionId: reserved },
					),
				};
	});

/**
 * The launch's commit. A first message already admitted returns the session it reached and
 * writes nothing; otherwise each module joins its own write and returns its publication.
 */
const writeLaunch =
	(plan: LaunchPlan, sessionId: string) => (project: CommitAndSignalProject) =>
		Effect.gen(function* () {
			const { account, draft, firstMessage } = plan;
			const known =
				firstMessage && (yield* inputSessionId(firstMessage.inputId));
			if (known) return { sessionId: known, published: undefined };
			const config = yield* ConfigTag;
			const eventStore = yield* EventStoreEffectTag;
			const drafts = yield* InputDraftsTag;
			const opencode = PROVIDER_DRIVERS[account.driver].runsOpenCodeServer;
			const local = plan.kind === "local";
			const now = Date.now();
			yield* applySessionCommand(
				{
					type: "session.created",
					data: {
						sessionId,
						title: normalizeSessionTitle(plan.title),
						provider: account.id,
						permissionMode: plan.permissionMode,
						launch: { kind: plan.kind, startedAt: now },
						...(opencode && { driver: account.driver }),
					},
				},
				{
					project,
					pick: plan.pick,
					upstreamAdapter: null,
					// An OpenCode session's first turn creates its native session here.
					...(opencode && local && { nativeDirectory: config.projectDir }),
				},
			);
			if (local)
				yield* project(
					yield* eventStore.appendBatch([
						canonicalEvent("session.launch_ready", sessionId, {
							sessionId,
							readyAt: now,
						}),
					]),
				);
			yield* setPermissionMode(sessionId, plan.permissionMode);
			const promoted = yield* drafts.promote(
				{ draft: draft.id },
				sessionId,
				draft.text,
				{ project },
			);
			const admitted = yield* admitFirstMessage(plan, sessionId, project);
			return { sessionId, published: Effect.andThen(promoted, admitted) };
		});

/** The first message's admission, joined to the launch's commit. */
const admitFirstMessage = (
	{ originId, firstMessage }: LaunchPlan,
	sessionId: string,
	project: CommitAndSignalProject,
) =>
	Effect.gen(function* () {
		if (!firstMessage) return Effect.void;
		const inbox = yield* SessionInboxTag;
		return yield* inbox.admit(
			{
				clientId: originId,
				sessionId,
				inputId: firstMessage.inputId,
				delivery: "queue",
				draft: {
					key: { session: sessionId },
					text: firstMessage.draftText ?? firstMessage.text,
					attachmentIds: firstMessage.attachmentIds ?? [],
				},
				request: yield* sessionInputRequest(sessionId, firstMessage.text),
			},
			{ project },
		);
	});

const isPreparing = (sessionId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) => sql`SELECT 1 FROM sessions WHERE id = ${sessionId}
			AND launch_started_at IS NOT NULL AND launch_ready_at IS NULL`,
	).pipe(Effect.map((rows) => rows.length > 0));

/**
 * Prepare in the session's owner scope: deleting the session or closing its project interrupts
 * the preparation and leaves the row preparing, for an ending to finish.
 */
const forkPreparation = (plan: NewWorktreeLaunchPlan, sessionId: string) =>
	Effect.gen(function* () {
		const prepared = prepare(plan, sessionId).pipe(
			Effect.catchCause((cause) =>
				Failure.isInterruptedOnly(cause)
					? Effect.void
					: // Its own fiber: the ending's delete closes the scope this one runs in. Under the
						// session's launch lock, so a user delete's cancel either ends it first or finds it ended.
						Effect.asVoid(
							Effect.forkDetach(
								Effect.gen(function* () {
									const workspace = yield* SessionWorkspaceTag;
									yield* workspace.withLaunch(
										sessionId,
										endLaunch(
											sessionId,
											formatErrorDetail(Failure.squashCause(cause)),
										),
									);
								}).pipe(
									Effect.catchCause((ending) =>
										Effect.logError(
											`Launch ${sessionId} could not end`,
											ending,
										),
									),
								),
							),
						),
			),
		);
		const run = Effect.provide(
			prepared,
			yield* Effect.context<Effect.Services<typeof prepared>>(),
		);
		const owners = yield* Effect.serviceOption(OwnerScopes);
		if (Option.isNone(owners)) {
			yield* Effect.forkDetach(run);
			return;
		}
		yield* owners.value.sessionScope(sessionId).pipe(
			Effect.flatMap((scope) =>
				scope.acquire<unknown, never, never>(
					Effect.forkScoped(Effect.interruptible(run), {
						uninterruptible: "inherit",
					}),
				),
			),
			// Closed: the session is gone before its preparation reserved anything.
			Effect.catchTag("OwnerScopeClosedError", () => Effect.void),
			Effect.catch((error) =>
				Effect.logWarning(
					"Launch prepares without a session owner",
					error,
				).pipe(Effect.andThen(Effect.forkDetach(run))),
			),
		);
	}).pipe(Effect.asVoid);

/** Prepare with its Git steps on the session's row until preparation ends, however it ends. */
const prepare = (plan: NewWorktreeLaunchPlan, sessionId: string) =>
	Effect.acquireUseRelease(
		launchSteps(sessionId),
		(steps) => prepareWorktree(plan, sessionId, steps.report),
		(steps) => steps.clear,
	).pipe(Effect.withSpan("session.launch.prepare"));

/**
 * Record the reserved worktrees before Git writes anything, so any ending can undo them; create
 * them; start setup; then one commit, admitted only while the session is still preparing, records the
 * workspace and readiness. The inbox hands its held first message off on that commit's advance.
 */
const prepareWorktree = (
	plan: NewWorktreeLaunchPlan,
	sessionId: string,
	report: LaunchStepReport | undefined,
) =>
	Effect.gen(function* () {
		const config = yield* ConfigTag;
		const eventStore = yield* EventStoreEffectTag;
		const workspace = yield* SessionWorkspaceTag;
		const commit = yield* makeCommitAndSignal;
		const intent = yield* WorkspacePreparation.reserveNewWorktree(
			{
				projectSlug: config.slug,
				sessionId,
				folders: [config.projectDir, ...(config.extraFolders ?? [])],
				base: plan.worktree.base,
				fromOrigin: plan.worktree.fromOrigin,
			},
			report,
		);
		yield* commit.write((project) =>
			eventStore
				.appendBatch([
					canonicalEvent("session.launch_reserved", sessionId, {
						sessionId,
						intent,
					}),
				])
				.pipe(Effect.flatMap(project)),
		);
		const ownership = yield* WorkspacePreparation.materialize(intent, report);
		const targets = yield* Effect.forEach(
			Object.entries(intent.worktree.worktrees),
			([folder, path]) =>
				workspace.resolve(sessionId, path, "launch", "conduit", folder),
		);
		const recorded = targets.map((target, index) =>
			index === 0 ? { ...target, ownership } : target,
		);
		// Its gate stands before the ready commit wakes the drain, so the first turn waits for it.
		const setup = yield* Effect.serviceOption(SessionSetupTag);
		if (Option.isSome(setup))
			yield* setup.value.start(sessionId, intent.directory);
		const ready = yield* workspace.withLaunch(
			sessionId,
			commit.write((project) => commitReady(sessionId, recorded, project)),
		);
		// Deleted while Git ran by a delete that did not stop it: nothing else owns the worktrees.
		if (!ready) return yield* WorkspacePreparation.undo(intent);
	});

/**
 * A preparing launch's Git steps, a Sidebar Overlay held in memory: a step that moved re-sends
 * the session's row, and clearing them re-sends it once more.
 */
const launchSteps = (sessionId: string) =>
	Effect.gen(function* () {
		const activity = Option.getOrUndefined(
			yield* Effect.serviceOption(SessionActivityTag),
		);
		const commit = yield* makeCommitAndSignal;
		const resend = (moved: boolean | undefined) =>
			moved
				? commit
						.write((_project, _stamp, overlay) => overlay([sessionId]))
						.pipe(
							Effect.catch((cause) =>
								Effect.logWarning(
									"Could not show the launch's Git steps",
									cause,
								),
							),
						)
				: Effect.void;
		const report: LaunchStepReport | undefined =
			activity &&
			((step, update) =>
				Effect.suspend(() =>
					resend(activity.launches.report(sessionId, step, update, Date.now())),
				));
		return {
			report,
			clear: Effect.suspend(() => resend(activity?.launches.drop(sessionId))),
		};
	});

/** The ready commit's writes, made only while the session is still preparing. */
const commitReady = (
	sessionId: string,
	targets: ReadonlyArray<ResolvedWorkspaceTarget>,
	project: CommitAndSignalProject,
) =>
	Effect.gen(function* () {
		if (!(yield* isPreparing(sessionId))) return false;
		const workspace = yield* SessionWorkspaceTag;
		const eventStore = yield* EventStoreEffectTag;
		yield* Effect.forEach(
			targets,
			(target) => workspace.record(sessionId, target, "launch", { project }),
			{ discard: true },
		);
		yield* project(
			yield* eventStore.appendBatch([
				canonicalEvent("session.launch_ready", sessionId, {
					sessionId,
					readyAt: Date.now(),
				}),
			]),
		);
		return true;
	});

const decodeIntent = Schema.decodeUnknownEffect(
	Schema.fromJsonString(WorkspaceIntentSchema),
);

/**
 * Delete is cancel: stop a preparing session's launch, then end it as the user's delete, its draft
 * discarded with it. False when the session is not preparing, so the delete is an ordinary one.
 * Run it under the project's launch lock, so neither the ready commit nor a failure's ending can
 * land between the two. Uninterruptible: a delete whose caller leaves still ends what it stopped.
 */
export const cancelLaunch = (sessionId: string) =>
	Effect.gen(function* () {
		if (!(yield* isPreparing(sessionId))) return false;
		const owners = yield* Effect.serviceOption(OwnerScopes);
		if (Option.isSome(owners))
			yield* owners.value
				.close({ kind: "session", sessionId }, "remove")
				.pipe(
					Effect.catch((error) =>
						Effect.logWarning(`Launch ${sessionId} did not stop`, error),
					),
				);
		yield* endLaunch(sessionId);
		return true;
	}).pipe(Effect.uninterruptible);

/** Undo the worktrees a launch reserved; the paths of any it could not remove. */
const undoReserved = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [reserved] = yield* sql<{ intent: string }>`
			SELECT json_extract(data, '$.intent') AS intent FROM events
			WHERE session_id = ${sessionId} AND type = 'session.launch_reserved'
			ORDER BY sequence DESC LIMIT 1`;
		const intent = reserved && (yield* decodeIntent(reserved.intent));
		if (intent?.kind !== "new-worktree") return [];
		return yield* WorkspacePreparation.undo(intent).pipe(
			Effect.as([]),
			Effect.catch((cause) =>
				Effect.logWarning(
					`Launch ${sessionId} left worktrees it could not undo`,
					cause,
				).pipe(Effect.as(intent.worktree.checkouts.map(({ path }) => path))),
			),
		);
	});

/**
 * End a preparing launch that will not become ready: undo its recorded worktrees, then one
 * commit, admitted only while the session is still preparing, deletes it. A failed launch hands
 * its draft and queued inputs back with `error`; without one the user deleted it, and they go
 * with the session. Undo runs first, so a crash between the two leaves the row preparing for the
 * next ending; an undo that fails hands its paths to the delete's cleanup. Callers must not race
 * a live preparation: its own failure, recovery after it, or a cancel that stopped it. A commit
 * that fails is the caller's to report.
 */
export const endLaunch = (sessionId: string, error?: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		if (!(yield* isPreparing(sessionId))) return;
		const drafts = yield* InputDraftsTag;
		const inbox = yield* SessionInboxTag;
		const leftoverPaths = yield* undoReserved(sessionId);
		// Only this ending unpromotes the draft, so it is still the one the commit hands back.
		const [draft] =
			error === undefined
				? []
				: (yield* sql<{ draft_key: string }>`
						SELECT draft_key FROM input_drafts
						WHERE kind = 'draft' AND promoted_session_id = ${sessionId}`).map(
						({ draft_key }) => ({ draft_key, error }),
					);
		// Set by the commit that admits the delete; published once it has committed.
		let handedBack: Effect.Effect<void> = Effect.void;
		const manager = yield* projectSessionManager;
		yield* manager.deleteSession(sessionId, {
			cause: error === undefined ? "user" : "launch-failed",
			ending: {
				leftoverPaths,
				...(draft && { returnedTo: draft.draft_key }),
				admit: (project) =>
					Effect.gen(function* () {
						if (!(yield* isPreparing(sessionId))) return false;
						if (!draft) return true;
						// Unpromoted first: the delete removes drafts still promoted to the session.
						const unpromoted = yield* drafts.unpromote(
							draft.draft_key,
							sessionId,
							draft.error,
							{ project },
						);
						const returned = yield* inbox.returnQueued(
							sessionId,
							{ draft: draft.draft_key },
							{ project },
						);
						handedBack = Effect.andThen(unpromoted, returned);
						return true;
					}).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			},
		});
		yield* handedBack;
	}).pipe(Effect.withSpan("session.launch.end"));
