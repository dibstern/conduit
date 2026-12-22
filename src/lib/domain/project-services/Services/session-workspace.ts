import { lstat } from "node:fs/promises";
import {
	type Cause,
	Context,
	Data,
	Effect,
	Exit,
	Layer,
	Option,
	Schema,
} from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Account } from "../../../contracts/account.js";
import { PROVIDER_SESSION_CAPABILITIES } from "../../../contracts/provider-instance.js";
import {
	type NewWorktree,
	type NewWorktreeFailure,
	type SessionWorkspace as RecordedWorkspace,
	type SessionWorktreeOwnership,
	type WorkspaceIntent,
	WorkspaceIntentSchema,
	type WorkspaceMoveCause,
	type WorkspaceMoveError,
} from "../../../contracts/session-workspace.js";
import {
	type WorktreeBranchRenameError,
	WorktreeCreationError,
} from "../../../contracts/worktree.js";
import * as Failure from "../../../effect/failure-classification.js";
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
import { admits, decodeNewWorktree } from "../../../session/new-worktree.js";
import type { readWorkspaceFolders } from "../../../session/workspace-directories.js";
import type { SessionInfo } from "../../../shared-types.js";
import { AccountDirectory } from "../../daemon/Services/account-directory.js";
import {
	OpenCodeInstancesTag,
	OpenCodeUnavailable,
} from "../../daemon/Services/opencode-instances-service.js";
import { OpenCodeSessionIds } from "../../daemon/Services/opencode-session-ids.js";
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
			/** A closed session's New worktree, not its launch: its closed folders and the checkouts they had. */
			readonly closed?: {
				readonly folders: readonly string[];
				readonly claims: readonly SessionWorktreeOwnership[];
			};
	  };

/** The move a request's ready commit records. */
const moveCause = (request: WorkspaceRequest) =>
	request.kind === "new-worktree" && request.closed
		? ("new-worktree" as const)
		: ("launch" as const);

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
				folders: [config.projectDir, ...(config.extraFolders ?? [])].filter(
					(folder) => request.closed?.folders.includes(folder) ?? true,
				),
				base: request.worktree.base,
				fromOrigin: request.worktree.fromOrigin,
				claims: request.closed?.claims,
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
				workspace.resolve(
					sessionId,
					path,
					moveCause(request),
					"conduit",
					folder,
				),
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
	options: {
		readonly report?: LaunchStepReport | undefined;
		/** Asked inside each commit before it writes; false records nothing, like `onReady`. */
		readonly admit?: (
			fact: "reserved" | "moved",
		) => Effect.Effect<boolean, E, R>;
	} = {},
) =>
	Effect.gen(function* () {
		const { report, admit = () => Effect.succeed(true) } = options;
		const eventStore = yield* EventStoreEffectTag;
		const workspace = yield* SessionWorkspaceTag;
		const commit = yield* makeCommitAndSignal;
		// Only this call's own reservation is undone: a refused one may be another attempt's.
		let reserved = false;
		const prepare = Effect.gen(function* () {
			const intent = yield* reserve(sessionId, request, report);
			yield* workspace.withLaunch(
				sessionId,
				commit.write((project) =>
					Effect.gen(function* () {
						if (!(yield* admit("reserved"))) return yield* new Refused();
						yield* project(
							yield* eventStore.appendBatch([
								canonicalEvent("session.workspace_reserved", sessionId, {
									sessionId,
									intent,
								}),
							]),
						);
						reserved = true;
					}),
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
						if (!(yield* admit("moved"))) return yield* new Refused();
						yield* Effect.forEach(
							targets,
							(target) =>
								workspace.record(sessionId, target, moveCause(request), {
									project,
								}),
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
				!reserved || (Exit.isSuccess(exit) && exit.value)
					? Effect.void
					: undoUnfinished(commit, sessionId),
			),
		);
	});

/** New worktree moves a running session's folder, which only some providers can do. */
export class NewWorktreeUnsupported extends Data.TaggedError(
	"NewWorktreeUnsupported",
)<{ readonly sessionId: string }> {
	override get message() {
		return `New worktree is not available for session ${this.sessionId}'s provider`;
	}
}

/** The session's New worktree, read in the caller's commit so the decision and its append agree. */
const readNewWorktree = (sessionId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) => sql<{ new_worktree: string | null }>`
			SELECT new_worktree FROM sessions WHERE id = ${sessionId}`,
	).pipe(
		Effect.map(([row]) =>
			row?.new_worktree == null ? null : decodeNewWorktree(row.new_worktree),
		),
	);

/** Appends `event` in one commit while the session's New worktree is `admitted`; otherwise it is stale. */
const appendAdmitted = (
	sessionId: string,
	admitted: (state: NewWorktree | null) => boolean,
	event: ReturnType<typeof canonicalEvent>,
) =>
	Effect.gen(function* () {
		const eventStore = yield* EventStoreEffectTag;
		const commit = yield* makeCommitAndSignal;
		yield* commit.write((project) =>
			Effect.gen(function* () {
				if (!admitted(yield* readNewWorktree(sessionId))) return;
				yield* project(yield* eventStore.appendBatch([event]));
			}),
		);
	});

/**
 * Asks for a closed session's New worktree; the inbox drain starts it once the session is idle.
 * A duplicate or stale request does nothing.
 */
export const requestNewWorktree = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<{ provider: string }>`
			SELECT provider FROM sessions WHERE id = ${sessionId}`;
		if (!row) return;
		const account = yield* (yield* AccountDirectory).resolve({
			_tag: "Id",
			id: row.provider,
		});
		const capabilities = PROVIDER_SESSION_CAPABILITIES[account.driver];
		if (!capabilities.supportsWorktree || !capabilities.supportsNewWorktree) {
			yield* Effect.logWarning(
				`Session ${sessionId} asked for New worktree, which its provider cannot do`,
			);
			return yield* new NewWorktreeUnsupported({ sessionId });
		}
		yield* appendAdmitted(
			sessionId,
			(state) => admits(state, "requested"),
			canonicalEvent("session.new_worktree_requested", sessionId, {
				sessionId,
			}),
		);
	});

