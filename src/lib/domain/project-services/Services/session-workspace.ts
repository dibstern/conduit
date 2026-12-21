import { Context, Data, Effect, Exit, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Account } from "../../../contracts/account.js";
import {
	type SessionWorkspace as RecordedWorkspace,
	type SessionWorktreeOwnership,
	type WorkspaceIntent,
	WorkspaceIntentSchema,
	type WorkspaceMoveCause,
	type WorkspaceMoveError,
} from "../../../contracts/session-workspace.js";
import type { WorktreeBranchRenameError } from "../../../contracts/worktree.js";
import type { ConduitError } from "../../../errors.js";
import {
	type CommitAndSignal,
	type CommitAndSignalProject,
	makeCommitAndSignal,
	makeUnboundCommitAndSignal,
} from "../../../persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import {
	type ReadQueryEffectError,
	ReadQueryEffectTag,
} from "../../../persistence/effect/read-query-effect.js";
import {
	liveOwnership,
	readSessionWorktreeOwnershipSnapshot,
	UNFINISHED_WORKSPACE_INTENT_SQL,
} from "../../../persistence/effect/session-worktree-ownership.js";
import { canonicalEvent } from "../../../persistence/events.js";
import type { readWorkspaceFolders } from "../../../session/workspace-directories.js";
import type { SessionInfo } from "../../../shared-types.js";
import {
	OpenCodeInstancesTag,
	OpenCodeUnavailable,
} from "../../daemon/Services/opencode-instances-service.js";
import { OpenCodeSessionIds } from "../../daemon/Services/opencode-session-ids.js";
import * as WorkspacePreparation from "../../daemon/Services/workspace-preparation.js";
import type { LaunchStepReport } from "../../daemon/Services/worktree-service.js";
import { ConfigTag } from "./services.js";
import type {
	ApplySessionCommandOptions,
	SessionCommandError,
} from "./session-command.js";
import type { SessionEventBusTag } from "./session-event-bus.js";
import { SessionSetupTag } from "./session-setup.js";

/** The session was deleted while a folder lookup waited for its launch to be ready. */
export class SessionGone extends Data.TaggedError("SessionGone")<{
	readonly sessionId: string;
}> {
	override get message() {
		return `Session ${this.sessionId} was deleted before its folder was ready`;
	}
}

