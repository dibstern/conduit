import { lstat, stat } from "node:fs/promises";
import { join, relative, resolve as resolvePath, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	Effect,
	Layer,
	Option,
	Result,
	Schema,
	Semaphore,
	Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import type { Account } from "../../../contracts/account.js";
import {
	isKnownDriverKind,
	PROVIDER_DRIVERS,
} from "../../../contracts/provider-instance.js";
import {
	type SessionWorkspace as RecordedWorkspace,
	SessionWorkspaceSchema,
	WorkspaceMoveError,
} from "../../../contracts/session-workspace.js";
import { WorktreeBranchRenameError } from "../../../contracts/worktree.js";
import * as Failure from "../../../effect/failure-classification.js";
import { ConduitError } from "../../../errors.js";
import { readWorktrees, realWorkspacePath } from "../../../git/worktrees.js";
import {
	type CommitAndSignalProject,
	makeUnboundCommitAndSignal,
} from "../../../persistence/effect/commit-and-signal.js";
import {
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../persistence/effect/event-store-effect.js";
import { ReadQueryEffectTag } from "../../../persistence/effect/read-query-effect.js";
import { liveOwnership } from "../../../persistence/effect/session-worktree-ownership.js";
import {
	canonicalEvent,
	type EventPayloadMap,
} from "../../../persistence/events.js";
import {
	CONDUIT_MOVES,
	readClaudeWorktreeState,
} from "../../../session/claude-worktree-state.js";
import {
	effectiveWorkingDirectory,
	isPreparing,
	workspacePlacement,
} from "../../../session/session-workspace.js";
import {
	readWorkspaceFolders,
	workspaceFolderPresent,
} from "../../../session/workspace-directories.js";
import { AccountDirectory } from "../../daemon/Services/account-directory.js";
import { ProjectContext } from "../../daemon/Services/project-context.js";
import { SessionGit } from "../../daemon/Services/session-git.js";
import { WorktreeServiceTag } from "../../daemon/Services/worktree-service.js";
import { ConfigTag } from "../Services/services.js";
import { SessionCommandError } from "../Services/session-command.js";
import { SessionEventBusTag } from "../Services/session-event-bus.js";
import {
	type ResolvedWorkspaceTarget,
	SessionGone,
	type SessionWorkspace,
	SessionWorkspaceTag,
} from "../Services/session-workspace.js";
import { readSessionWorktreeOwnership } from "../Services/session-worktree-deletion.js";

/** The session's row once its launch is ready, re-read on each advance that names it. */
const readyRow = (sessionId: string) =>
	Effect.scoped(
		Effect.gen(function* () {
			const read = yield* ReadQueryEffectTag;
			// Subscribe before the first read, so the ready commit cannot land unseen between them.
			const advances = yield* (yield* SessionEventBusTag).subscribeAdvances();
			const session = yield* read.getSession(sessionId);
			if (!session)
				return yield* Effect.fail(
					new ConduitError(`Session ${sessionId} not found`, {
						code: "SESSION_NOT_FOUND",
					}),
				);
			if (!isPreparing(session)) return session;
			const settled = yield* advances.pipe(
				Stream.filter(
					(advance) =>
						advance.dropped === true ||
						(advance.sessionIds.length === 0 &&
							advance.removedSessionIds.length === 0) ||
						advance.sessionIds.includes(sessionId) ||
						advance.removedSessionIds.includes(sessionId),
				),
				Stream.mapEffect(() => read.getSession(sessionId)),
				Stream.filter((row) => row === undefined || !isPreparing(row)),
				Stream.runHead,
			);
			const ready = Option.getOrUndefined(settled);
			return ready ?? (yield* new SessionGone({ sessionId }));
		}),
	);

const hasGitEntry = (directory: string) =>
	lstat(join(directory, ".git")).then(
		() => true,
		() => false,
	);

/** The nearest directory at or above `directory` with a `.git` entry: its checkout's root. */
const checkoutRoot = async (directory: string) => {
	const ancestors = directory
		.split(sep)
		.map(
			(_, index, parts) =>
				parts.slice(0, parts.length - index).join(sep) || sep,
		);
	const found = await Promise.all(ancestors.map(hasGitEntry));
	return ancestors[found.indexOf(true)];
};

/**
 * A mapped worktree is a checkout while Git's `.git` entry is at its folder, or at
 * the root as far above it as the project folder sits below its own checkout's root.
 * Removed folders, and folders recreated without a checkout, are gone.
 */
const checkoutPresent = (folder: string, path: string) =>
	Effect.promise(async () => {
		if (
			!(await stat(path).then(
				(entry) => entry.isDirectory(),
				() => false,
			))
		)
			return false;
		if (await hasGitEntry(path)) return true;
		const root = await checkoutRoot(folder);
		return (
			root !== undefined &&
			root !== folder &&
			hasGitEntry(resolvePath(path, relative(folder, root)))
		);
	});

/** A move into a checkout Conduit created: a launch's, or New worktree's. */
const createsCheckout = (cause: RecordedWorkspace["cause"]) =>
	cause === "launch" || cause === "new-worktree";

/**
 * The project folders whose mapped worktree is gone. A folder mapped to itself is
 * a project folder chosen to work in, not a worktree, so it never closes.
 */
const goneFolders = (workspace: RecordedWorkspace | null) =>
	Effect.filter(Object.entries(workspace?.worktrees ?? {}), ([folder, path]) =>
		Effect.gen(function* () {
			const own = yield* realWorkspacePath(folder).pipe(
				Effect.orElseSucceed(() => resolvePath(folder)),
			);
			return own !== path && !(yield* checkoutPresent(folder, path));
		}),
	).pipe(Effect.map((gone) => gone.map(([folder]) => folder)));

export const SessionWorkspaceLive = Layer.effect(
	SessionWorkspaceTag,
	Effect.gen(function* () {
		const accounts = yield* AccountDirectory;
		const projects = yield* Effect.serviceOption(ProjectContext);
		const config = yield* Effect.serviceOption(ConfigTag);
		const read = yield* ReadQueryEffectTag;
		const sql = yield* SqlClient.SqlClient;
		const store = yield* makeUnboundEventStoreEffect;
		const commitAndSignal = yield* makeUnboundCommitAndSignal.pipe(
			Effect.provideService(UnboundEventStoreEffectTag, store),
		);
		const worktreeService = yield* Effect.serviceOption(WorktreeServiceTag);
		const ownershipServices = yield* Effect.context<SqlClient.SqlClient>();
		// Each project has one launch semaphore. A session operation takes one
		// permit, so sessions run in parallel; project-wide work takes them all.
		// Keep this finite: Infinity - Infinity would break semaphore accounting.
		const projectPermits = Number.MAX_SAFE_INTEGER;
		interface ProjectLaunches {
			readonly project: Semaphore.Semaphore;
			readonly sessions: Map<
				string,
				{ readonly lock: Semaphore.Semaphore; users: number }
			>;
		}
		const makeLaunches = (): ProjectLaunches => ({
			project: Semaphore.makeUnsafe(projectPermits),
			sessions: new Map(),
		});
		const launches = new Map<string, ProjectLaunches>();
		const standaloneLaunches = makeLaunches();
		const launchesFor = (projectId?: string) => {
			if (!projectId) return standaloneLaunches;
			let entry = launches.get(projectId);
			if (!entry) {
				entry = makeLaunches();
				launches.set(projectId, entry);
			}
			return entry;
		};
		const callerProject = Effect.map(
			Effect.serviceOption(ConfigTag),
			(caller) =>
				caller._tag === "Some"
					? caller.value.slug
					: config._tag === "Some"
						? config.value.slug
						: undefined,
		);
		const withSessionLaunch = <A, E, R>(
			sessionId: string,
			effect: Effect.Effect<A, E, R>,
			projectId?: string,
		): Effect.Effect<A, E, R> =>
			Effect.suspend(() => {
				const { project, sessions } = launchesFor(projectId);
				return Effect.acquireUseRelease(
					Effect.sync(() => {
						let entry = sessions.get(sessionId);
						if (!entry) {
							entry = { lock: Semaphore.makeUnsafe(1), users: 0 };
							sessions.set(sessionId, entry);
						}
						// Count waiters too, including those waiting for the project permit.
						entry.users++;
						return entry;
					}),
					(entry) => project.withPermits(1)(entry.lock.withPermits(1)(effect)),
					(entry) =>
						Effect.sync(() => {
							if (--entry.users === 0) sessions.delete(sessionId);
						}),
				);
			});
		const projectFor = (session: string | Account, projectId?: string) =>
			Effect.gen(function* () {
				if (projects._tag === "Some") {
					if (typeof session === "string")
						return yield* projects.value.forSession(session);
					if (projectId !== undefined)
						return yield* projects.value.forProject(projectId);
					return yield* new SessionCommandError({
						operation: "workspace.project",
						cause: "A draft workspace requires a project id",
					});
				}
				if (config._tag === "Some")
					return {
						projectId: config.value.slug,
						mainFolder: config.value.projectDir,
						extraFolders: config.value.extraFolders ?? [],
					};
				return yield* new SessionCommandError({
					operation: "workspace.project",
					cause: "Workspace project context is unavailable",
				});
			}).pipe(
				Effect.mapError((cause) =>
					cause instanceof SessionCommandError
						? cause
						: new SessionCommandError({
								operation: "workspace.project",
								cause,
							}),
				),
			);
		const readWorkspace = (sessionId: string) =>
			Effect.gen(function* () {
				const row = yield* read
					.getSession(sessionId)
					.pipe(
						Effect.mapError(
							(cause) =>
								new SessionCommandError({ operation: "workspace.get", cause }),
						),
					);
				if (!row)
					return yield* new SessionCommandError({
						operation: "workspace.get",
						cause: `Session ${sessionId} not found`,
					});
				const workspace =
					row.workspace == null
						? null
						: yield* Schema.decodeUnknownEffect(
								Schema.fromJsonString(SessionWorkspaceSchema),
							)(row.workspace).pipe(
								Effect.mapError(
									(cause) =>
										new SessionCommandError({
											operation: "workspace.get",
											cause,
										}),
								),
							);
				return { row, workspace, project: yield* projectFor(sessionId) };
			});
		// Workspace changes have no upstream sync. Use the same append/project/
		// signal transaction for daemon writes and callers joining an existing commit.
		const writeWorkspace = (
			data: EventPayloadMap["session.workspace_changed"],
			project?: CommitAndSignalProject,
		) =>
			Effect.gen(function* () {
				const { row } = yield* readWorkspace(data.sessionId);
				const events = [
					canonicalEvent("session.workspace_changed", data.sessionId, data, {
						provider: row.provider,
						createdAt: Date.now(),
					}),
				];
				yield* project
					? Effect.flatMap(store.appendBatch(events), project)
					: commitAndSignal(events);
			});
		const latestMove = (sessionId: string) => sql<{
			sequence: number;
			cause: string;
		}>`
			SELECT sequence, json_extract(data, '$.cause') AS cause FROM events
			WHERE session_id = ${sessionId} AND type = 'session.workspace_changed'
			AND json_extract(data, '$.cause') != 'branch-rename'
			ORDER BY sequence DESC LIMIT 1`;
		// Re-checked under the lock, so concurrent lookups record one closure.
		const closeGoneWorktrees = (sessionId: string) =>
			Effect.gen(function* () {
				const {
					workspace,
					project: { mainFolder },
				} = yield* readWorkspace(sessionId);
				const gone = yield* goneFolders(workspace);
				if (!workspace || gone.length === 0) return workspace;
				const closed: RecordedWorkspace = {
					cause: "missing",
					worktrees: Object.fromEntries(
						Object.entries(workspace.worktrees).filter(
							([folder]) => !gone.includes(folder),
						),
					),
					origin: workspace.origin,
				};
				const directory = effectiveWorkingDirectory(
					mainFolder,
					workspacePlacement({ workspace: closed }),
				);
				if (!(yield* workspaceFolderPresent(directory)))
					return yield* Effect.fail(
						new ConduitError(
							`Main project folder does not exist: ${directory}`,
							{
								code: "FILE_NOT_FOUND",
							},
						),
					);
				const path = yield* realWorkspacePath(directory).pipe(
					Effect.orElseSucceed(() => directory),
				);
				yield* writeWorkspace({ sessionId, path, ...closed }).pipe(
					Effect.mapError((cause) =>
						cause instanceof SessionCommandError
							? cause
							: new SessionCommandError({
									operation: "workspace.close",
									cause,
								}),
					),
				);
				return closed;
			});
		const resolveSessionRequestFolders: SessionWorkspace["folders"] = (
			sessionId,
		) =>
			Effect.gen(function* () {
				const caller = yield* ConfigTag;
				const roots = [caller.projectDir, ...(caller.extraFolders ?? [])];
				// A request naming no session reads the project's own folders.
				if (sessionId === undefined)
					return yield* readWorkspaceFolders(roots, { _tag: "Main" });
				const { workspace, launch_kind } = yield* readyRow(sessionId);
				const recorded =
					workspace == null
						? null
						: yield* Schema.decodeUnknownEffect(
								Schema.fromJsonString(SessionWorkspaceSchema),
							)(workspace);
				const placed =
					// A scratch session's folder is Conduit's, not a worktree: it never closes.
					launch_kind === "scratch" ||
					(yield* goneFolders(recorded)).length === 0
						? recorded
						: yield* withSessionLaunch(
								sessionId,
								closeGoneWorktrees(sessionId),
								caller.slug,
							);
				return yield* readWorkspaceFolders(
					roots,
					workspacePlacement({ workspace: placed }),
				);
			});
		const worktreesFor = (
			target: ResolvedWorkspaceTarget,
			previous: RecordedWorkspace | null,
			cause: RecordedWorkspace["cause"],
			mainFolder: string,
		): Record<string, string> => {
			if (!target.reset)
				return {
					...(target.origin === "conduit" && createsCheckout(cause)
						? previous?.worktrees
						: {}),
					[target.projectFolder]: target.path,
				};
			const worktrees =
				target.projectFolder === mainFolder ? {} : { ...previous?.worktrees };
			delete worktrees[target.projectFolder];
			return worktrees;
		};
		/**
		 * The workspace a declaration leaves. An agent declaring the folder it already
		 * works in moves nothing, so its acknowledgement keeps every mapping and origin.
		 */
		const declaredWorkspace = (
			target: ResolvedWorkspaceTarget,
			previous: RecordedWorkspace | null,
			cause: RecordedWorkspace["cause"],
			mainFolder: string,
		) => {
			const current = effectiveWorkingDirectory(
				mainFolder,
				workspacePlacement({ workspace: previous }),
			);
			const kept =
				cause === "agent" && current === target.path ? previous : null;
			return kept
				? {
						current,
						kept: true,
						worktrees: kept.worktrees,
						origin: kept.origin,
					}
				: {
						current,
						kept: false,
						worktrees: worktreesFor(target, previous, cause, mainFolder),
						origin: target.origin ?? "existing",
					};
		};
		const resolve = (
			sessionId: string | Account,
			path: string,
			cause: RecordedWorkspace["cause"],
			origin: RecordedWorkspace["origin"] = "existing",
			requestedFolder?: string,
			projectId?: string,
		) =>
			Effect.gen(function* () {
				const {
					row,
					workspace: previous,
					project,
				} = typeof sessionId === "string"
					? yield* readWorkspace(sessionId)
					: {
							row: { provider: sessionId.id, workspace_hint: null },
							workspace: null,
							project: yield* projectFor(sessionId, projectId),
						};
				const { mainFolder } = project;
				const folders = [mainFolder, ...project.extraFolders];
				const account =
					typeof sessionId !== "string"
						? sessionId
						: yield* accounts.resolve({ _tag: "Id", id: row.provider }).pipe(
								Effect.mapError(
									(cause) =>
										new SessionCommandError({
											operation: "workspace.resolve",
											cause,
										}),
								),
							);
				const driver = account.driver;
				if (
					!driver ||
					!isKnownDriverKind(driver) ||
					(!PROVIDER_DRIVERS[driver].sessionCapabilities.supportsWorktree &&
						!(
							(PROVIDER_DRIVERS[driver].sessionCapabilities
								.supportsNewWorktree &&
								cause === "launch" &&
								origin === "conduit") ||
							// OpenCode declarations acknowledge an already observed workspace.
							(PROVIDER_DRIVERS[driver].worktreeMoves ===
								"server-declaration" &&
								(cause === "agent" ||
									(cause === "user" &&
										(row.workspace_hint === path ||
											// An owned launch may return to its original repository.
											(previous?.origin === "conduit" &&
												path === mainFolder)))))
						))
				)
					return yield* new WorkspaceMoveError({
						path,
						reason: "unsupported-provider",
					});
				const normalized = yield* realWorkspacePath(path);
				const candidates =
					requestedFolder === undefined
						? folders
						: folders.filter((folder) => folder === requestedFolder);
				let projectFolder: string | undefined;
				let configured = false;
				for (const folder of candidates) {
					const main = yield* realWorkspacePath(folder).pipe(Effect.option);
					if (main._tag === "Some" && main.value === normalized) {
						projectFolder = folder;
						configured = true;
						break;
					}
				}
				if (!configured) {
					const repo = yield* readWorktrees(normalized);
					if (
						!repo.worktrees.some(
							({ path }) =>
								path === normalized ||
								(origin === "conduit" &&
									createsCheckout(cause) &&
									path === repo.root),
						)
					)
						return yield* new WorkspaceMoveError({
							path,
							reason: "not-a-worktree",
						});
					for (const folder of candidates) {
						const owner = yield* readWorktrees(folder).pipe(Effect.option);
						if (
							owner._tag === "Some" &&
							owner.value.commonDir === repo.commonDir &&
							(origin !== "conduit" ||
								normalized ===
									resolvePath(repo.root, relative(owner.value.root, folder)))
						) {
							projectFolder = folder;
							break;
						}
					}
				}
				if (projectFolder === undefined)
					return yield* new WorkspaceMoveError({
						path,
						reason: "other-repository",
					});
				// A draft choosing a secondary checkout starts there; a later move back
				// to a configured folder still resets its mapping.
				const reset =
					configured && !(cause === "launch" && projectFolder !== mainFolder);
				const target = {
					path: normalized,
					projectFolder,
					reset,
					provider: row.provider,
					origin,
				};
				const workspace = {
					cause,
					worktrees: worktreesFor(target, previous, cause, mainFolder),
					origin,
				};
				const git = yield* Effect.serviceOption(SessionGit);
				if (git._tag === "Some") {
					yield* git.value.invalidate({ directory: normalized });
					yield* git.value.invalidate({
						directory: effectiveWorkingDirectory(
							mainFolder,
							workspacePlacement({ workspace }),
						),
					});
				}

				return target;
			});
		const record: SessionWorkspace["record"] = (
			sessionId,
			target,
			cause,
			options,
		) => {
			const append = (project: CommitAndSignalProject) =>
				Effect.gen(function* () {
					const {
						row,
						workspace: previous,
						project: { mainFolder },
					} = yield* readWorkspace(sessionId);
					// A provider switch during resolution must not bypass capability validation.
					if (row.provider !== target.provider)
						return yield* new WorkspaceMoveError({
							path: target.path,
							reason: "unsupported-provider",
						});
					const { current, kept, worktrees, origin } = declaredWorkspace(
						target,
						previous,
						cause,
						mainFolder,
					);
					if (
						kept ||
						(!target.reset &&
							!(target.origin === "conduit" && createsCheckout(cause)) &&
							current === target.path) ||
						isDeepStrictEqual(worktrees, previous?.worktrees ?? {})
					) {
						// A successful declaration can acknowledge a user, missing or New worktree
						// move, including a reset whose read-model workspace is NULL.
						const latestCause =
							cause === "agent"
								? (yield* latestMove(sessionId))[0]?.cause
								: undefined;
						if (
							!CONDUIT_MOVES.has(latestCause) &&
							!(
								cause === "user" &&
								(yield* readClaudeWorktreeState(sql, sessionId, mainFolder))
									.workspaceMismatch
							)
						)
							return target.path;
					}
					const directory = effectiveWorkingDirectory(
						mainFolder,
						workspacePlacement({
							workspace: { cause, worktrees, origin },
						}),
					);
					const path = yield* realWorkspacePath(directory).pipe(
						Effect.orElseSucceed(() => directory),
					);
					yield* writeWorkspace(
						{
							sessionId,
							cause,
							path,
							worktrees,
							origin,
							...(createsCheckout(cause) &&
							target.origin === "conduit" &&
							target.ownership
								? { ownership: target.ownership }
								: {}),
						},
						project,
					);
					return target.path;
				});
			return (
				options?.project
					? append(options.project)
					: commitAndSignal.write(append)
			).pipe(
				Effect.mapError((error) =>
					error instanceof WorkspaceMoveError ||
					error instanceof SessionCommandError
						? error
						: new SessionCommandError({
								operation: "workspace.record",
								cause: error,
							}),
				),
			);
		};
		const inherit: SessionWorkspace["inherit"] = (
			sessionId,
			parentSessionId,
			options,
		) => {
			const append = (project: CommitAndSignalProject) =>
				Effect.gen(function* () {
					const {
						workspace,
						project: { mainFolder },
					} = yield* readWorkspace(parentSessionId);
					const path = effectiveWorkingDirectory(
						mainFolder,
						workspacePlacement({ workspace }),
					);
					yield* writeWorkspace(
						{
							sessionId,
							path,
							cause: "launch",
							worktrees: { ...workspace?.worktrees },
							origin: workspace?.origin ?? "existing",
						},
						project,
					);
					return path;
				});
			return (
				options?.project
					? append(options.project)
					: commitAndSignal.write(append)
			).pipe(
				Effect.mapError((cause) =>
					cause instanceof SessionCommandError
						? cause
						: new SessionCommandError({
								operation: "workspace.inherit",
								cause,
							}),
				),
			);
		};
		return {
			withLaunch: (sessionId, effect) =>
				Effect.flatMap(callerProject, (projectId) =>
					withSessionLaunch(sessionId, effect, projectId),
				),
			withProjectLaunch: (effect) =>
				Effect.flatMap(callerProject, (projectId) =>
					launchesFor(projectId).project.withPermits(projectPermits)(effect),
				),
			// Held and queued callers keep the old semaphores. Their completion must
			// never delete a replacement registration's semaphores for the same slug.
			forgetProject: (projectId) => {
				launches.delete(projectId);
			},
			renameBranch: (sessionId, branchName) =>
				Effect.flatMap(projectFor(sessionId), ({ projectId }) =>
					withSessionLaunch(
						sessionId,
						Effect.gen(function* () {
							const {
								workspace,
								project: { mainFolder },
							} = yield* readWorkspace(sessionId);
							// A closed or moved-away checkout keeps its claim for deletion, never for rename.
							const directories = Object.values(workspace?.worktrees ?? {});
							const ownership = liveOwnership(
								yield* readSessionWorktreeOwnership(
									sessionId,
									false,
									projectId,
								),
								directories,
							);
							if (ownership.length === 0)
								return yield* new WorktreeBranchRenameError({
									folder: mainFolder,
									reason: "not-owned",
									message: "This session has no Conduit launch ownership.",
								});
							const worktrees = worktreeService;
							if (worktrees._tag === "None")
								return yield* new SessionCommandError({
									operation: "workspace.renameBranch",
									cause: "Branch rename is unavailable.",
								});
							// Git and the canonical ownership update must finish together even if
							// the requesting browser disconnects while Git is running.
							yield* Effect.gen(function* () {
								yield* worktrees.value.renameBranch(ownership, branchName);
								if (ownership.every((owned) => owned.branchName === branchName))
									return;
								const renamed = ownership.map((owned) => ({
									...owned,
									branchName,
								}));
								yield* writeWorkspace({
									sessionId,
									cause: "branch-rename",
									worktrees: { ...workspace?.worktrees },
									origin: workspace?.origin ?? "existing",
									ownership: renamed,
								}).pipe(
									Effect.catchCause((cause) =>
										Effect.gen(function* () {
											// A post-COMMIT signal failure must not undo recorded ownership.
											const recorded = yield* Effect.result(
												readSessionWorktreeOwnership(
													sessionId,
													false,
													projectId,
												).pipe(
													Effect.map((owned) =>
														liveOwnership(owned, directories),
													),
												),
											);
											if (Result.isFailure(recorded))
												return yield* new WorktreeBranchRenameError({
													folder: ownership[0]?.folder ?? mainFolder,
													reason: "git-failed",
													message: `Git renamed the branch to ${branchName}, but its recorded ownership could not be checked. ${Failure.renderCause(cause).slice(0, 2_000)}. ${String(recorded.failure.cause).slice(0, 2_000)}`,
												});
											if (
												recorded.success.length === renamed.length &&
												recorded.success.every(
													(owned) => owned.branchName === branchName,
												)
											)
												return yield* Effect.failCause(cause);
											const originalName = ownership[0]?.branchName;
											if (originalName !== undefined)
												yield* worktrees.value
													.renameBranch(renamed, originalName)
													.pipe(
														Effect.mapError(
															(error) =>
																new WorktreeBranchRenameError({
																	folder: error.folder,
																	reason: "git-failed",
																	message: `${Failure.renderCause(cause).slice(0, 2_000)}. Branch rollback failed: ${error.message}`,
																}),
														),
													);
											return yield* Effect.failCause(cause);
										}),
									),
								);
							}).pipe(Effect.uninterruptible);
						}).pipe(
							Effect.provide(ownershipServices),
							Effect.mapError((cause) =>
								cause instanceof WorktreeBranchRenameError ||
								cause instanceof SessionCommandError
									? cause
									: new SessionCommandError({
											operation: "workspace.renameBranch",
											cause,
										}),
							),
						),
						projectId,
					),
				),
			get: (sessionId, nativeDirectory) =>
				readWorkspace(sessionId).pipe(
					Effect.flatMap(({ workspace, project: { mainFolder } }) =>
						Effect.gen(function* () {
							// Native sessions retain their first observed directory until an
							// explicit workspace move, including a reset, overrides it.
							if (
								workspace === null &&
								(yield* latestMove(sessionId)).length === 0
							) {
								if (nativeDirectory !== undefined) return nativeDirectory;
								const [native] = yield* sql<{ directory: string | null }>`
									SELECT json_extract(metadata, '$.nativeDirectory') AS directory FROM events
									WHERE session_id = ${sessionId} AND type = 'session.created'
									AND json_type(metadata, '$.nativeDirectory') = 'text'
									ORDER BY sequence DESC LIMIT 1`;
								if (native?.directory) return native.directory;
							}
							return effectiveWorkingDirectory(
								mainFolder,
								workspacePlacement({ workspace }),
							);
						}).pipe(
							Effect.mapError(
								(cause) =>
									new SessionCommandError({
										operation: "workspace.get",
										cause,
									}),
							),
						),
					),
				),
			resolve,
			preview: (account, path, projectId) =>
				Effect.map(
					resolve(account, path, "launch", "existing", undefined, projectId),
					(target) => ({
						cause: "launch" as const,
						origin: target.origin,
						worktrees: target.reset
							? {}
							: { [target.projectFolder]: target.path },
					}),
				),
			record,
			inherit,
			folders: resolveSessionRequestFolders,
			move: (sessionId, path, cause, origin, projectFolder, ownership) =>
				resolve(sessionId, path, cause, origin, projectFolder).pipe(
					Effect.flatMap((target) =>
						record(
							sessionId,
							{ ...target, ...(ownership ? { ownership } : {}) },
							cause,
						),
					),
				),
			claudeWorktreeState: (sessionId) =>
				Effect.flatMap(projectFor(sessionId), ({ mainFolder }) =>
					readClaudeWorktreeState(sql, sessionId, mainFolder),
				).pipe(
					Effect.mapError(
						(cause) =>
							new SessionCommandError({
								operation: "workspace.claudeWorktreeState",
								cause,
							}),
					),
				),
		} satisfies SessionWorkspace;
	}),
);