const newWorktreeFailure = (
	cause: Cause.Cause<unknown>,
): NewWorktreeFailure => {
	const error = Failure.squashCause(cause);
	if (
		error instanceof WorktreeCreationError &&
		error.reason === "branch-in-use" &&
		error.branch !== undefined
	)
		return { kind: "branch-in-use", branch: error.branch, path: error.path };
	return {
		kind: "git-failed",
		message:
			error instanceof Error ? error.message : Failure.renderCause(cause),
	};
};

/**
 * The session's earlier checkouts that are no longer mapped, which New worktree plans from, and
 * those of them gone from disk, which it retires.
 */
const closedClaims = (sessionId: string) =>
	Effect.gen(function* () {
		const eventStore = yield* EventStoreEffectTag;
		const snapshot = yield* readSessionWorktreeOwnershipSnapshot(
			eventStore.projectId,
			sessionId,
		);
		if (snapshot?._tag !== "Owned") return { unmapped: [], gone: [] };
		const directories = yield* (yield* SqlClient.SqlClient)<{
			directory: string;
		}>`SELECT mapped.value AS directory FROM sessions, json_each(
				CASE WHEN json_valid(sessions.workspace) THEN sessions.workspace ELSE '{}' END,
				'$.worktrees') mapped
			WHERE sessions.id = ${sessionId}`;
		const live = liveOwnership(
			snapshot.ownership,
			directories.map(({ directory }) => directory),
		);
		const unmapped = snapshot.ownership.filter(
			(owned) => !live.includes(owned),
		);
		// A checkout the session left behind on disk stays the user's.
		const missing = yield* Effect.promise(() =>
			Promise.all(
				unmapped.map(({ path }) =>
					lstat(path).then(
						() => false,
						() => true,
					),
				),
			),
		);
		return { unmapped, gone: unmapped.filter((_, index) => missing[index]) };
	});

/** Conduit stopped the session's New worktree attempt: a restart, its project closing, or a stop. */
const restarted = (sessionId: string) =>
	canonicalEvent("session.new_worktree_failed", sessionId, {
		sessionId,
		reason: { kind: "restarted" },
	});

/**
 * What one start of a session's New worktree holds: the pending request until its own
 * reservation is admitted, then its attempt. A creating attempt may be a racing start's.
 */
