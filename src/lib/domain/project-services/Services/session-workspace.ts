import { lstat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { Context, Data, Effect, Exit, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Account } from "../../../contracts/account.js";
import {
	type SessionWorkspace as RecordedWorkspace,
	SessionWorkspaceSchema,
	type SessionWorktreeOwnership,
	type WorkspaceIntent,
	WorkspaceIntentSchema,
	type WorkspaceMoveCause,
	type WorkspaceMoveError,
} from "../../../contracts/session-workspace.js";
import {
	type WorkspaceMissing,
	type WorktreeBranchRenameError,
	WorktreeRecoveryError,
} from "../../../contracts/worktree.js";
import { ConduitError } from "../../../errors.js";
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
import { readPublishedWorkspaceMissing } from "../../../persistence/effect/session-git-publication.js";
import {
	recordedOwnershipForFolder,
	UNFINISHED_WORKSPACE_INTENT_SQL,
} from "../../../persistence/effect/session-worktree-ownership.js";
import { canonicalEvent } from "../../../persistence/events.js";
import { labelProjectFolders } from "../../../project-folders.js";
import {
	effectiveWorkingDirectory,
	workspacePlacement,
} from "../../../session/session-workspace.js";
import type { readWorkspaceFolders } from "../../../session/workspace-directories.js";
import type { SessionInfo } from "../../../shared-types.js";
import {
	OpenCodeInstancesTag,
	OpenCodeUnavailable,
} from "../../daemon/Services/opencode-instances-service.js";
import { OpenCodeSessionIds } from "../../daemon/Services/opencode-session-ids.js";
import { SessionGit } from "../../daemon/Services/session-git.js";
import * as WorkspacePreparation from "../../daemon/Services/workspace-preparation.js";
import {
	type LaunchStepReport,
	WorktreeServiceTag,
} from "../../daemon/Services/worktree-service.js";
import { ConfigTag } from "./services.js";
import type {
	ApplySessionCommandOptions,
	SessionCommandError,
} from "./session-command.js";
import type { SessionEventBusTag } from "./session-event-bus.js";
import { SessionSetupTag } from "./session-setup.js";
import { readSessionWorktreeOwnership } from "./session-worktree-deletion.js";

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
	 * A request's folders, read without a launch permit: the named session's
	 * Effective Folders, or the caller's project folders when it names none.
	 * A preparing session has no Effective Folders yet, so this waits until its
	 * launch is ready, and fails with SessionGone if the session is deleted first.
	 */
	readonly folders: (
		sessionId: string | undefined,
	) => Effect.Effect<
		Effect.Success<ReturnType<typeof readWorkspaceFolders>>,
		| ConduitError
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

// Snapshot-only callers have no event store; Git registration remains sufficient
// for them. Recovery uses only recorded ownership, never legacy branch inference.
const readRecordedWorktreeOwnership = (
	sessionId: string,
	projectSlug: string,
) =>
	Effect.gen(function* () {
		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		if (sql._tag === "None") return [];
		return yield* readSessionWorktreeOwnership(
			sessionId,
			false,
			projectSlug,
		).pipe(Effect.provideService(SqlClient.SqlClient, sql.value));
	});

export const recreateSessionWorktrees = (sessionId: string) =>
	Effect.gen(function* () {
		const config = yield* ConfigTag;
		const workspace = yield* SessionWorkspaceTag;
		const worktrees = yield* WorktreeServiceTag;
		const read = yield* ReadQueryEffectTag;
		const result = yield* workspace.withLaunch(
			sessionId,
			Effect.gen(function* () {
				const row = yield* read.getSession(sessionId);
				if (!row)
					return yield* Effect.fail(
						new ConduitError(`Session ${sessionId} not found`, {
							code: "SESSION_NOT_FOUND",
						}),
					);
				const state =
					row.workspace == null
						? null
						: yield* Schema.decodeUnknownEffect(
								Schema.fromJsonString(SessionWorkspaceSchema),
							)(row.workspace);
				const directory = effectiveWorkingDirectory(
					config.projectDir,
					workspacePlacement({ workspace: state }),
				);
				const folders =
					state?.origin === "conduit" ? Object.entries(state.worktrees) : [];
				if (folders.length === 0)
					return yield* new WorktreeRecoveryError({
						path: directory,
						reason: "not-owned",
						message:
							"Could not recreate worktree: the session has no Conduit-owned worktree.",
					});
				const ownership = yield* readRecordedWorktreeOwnership(
					sessionId,
					config.slug,
				);
				yield* worktrees.recreateAll(
					folders.map(([path, directory]) => {
						const recordedBranch = recordedOwnershipForFolder(
							ownership,
							path,
							directory,
						)?.branchName;
						return {
							folder: { path, projectSlug: config.slug, sessionId },
							directory,
							...(recordedBranch ? { recordedBranch } : {}),
						};
					}),
				);
				return { directory };
			}),
		);
		const git = yield* Effect.serviceOption(SessionGit);
		if (git._tag === "Some") yield* git.value.invalidate({ sessionId });
		return result;
	});

/** Enrich canonical workspace state with current filesystem/Git availability. */
export const inspectSessionWorktree = (
	session: Pick<SessionInfo, "id" | "workspace">,
	project: {
		readonly projectDir: string;
		readonly slug: string;
		readonly extraFolders?: readonly string[];
	},
	/** Directory publication can inspect just its own Project Folder. */
	onlyFolder?: string,
): Effect.Effect<WorkspaceMissing | undefined> =>
	Effect.gen(function* () {
		if (session.workspace?.origin !== "conduit") return undefined;
		const allEntries = Object.entries(session.workspace.worktrees);
		const entries = allEntries.filter(
			([folder]) => onlyFolder === undefined || folder === onlyFolder,
		);
		const service = yield* Effect.serviceOption(WorktreeServiceTag);
		const ownership = yield* Effect.cached(
			readRecordedWorktreeOwnership(session.id, project.slug).pipe(
				Effect.orElseSucceed(() => []),
			),
		);
		const missing = (yield* Effect.forEach(entries, ([folder, directory]) =>
			Effect.gen(function* () {
				// List reads inspect every session. A real checkout with a `.git`
				// file needs no Git call; symlinks and unusable paths are inspected.
				const present = yield* Effect.tryPromise(
					async () =>
						(await lstat(directory)).isDirectory() &&
						(await lstat(join(directory, ".git"))).isFile(),
				).pipe(Effect.orElseSucceed(() => false));
				if (present) return [];
				const recorded = yield* ownership;
				const checkoutRoot = recorded.find(
					({ path }) =>
						resolve(directory) === resolve(path) ||
						resolve(directory).startsWith(`${resolve(path)}${sep}`),
				)?.path;
				if (checkoutRoot && checkoutRoot !== directory) {
					const healthy = yield* Effect.tryPromise(
						async () =>
							(await lstat(directory)).isDirectory() &&
							(await lstat(checkoutRoot)).isDirectory() &&
							(await lstat(join(checkoutRoot, ".git"))).isFile(),
					).pipe(Effect.orElseSucceed(() => false));
					if (healthy) return [];
				}
				const state: WorkspaceMissing | undefined =
					service._tag === "None"
						? { path: directory, canRecreate: false, reason: "git-failed" }
						: yield* service.value
								.inspectMissing(
									{
										path: folder,
										projectSlug: project.slug,
										sessionId: session.id,
									},
									directory,
									allEntries.map(([folder]) => folder),
									recordedOwnershipForFolder(recorded, folder, directory)
										?.branchName,
								)
								.pipe(
									Effect.catch((error) =>
										Effect.succeed({
											path: directory,
											canRecreate: false,
											reason:
												error.reason === "not-owned"
													? ("not-owned" as const)
													: ("git-failed" as const),
										}),
									),
								);
				return state ? [{ folder, ...state }] : [];
			}),
		)).flat();
		const first = missing[0];
		if (!first) return undefined;
		const { folder: _folder, ...state } = first;
		const reason = missing.find((entry) => !entry.canRecreate)?.reason;
		return {
			...state,
			canRecreate: missing.every((entry) => entry.canRecreate),
			...(reason ? { reason } : {}),
			...(entries.length > 1 || project.extraFolders?.length
				? { folders: missing }
				: {}),
		};
	});

export const withSessionWorktreeStatus = (
	session: SessionInfo,
	project: {
		readonly projectDir: string;
		readonly slug: string;
		readonly extraFolders?: readonly string[];
	},
) =>
	Effect.gen(function* () {
		const workspaceMissing = yield* readPublishedWorkspaceMissing(session.id, [
			project.projectDir,
			...(project.extraFolders ?? []),
		]).pipe(Effect.orElseSucceed(() => undefined));
		// Only the session's own launch owns branches: forks inherit its workspace, not its launch.
		const base = {
			...session,
			workspaceMissing,
			canRenameBranch:
				session.workspace?.origin === "conduit" &&
				Object.keys(session.workspace.worktrees).length > 0 &&
				session.launch?.branch !== undefined,
		};
		if (!workspaceMissing) return base satisfies SessionInfo;
		if (!workspaceMissing.folders)
			return { ...base, git: undefined } satisfies SessionInfo;
		const roots = [
			...new Set([
				project.projectDir,
				...(project.extraFolders ?? []),
				...Object.keys(session.workspace?.worktrees ?? {}),
			]),
		];
		const folders = labelProjectFolders(roots).flatMap(({ root, label }) => {
			if (workspaceMissing.folders?.some(({ folder }) => folder === root))
				return [{ root, label, missing: true }];
			const status = session.git?.folders?.find(
				(folder) => folder.root === root,
			);
			return status ? [status] : [];
		});
		const { folders: _folders, ...primary } = session.git ?? {};
		const primaryMissing = workspaceMissing.folders.some(
			({ path }) =>
				path ===
				effectiveWorkingDirectory(
					project.projectDir,
					workspacePlacement(session),
				),
		);
		return {
			...base,
			git: { ...(!primaryMissing ? primary : {}), folders },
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