export interface SessionWorkspace {
	/** Resolve an existing workspace before a draft has a persisted session. */
	readonly preview: (
		account: Account,
		path: string,
		/** Required for daemon-owned previews before a session exists. */
		projectId?: string,
	) => Effect.Effect<
		RecordedWorkspace,
		WorkspaceMoveError | SessionCommandError
	>;
	readonly renameBranch: (
		sessionId: string,
		branchName: string,
	) => Effect.Effect<void, WorktreeBranchRenameError | SessionCommandError>;
	/** Serialize one session's turn preparation and workspace initialization in the caller's project. Not reentrant. */
	readonly withLaunch: <A, E, R>(
		sessionId: string,
		effect: Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E, R>;
	/** Exclude all session work for shared checkout cleanup or project-wide batches. Never nest with withLaunch. */
	readonly withProjectLaunch: <A, E, R>(
		effect: Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E, R>;
	/** Daemon registration removal retires its cached launch permit. */
	readonly forgetProject?: (projectId: string) => void;
	readonly get: (
		sessionId: string,
		/** Native directory before the session declares a stored workspace. */
		nativeDirectory?: string,
		/** Legacy hint; the service resolves the session's owning project. */
		mainFolder?: string,
	) => Effect.Effect<string, SessionCommandError>;
	readonly move: (
		sessionId: string,
		path: string,
		cause: WorkspaceMoveCause,
		origin?: RecordedWorkspace["origin"],
		projectFolder?: string,
		ownership?: readonly SessionWorktreeOwnership[],
	) => Effect.Effect<string, WorkspaceMoveError | SessionCommandError>;
	/** Copy a parent's recorded mapping and origin into a fork's launch event. */
	readonly inherit: (
		sessionId: string,
		parentSessionId: string,
		options?: Pick<ApplySessionCommandOptions, "project">,
	) => Effect.Effect<string, SessionCommandError>;
	/** Resolve and warm a target; projectFolder disambiguates folders sharing a checkout. */
	readonly resolve: (
		sessionId: string,
		path: string,
		cause: WorkspaceMoveCause,
		origin?: RecordedWorkspace["origin"],
		projectFolder?: string,
	) => Effect.Effect<
		ResolvedWorkspaceTarget,
		WorkspaceMoveError | SessionCommandError
	>;
	/** Re-read and record through the commit seam, optionally joining a caller's commit. */
	readonly record: (
		sessionId: string,
		target: ResolvedWorkspaceTarget,
		cause: WorkspaceMoveCause,
		options?: Pick<ApplySessionCommandOptions, "project">,
	) => Effect.Effect<string, WorkspaceMoveError | SessionCommandError>;
	/**
	 * A request's folders: the named session's Effective Folders, or the caller's
	 * project folders when it names none. A preparing session has no Effective
	 * Folders yet, so this waits until its launch is ready, and fails with
	 * SessionGone if the session is deleted first. A mapped worktree that is gone
	 * is closed here, under the launch permit, so callers must not hold it.
	 */
	readonly folders: (
		sessionId: string | undefined,
	) => Effect.Effect<
		Effect.Success<ReturnType<typeof readWorkspaceFolders>>,
		| ConduitError
		| SessionCommandError
		| SessionGone
		| ReadQueryEffectError
		| SqlError
		| Schema.SchemaError,
		ConfigTag | ReadQueryEffectTag | SessionEventBusTag
	>;
	/** A user move is pending until a matching startup or agent declaration acknowledges it. */
	readonly claudeWorktreeState: (sessionId: string) => Effect.Effect<
		{
			readonly enteredWorktree: boolean;
			readonly pendingUserMove: boolean;
			readonly directivePending: boolean;
			readonly userMoveSequence: number | undefined;
			readonly requestedPath: string;
			readonly workspaceMismatch: { readonly actualPath: string } | undefined;
		},
		SessionCommandError
	>;
}

export interface ResolvedWorkspaceTarget {
	readonly path: string;
	readonly projectFolder: string;
	readonly reset: boolean;
	readonly provider: string;
	readonly origin?: RecordedWorkspace["origin"];
	readonly ownership?: readonly SessionWorktreeOwnership[];
}

export class SessionWorkspaceTag extends Context.Service<
	SessionWorkspaceTag,
	SessionWorkspace
>()("SessionWorkspace") {}

/**
 * Passive reads never start an instance or extend its idle grace, and a launched session has
 * nothing to read before its first turn creates its native session.
 */
export const makeSessionOpenCodeClient = Effect.gen(function* () {
	const workspace = yield* SessionWorkspaceTag;
	const read = yield* ReadQueryEffectTag;
	const instances = yield* OpenCodeInstancesTag;
	const ids = yield* Effect.serviceOption(OpenCodeSessionIds);
	return (sessionId: string, instanceId?: string, directory?: string) =>
		Effect.gen(function* () {
			const row = yield* read.getSession(sessionId);
			const owner = instanceId ?? row?.provider;
			if (owner === undefined) return Option.none();
			if (ids._tag === "Some" && !(yield* ids.value.hasNative(sessionId)))
				return Option.none();
			const client = yield* instances.ifRunning(
				owner,
				row === undefined
					? (directory ?? null)
					: yield* workspace.get(sessionId, directory),
			);
			if (Option.isNone(client))
				return yield* new OpenCodeUnavailable({
					instanceId: owner,
					reason: "not-running",
					message: `OpenCode instance "${owner}" is not running`,
				});
			return client;
		});
});

/** Rename is offered while the session's own launch keeps a live claim: forks inherit its workspace, not its launch. */
export const withSessionWorktreeStatus = (
	session: SessionInfo,
	projectSlug: string,
) =>
	Effect.gen(function* () {
		const directories = Object.values(session.workspace?.worktrees ?? {});
		const snapshot =
			session.workspace?.origin === "conduit" &&
			directories.length > 0 &&
			session.launch?.branch !== undefined
				? yield* readSessionWorktreeOwnershipSnapshot(projectSlug, session.id)
				: undefined;
		return {
			...session,
			canRenameBranch:
				snapshot?._tag === "Owned" &&
				liveOwnership(snapshot.ownership, directories).length > 0,
		} satisfies SessionInfo;
	});

/** The folder a new session asks Workspace Preparation for. */
export type WorkspaceRequest =
	| { readonly kind: "existing"; readonly directory: string }
	/** `provider` is the session's account; Conduit's own folder is recorded for it unresolved. */
	| { readonly kind: "scratch"; readonly provider: string }
	| {
			readonly kind: "new-worktree";
			readonly worktree: {
				/** The project folder's local start branch. */
				readonly base?: string | undefined;
				readonly fromOrigin?: boolean | undefined;
			};
	  };

/** Carries the caller's refusal out of the ready commit, so the commit records nothing. */
class Refused extends Data.TaggedError("WorkspaceRefused") {}

const decodeIntent = Schema.decodeUnknownEffect(
	Schema.fromJsonString(WorkspaceIntentSchema),
);

/** Unfinished Workspace Intents, oldest first: one session's, or every project's. */
const unfinishedIntents = (sessionId?: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) => sql<{ session_id: string; project_id: string; intent: string }>`
			SELECT reserved.session_id, reserved.project_id,
				json_extract(reserved.data, '$.intent') AS intent
			FROM events reserved
			WHERE ${sessionId === undefined ? sql.literal("1") : sql`reserved.session_id = ${sessionId}`}
				AND ${sql.literal(UNFINISHED_WORKSPACE_INTENT_SQL)}
			ORDER BY reserved.sequence`,
	);

/** Undo each unfinished intent, then mark it undone; one that fails stays for the next start. */
const undoUnfinished = (commit: CommitAndSignal, sessionId?: string) =>
	unfinishedIntents(sessionId).pipe(
		Effect.flatMap((rows) =>
			Effect.forEach(
				rows,
				(row) =>
					decodeIntent(row.intent).pipe(
						Effect.flatMap(WorkspacePreparation.undo),
						Effect.andThen(
							commit(
								[
									canonicalEvent("session.workspace_undone", row.session_id, {
										sessionId: row.session_id,
									}),
								],
								{ projectId: row.project_id },
							),
						),
						Effect.catchCause((cause) =>
							Effect.logWarning(
								`Session ${row.session_id}'s Workspace Intent could not be undone`,
								cause,
							),
						),
					),
				{ discard: true },
			),
		),
		Effect.catchCause((cause) =>
			Effect.logWarning(
				"Unfinished Workspace Intents could not be read",
				cause,
			),
		),
	);

/** The request's Workspace Intent: everything it will claim, read before anything is written. */
const reserve = (
	sessionId: string,
	request: WorkspaceRequest,
	report?: LaunchStepReport,
) =>
	Effect.gen(function* () {
		const config = yield* ConfigTag;
		if (request.kind === "existing")
			return yield* WorkspacePreparation.reserveExisting(request.directory);
		if (request.kind === "scratch")
			return yield* WorkspacePreparation.reserveScratch(
				config.projectDir,
				sessionId,
			);
		return yield* WorkspacePreparation.reserveNewWorktree(
			{
				projectSlug: config.slug,
				sessionId,
				folders: [config.projectDir, ...(config.extraFolders ?? [])],
				base: request.worktree.base,
				fromOrigin: request.worktree.fromOrigin,
			},
			report,
		);
	});

/** What the ready commit records for a made intent; a new worktree's ownership goes on its first folder. */
const readyTargets = (
	sessionId: string,
	request: WorkspaceRequest,
	intent: Exclude<WorkspaceIntent, { readonly kind: "local" }>,
	ownership: readonly SessionWorktreeOwnership[],
) =>
	Effect.gen(function* () {
		const config = yield* ConfigTag;
		const workspace = yield* SessionWorkspaceTag;
		// Recorded, not resolved: the folder is Conduit's, so there is no Git to check.
		if (request.kind === "scratch")
			return [
				{
					path: intent.directory,
					projectFolder: config.projectDir,
					reset: false,
					provider: request.provider,
					origin: "existing",
				},
			] satisfies ReadonlyArray<ResolvedWorkspaceTarget>;
		if (intent.kind !== "new-worktree")
			return [yield* workspace.resolve(sessionId, intent.directory, "launch")];
		const targets = yield* Effect.forEach(
			Object.entries(intent.worktree.worktrees),
			([folder, path]) =>
				workspace.resolve(sessionId, path, "launch", "conduit", folder),
		);
		return targets.map((target, index) =>
			index === 0 ? { ...target, ownership } : target,
		);
	});

/**
 * Workspace Preparation: record the request's Workspace Intent before anything outside the store
 * is touched, make it, start a new worktree's setup, then one ready commit records the workspace
 * and runs `onReady` inside it. True once that commit lands; `onReady` returning false records
 * nothing. Refusal, failure or interruption undoes the intent, and after a crash startup recovery
 * does. Only the two commits take the session's launch lock, so a cancel can still stop Git.
 */
export const provision = <E, R>(
	sessionId: string,
	request: WorkspaceRequest,
	onReady: (project: CommitAndSignalProject) => Effect.Effect<boolean, E, R>,
	report?: LaunchStepReport,
) =>
	Effect.gen(function* () {
		const eventStore = yield* EventStoreEffectTag;
		const workspace = yield* SessionWorkspaceTag;
		const commit = yield* makeCommitAndSignal;
		const prepare = Effect.gen(function* () {
			const intent = yield* reserve(sessionId, request, report);
			yield* workspace.withLaunch(
				sessionId,
				commit.write((project) =>
					eventStore
						.appendBatch([
							canonicalEvent("session.workspace_reserved", sessionId, {
								sessionId,
								intent,
							}),
						])
						.pipe(Effect.flatMap(project)),
				),
			);
			const targets = yield* readyTargets(
				sessionId,
				request,
				intent,
				yield* WorkspacePreparation.materialize(intent, report),
			);
			// Its gate stands before the ready commit wakes the drain, so the first turn waits for it.
			const setup = yield* Effect.serviceOption(SessionSetupTag);
			if (intent.kind === "new-worktree" && Option.isSome(setup))
				yield* setup.value.start(sessionId, intent.directory);
			yield* workspace.withLaunch(
				sessionId,
				commit.write((project) =>
					Effect.gen(function* () {
						yield* Effect.forEach(
							targets,
							(target) =>
								workspace.record(sessionId, target, "launch", { project }),
							{ discard: true },
						);
						if (!(yield* onReady(project))) return yield* new Refused();
					}),
				),
			);
			return true;
		});
		return yield* prepare.pipe(
			Effect.catchTag("WorkspaceRefused", () => Effect.succeed(false)),
			Effect.onExit((exit) =>
				Exit.isSuccess(exit) && exit.value
					? Effect.void
					: undoUnfinished(commit, sessionId),
			),
		);
	});

/** The checkouts a session's unfinished Workspace Intents name, for its deletion's cleanup to find. */
export const unfinishedWorktreePaths = (sessionId: string) =>
	unfinishedIntents(sessionId).pipe(
		Effect.flatMap((rows) =>
			Effect.forEach(rows, (row) => decodeIntent(row.intent)),
		),
		Effect.map((intents) =>
			intents.flatMap((intent) =>
				intent.kind === "new-worktree"
					? intent.worktree.checkouts.map(({ path }) => path)
					: [],
			),
		),
	);

/**
 * At startup, before any launch can start: undoes every Workspace Intent a crash left
 * unfinished, in every project. Session Launch's recovery ends their sessions, in either order.
 */
export const SessionWorkspaceRecoveryLive = Layer.effectDiscard(
	Effect.flatMap(makeUnboundCommitAndSignal, (commit) =>
		undoUnfinished(commit),
	),
);