const startHold = (sessionId: string) => {
	let reserved = false;
	return {
		/** Provision's admit, which notes whether the reservation was this start's. */
		admit: (fact: "reserved" | "moved") =>
			readNewWorktree(sessionId).pipe(
				Effect.map((current) => admits(current, fact)),
				Effect.tap((admitted) =>
					Effect.sync(() => {
						if (fact === "reserved") reserved = admitted;
					}),
				),
			),
		/** A failure fails what the start holds. */
		holds: (current: NewWorktree | null) =>
			current?.state === (reserved ? "creating" : "pending"),
		/** A stop fails only a reserved attempt; a pending request survives for the drain. */
		holdsAttempt: (current: NewWorktree | null) =>
			reserved && current?.state === "creating",
	};
};

/**
 * Starts the session's pending New worktree: undoes an unfinished attempt, retires the gone
 * checkouts, then provisions a worktree for the closed folders that reopens a branch that
 * survived. Its reservation is admitted only while pending and its move only while creating, so
 * a stale start records nothing. A failure is recorded for Try again; an interrupted attempt
 * fails as restarted once it is undone. A start ends only what it holds.
 */
export const startNewWorktree = (sessionId: string) =>
	Effect.gen(function* () {
		const config = yield* ConfigTag;
		const worktrees = yield* WorktreeServiceTag;
		const commit = yield* makeCommitAndSignal;
		// Read and undone under the launch lock, so a racing start's reservation is not undone.
		const state = yield* (yield* SessionWorkspaceTag).withLaunch(
			sessionId,
			readNewWorktree(sessionId).pipe(
				Effect.tap((state) =>
					state?.state === "pending"
						? undoUnfinished(commit, sessionId)
						: Effect.void,
				),
			),
		);
		if (state?.state !== "pending") return;
		const hold = startHold(sessionId);
		const attempt = Effect.gen(function* () {
			const claims = yield* closedClaims(sessionId);
			yield* Effect.forEach(
				claims.gone,
				(owned) =>
					worktrees
						.remove(
							{ path: owned.folder, projectSlug: config.slug, sessionId },
							owned,
						)
						.pipe(
							Effect.catch((error) =>
								Effect.logWarning(
									`Session ${sessionId}'s gone checkout ${owned.path} was not retired`,
									error,
								),
							),
						),
				{ discard: true },
			);
			yield* provision(
				sessionId,
				{
					kind: "new-worktree",
					worktree: {},
					closed: { folders: state.folders, claims: claims.unmapped },
				},
				() => Effect.succeed(true),
				{ admit: hold.admit },
			);
		});
		yield* attempt.pipe(
			Effect.catchCause((cause) =>
				Failure.isInterruptedOnly(cause)
					? Effect.failCause(cause)
					: appendAdmitted(
							sessionId,
							hold.holds,
							canonicalEvent("session.new_worktree_failed", sessionId, {
								sessionId,
								reason: newWorktreeFailure(cause),
							}),
						),
			),
			Effect.onInterrupt(() =>
				appendAdmitted(sessionId, hold.holdsAttempt, restarted(sessionId)).pipe(
					Effect.catchCause((cause) =>
						Effect.logWarning(
							`Session ${sessionId}'s stopped New worktree was not recorded`,
							cause,
						),
					),
				),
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
 * A New worktree left creating then fails as restarted, which releases the inputs it held; one
 * still pending waits for its project's drain.
 */
export const SessionWorkspaceRecoveryLive = Layer.effectDiscard(
	Effect.gen(function* () {
		const commit = yield* makeUnboundCommitAndSignal;
		yield* undoUnfinished(commit);
		const creating = yield* (yield* SqlClient.SqlClient)<{
			id: string;
			project_id: string;
		}>`SELECT id, project_id FROM sessions
			WHERE json_extract(new_worktree, '$.state') = 'creating'`;
		yield* Effect.forEach(
			creating,
			(row) =>
				commit([restarted(row.id)], { projectId: row.project_id }).pipe(
					Effect.catchCause((cause) =>
						Effect.logWarning(
							`Session ${row.id}'s stopped New worktree was not recorded`,
							cause,
						),
					),
				),
			{ discard: true },
		);
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.logWarning("Stopped New worktrees could not be read", cause),
		),
	),
);
