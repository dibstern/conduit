// ProjectRegistry Service (Effect)
// Dissolves the imperative ProjectRegistry class into Effect-native primitives:
//   - Ref<HashMap<string, ProjectState>> for project entries
//   - PubSub publish via DaemonEventBusTag for lifecycle events
//   - Pure Effect functions for add/remove/get/list/update
//
// The old class used typed callback maps (not EventEmitter) and AbortController
// for cancellation. This service replaces callbacks with DaemonEventBus
// publishes, and AbortController with Effect Scope/interruption.
//
// A project's start and end go through ProjectServices open and close.

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
	Array as Arr,
	Context,
	Data,
	Effect,
	HashMap,
	Layer,
	Option,
	PubSub,
	Ref,
	Result,
	Semaphore,
} from "effect";
import { SqlClient } from "effect/sql";
import {
	leastUsedColor,
	PROJECT_PALETTE,
} from "../../../contracts/project-color.js";
import {
	SCRATCH_FOLDER,
	SCRATCH_PROJECT_SLUG,
	SCRATCH_PROJECT_TITLE,
} from "../../../contracts/scratch-project.js";
import {
	DEFAULT_WORKTREE_CLEANUP,
	resolveWorktreeCleanup,
} from "../../../contracts/worktree.js";
import {
	ProjectSaveRejected,
	type ResolveSessionModeResponse,
	type SaveProjectInput,
	WsRpcError,
} from "../../../contracts/ws-rpc.js";
import type { DaemonConfig } from "../../../daemon/config-persistence.js";
import { loadGlobalSettings } from "../../../daemon/global-settings.js";
import { readProjectFile } from "../../../daemon/project-file.js";
import { formatErrorDetail } from "../../../errors.js";
import { readRepositoryIdentity } from "../../../git/repository-identity.js";
import { normalizeProjectTitle } from "../../../handlers/settings.js";
import {
	excludingCommits,
	makeUnboundCommitAndSignal,
	refreshCrossProjectSidebar,
} from "../../../persistence/effect/commit-and-signal.js";
import {
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../persistence/effect/event-store-effect.js";
import { PersistenceStore } from "../../../persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../persistence/effect/projection-runner-effect.js";
import { withPublishedProjectGit } from "../../../persistence/effect/session-git-publication.js";
import { SessionRollupProjects } from "../../../persistence/effect/session-rollup-projects.js";
import {
	DaemonStoreImportError,
	importProjectStoreWithBackup,
	type ProjectStoreImportResult,
} from "../../../persistence/migrations/daemon-store-import.js";
import { migrateForkLineage } from "../../../persistence/migrations/fork-lineage-import.js";
import { migrateProjectStorageForProject } from "../../../persistence/migrations/project-storage-migration.js";
import {
	chooseProjectSlug,
	projectStorageDir,
} from "../../../persistence/project-storage.js";
import {
	checkFolders,
	type FolderIssue,
	isPermissionDenied,
} from "../../../project-folders.js";
import type { ProjectGate } from "../../../provider/orchestration-side-effect-reactor.js";
import { stopRegisteredRunners } from "../../../provider/runner/runner-retirement.js";
import type { StoredProject } from "../../../types.js";
import { InputDraftsTag } from "../../project-services/Services/input-drafts.js";
import {
	clearProject,
	OverridesStateTag,
} from "../../project-services/Services/session-overrides-state.js";
import { SessionWorkspaceTag } from "../../project-services/Services/session-workspace.js";
import { isConduitWorktreePath } from "../Layers/worktree-layer.js";
import { DaemonConfigFile } from "./daemon-config-file.js";
import { DaemonOrchestration } from "./daemon-orchestration.js";
import { DaemonEvent, DaemonEventBusTag } from "./daemon-pubsub.js";
import { countRunningProjectSessions } from "./daemon-session-reader.js";
import { DaemonSettings } from "./daemon-settings.js";
import { type DaemonProject, DaemonStateTag } from "./daemon-state.js";
import {
	DaemonStoreAvailability,
	markProjectUnavailable,
	transitionProjectUnavailable,
} from "./daemon-store-availability.js";
import { OwnerScopes } from "./owner-scopes.js";
import { ProjectServices } from "./project-services.js";
import { Subprocess } from "./subprocess.js";

const PROJECT_REMOVE_ALL_CONCURRENCY = 4;

/** Registration changes affect roots owned by other projects too. */
const announceProjectRegistration = (changedSlugs: readonly string[]) =>
	Effect.gen(function* () {
		const store = yield* Effect.serviceOption(PersistenceStore);
		if (Option.isNone(store)) return;
		const projects = Context.get(store.value, SessionRollupProjects);
		if (projects === undefined) return;
		const sql = Context.get(store.value, SqlClient.SqlClient);
		const unavailable = yield* DaemonStoreAvailability;
		const ref = yield* ProjectRegistryTag;
		const commit = yield* makeUnboundCommitAndSignal.pipe(
			Effect.provideServiceEffect(
				UnboundEventStoreEffectTag,
				makeUnboundEventStoreEffect,
			),
			Effect.provide(store.value),
		);
		yield* commit.write(
			(_project, stamp) =>
				Effect.gen(function* () {
					const held = yield* Ref.get(ref);
					const gone = changedSlugs.filter((slug) => !HashMap.has(held, slug));
					const affected = yield* sql<{ id: string }>`
				SELECT DISTINCT root.id FROM sessions member
				JOIN sessions root ON root.id = member.root_id
				WHERE member.project_id IN ${sql.in(changedSlugs)}
				UNION SELECT id FROM sessions WHERE project_id IN ${sql.in(gone)}`;
					if (affected.length > 0)
						yield* stamp(() => Effect.succeed(affected.map(({ id }) => id)));
				}),
			{
				requeueFailedInputs: false,
				registeredProjects: Effect.map(Ref.get(ref), (held) =>
					[...HashMap.keys(held)].filter((slug) => !unavailable.has(slug)),
				),
			},
		);
	}).pipe(Effect.orDie, Effect.uninterruptible);

const formatOpenFailure = (cause: unknown): string =>
	cause instanceof Error ? cause.message : String(cause);

export interface ProjectRegistering {
	readonly _tag: "Registering";
	readonly project: StoredProject;
}

export interface ProjectReady {
	readonly _tag: "Ready";
	readonly project: StoredProject;
}

export interface ProjectError {
	readonly _tag: "Error";
	readonly project: StoredProject;
	readonly error: string;
}

export type ProjectState = ProjectRegistering | ProjectReady | ProjectError;

export class ProjectNotFound extends Data.TaggedError("ProjectNotFound")<{
	slug: string;
}> {
	get message(): string {
		return `Project "${this.slug}" not found`;
	}
}

export class ProjectAlreadyExists extends Data.TaggedError(
	"ProjectAlreadyExists",
)<{
	slug: string;
}> {
	get message(): string {
		return `Project already exists: ${this.slug}`;
	}
}

export class ProjectAlreadyReady extends Data.TaggedError(
	"ProjectAlreadyReady",
)<{
	slug: string;
}> {
	get message(): string {
		return `Project "${this.slug}" is already ready`;
	}
}

export type ProjectRegistryState = HashMap.HashMap<string, ProjectState>;

/** Render only the registry's persisted fields; runtime states never reach disk. */
export const renderProjectConfigSection = (
	state: ProjectRegistryState,
	now: number,
): Pick<DaemonConfig, "projects" | "projectOrder"> => {
	const projects = [...HashMap.values(state)]
		.map(({ project }) => project)
		.filter(({ slug }) => slug !== SCRATCH_PROJECT_SLUG)
		.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
	const order = projects
		.flatMap(({ slug, position }) =>
			position === undefined ? [] : [{ slug, position }],
		)
		.sort((a, b) => a.position - b.position)
		.map(({ slug }) => slug);
	return {
		...(order.length > 0 && { projectOrder: order }),
		projects: projects.map((project) => persistedProject(project, now)),
	};
};

/** The file keeps a project's settings and its first-use time, never its place in the order. */
const persistedProject = (
	{
		position: _position,
		setupScript,
		sessionMode,
		worktreeCleanup,
		...project
	}: StoredProject,
	now: number,
): DaemonProject => ({
	...project,
	path: project.folders[0],
	addedAt: project.addedAt ?? project.lastUsed ?? now,
	...(setupScript !== undefined && { setupScript }),
	...(sessionMode !== undefined && { sessionMode }),
	...(worktreeCleanup !== undefined && { worktreeCleanup }),
});

const toStoredProject = (project: DaemonProject): StoredProject => ({
	slug: project.slug,
	folders: project.folders,
	title: project.title ?? project.slug,
	...(project.lastUsed !== undefined || project.addedAt !== undefined
		? { lastUsed: project.lastUsed ?? project.addedAt }
		: {}),
	...(project.addedAt !== undefined && { addedAt: project.addedAt }),
	...(project.shellEnv !== undefined && { shellEnv: project.shellEnv }),
	...(project.setupScript !== undefined && {
		setupScript: project.setupScript,
	}),
	...(project.sessionMode !== undefined && {
		sessionMode: project.sessionMode,
	}),
	...(project.color !== undefined && { color: project.color }),
	...(project.worktreeCleanup !== undefined && {
		worktreeCleanup: project.worktreeCleanup,
	}),
	...(project.repositoryIdentities !== undefined && {
		repositoryIdentities: project.repositoryIdentities,
	}),
});

/**
 * Give each uncoloured project the least-used of the first six colours, keeping
 * every saved one. The sidebar used to cycle six colours by recency, so this
 * keeps the colour a legacy project already showed.
 */
const withColors = (projects: readonly StoredProject[]): StoredProject[] => {
	const assigned = projects.filter(({ color }) => color !== undefined);
	const legacyPalette = PROJECT_PALETTE.slice(0, 6);
	return projects.map((project) => {
		if (project.color !== undefined) return project;
		const colored = {
			...project,
			color: leastUsedColor(assigned, legacyPalette),
		};
		assigned.push(colored);
		return colored;
	});
};

const deriveRepositoryIdentities = (folders: readonly string[]) =>
	Effect.forEach(
		folders,
		(folder) =>
			Effect.tryPromise(() => readRepositoryIdentity(folder)).pipe(
				Effect.catch(() => Effect.succeed(undefined)),
				Effect.map((identity) =>
					identity ? ([folder, identity] as const) : undefined,
				),
			),
		{ concurrency: 4 },
	).pipe(
		Effect.map((entries) =>
			Object.fromEntries(entries.filter((entry) => entry !== undefined)),
		),
	);

const makeInitialProjectState = (
	projects: ReadonlyArray<StoredProject>,
): ProjectRegistryState =>
	HashMap.fromIterable(
		projects.map(
			(project) =>
				[
					project.slug,
					{
						_tag: "Registering",
						project,
					} satisfies ProjectRegistering,
				] as const,
		),
	);

export class ProjectRegistryTag extends Context.Service<
	ProjectRegistryTag,
	Ref.Ref<ProjectRegistryState>
>()("ProjectRegistry") {}

export class ProjectSaveLockTag extends Context.Service<
	ProjectSaveLockTag,
	Semaphore.Semaphore
>()("ProjectSaveLock") {}

export class ProjectRegistryWriteLockTag extends Context.Service<
	ProjectRegistryWriteLockTag,
	Semaphore.Semaphore
>()("ProjectRegistryWriteLock") {}

const withRegistryWrite = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.flatMap(ProjectRegistryWriteLockTag, (lock) =>
		lock.withPermit(effect),
	);

/** Call under the registry write lock; reapply the same change to retain runtime transitions. */
const saveRegistryUpdate = (
	ref: Ref.Ref<ProjectRegistryState>,
	f: (state: ProjectRegistryState) => ProjectRegistryState,
) =>
	Effect.gen(function* () {
		const file = yield* DaemonConfigFile;
		const current = yield* Ref.get(ref);
		const now = Date.now();
		yield* file.save({
			projectOrder: undefined,
			...renderProjectConfigSection(f(current), now),
		});
		yield* Ref.update(ref, f);
	}).pipe(Effect.uninterruptible);

/** Persist the dates, identities and colours refreshed while loading the registry. */
export const persistProjectRegistry = withRegistryWrite(
	Effect.flatMap(ProjectRegistryTag, (ref) =>
		saveRegistryUpdate(ref, (state) => state),
	),
);

/**
 * The one project gate (H4, CONTRACT 3.11) every executor reads before it
 * transmits. Registration imports, and removal stops every runner, under the
 * save lock, so removed is answered only once neither runs. A registered
 * project not served only for want of its services, with its folder present
 * (as when it was missing at startup and has returned), goes to `unserved`,
 * whose reader opens it, so its waiting sends go at their next try without a
 * browser (CONTRACT 6759-6765).
 */
export const makeProjectGate = (
	hasServices: (projectId: string) => boolean,
	unserved: (projectId: string) => void,
) =>
	Effect.gen(function* () {
		const projects = yield* ProjectRegistryTag;
		const lock = yield* ProjectSaveLockTag;
		const unavailable = yield* DaemonStoreAvailability;
		return (projectId: string): Effect.Effect<ProjectGate> =>
			Effect.gen(function* () {
				const entry = HashMap.get(yield* Ref.get(projects), projectId);
				if (Option.isSome(entry)) {
					if (entry.value._tag === "Error" || unavailable.has(projectId))
						return "not_served";
					if (hasServices(projectId)) return "served";
					if (existsSync(entry.value.project.folders[0])) unserved(projectId);
					return "not_served";
				}
				const settled = yield* lock.withPermitsIfAvailable(1)(
					Ref.get(projects),
				);
				return Option.isSome(settled) && !HashMap.has(settled.value, projectId)
					? "removed"
					: "not_served";
			});
	});

/** Get a project entry by slug. Returns Option. */
export const getEntry = (slug: string) =>
	Effect.gen(function* () {
		const ref = yield* ProjectRegistryTag;
		const state = yield* Ref.get(ref);
		return HashMap.get(state, slug);
	}).pipe(
		Effect.annotateLogs("slug", slug),
		Effect.withSpan("projectRegistry.getEntry"),
	);

/** Get the StoredProject for a slug, or fail with ProjectNotFound. */
export const getProject = (slug: string) =>
	Effect.gen(function* () {
		const entry = yield* getEntry(slug);
		if (Option.isNone(entry)) {
			return yield* new ProjectNotFound({ slug });
		}
		return entry.value.project;
	}).pipe(
		Effect.annotateLogs("slug", slug),
		Effect.withSpan("projectRegistry.getProject"),
	);

/** Read current global rules and the project's current daemon-only override. */
export const getEffectiveWorktreeCleanup = (slug: string) =>
	Effect.gen(function* () {
		const project = yield* getProject(slug);
		const config = yield* (yield* DaemonSettings).get;
		return resolveWorktreeCleanup(
			config.worktreeCleanup ?? DEFAULT_WORKTREE_CLEANUP,
			project.worktreeCleanup,
		);
	});

/** Resolve each draft from the primary folder's current file and persisted defaults. */
export const resolveSessionMode = (slug: string) =>
	Effect.gen(function* () {
		const project = yield* getProject(slug);
		// A No-project session runs in its own folder; there is no checkout to branch.
		if (slug === SCRATCH_PROJECT_SLUG)
			return {
				mode: "local",
				source: "project",
			} satisfies ResolveSessionModeResponse;
		const { configDir } = yield* Ref.get(yield* DaemonStateTag);
		const file = yield* readProjectFile(project.folders[0]);
		const warning = file._tag === "invalid" ? { warning: file.message } : {};
		if (project.sessionMode !== undefined)
			return {
				mode: project.sessionMode,
				source: "project",
				...warning,
			} satisfies ResolveSessionModeResponse;
		if (file._tag === "parsed" && file.file.sessionMode !== undefined)
			return {
				mode: file.file.sessionMode,
				source: "file",
				...warning,
			} satisfies ResolveSessionModeResponse;
		const settings = loadGlobalSettings(configDir);
		return {
			mode:
				settings.defaultSessionMode === "last"
					? (settings.lastSessionMode ?? "local")
					: (settings.defaultSessionMode ?? "local"),
			source: "global",
			...warning,
		} satisfies ResolveSessionModeResponse;
	}).pipe(Effect.withSpan("projectRegistry.resolveSessionMode"));

/** Check if a slug is registered. */
export const has = (slug: string) =>
	Effect.gen(function* () {
		const ref = yield* ProjectRegistryTag;
		const state = yield* Ref.get(ref);
		return HashMap.has(state, slug);
	}).pipe(Effect.withSpan("projectRegistry.has"));

/** Check if a slug is in Ready state. */
export const isReady = (slug: string) =>
	Effect.gen(function* () {
		const entry = yield* getEntry(slug);
		return Option.isSome(entry) && entry.value._tag === "Ready";
	}).pipe(Effect.withSpan("projectRegistry.isReady"));

/** Find a project entry by its main folder. Returns Option. */
export const findByDirectory = (directory: string) =>
	Effect.gen(function* () {
		const ref = yield* ProjectRegistryTag;
		const state = yield* Ref.get(ref);
		const entries = HashMap.values(state);
		const normalized = normalizeProjectDirectory(directory);
		for (const entry of entries) {
			if (
				entry.project.slug !== SCRATCH_PROJECT_SLUG &&
				normalizeProjectDirectory(entry.project.folders[0]) === normalized
			) {
				return Option.some(entry);
			}
		}
		return Option.none<ProjectState>();
	}).pipe(Effect.withSpan("projectRegistry.findByDirectory"));

/** Get all projects sorted by lastUsed descending. */
export const allProjects = Effect.gen(function* () {
	const ref = yield* ProjectRegistryTag;
	const state = yield* Ref.get(ref);
	const projects: StoredProject[] = [];
	for (const entry of HashMap.values(state)) {
		projects.push(entry.project);
	}
	return projects.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
}).pipe(Effect.withSpan("projectRegistry.allProjects"));

/** Slugs of the projects the user has placed, in the order they placed them. */
export const projectOrder: Effect.Effect<
	readonly string[],
	never,
	ProjectRegistryTag
> = Effect.gen(function* () {
	const ref = yield* ProjectRegistryTag;
	const state = yield* Ref.get(ref);
	return [...HashMap.values(state)]
		.flatMap(({ project }) =>
			project.position === undefined
				? []
				: [{ slug: project.slug, position: project.position }],
		)
		.sort((a, b) => a.position - b.position)
		.map(({ slug }) => slug);
});

const reorderProjectState = (order: readonly string[]) => {
	const slugs = [...new Set(order)];
	return (state: ProjectRegistryState): ProjectRegistryState =>
		HashMap.map(state, (entry, slug) => {
			const { position: _position, ...project } = entry.project;
			const position = slugs.indexOf(slug);
			return {
				...entry,
				project: position < 0 ? project : { ...project, position },
			};
		});
};

/** Place the registered projects of `order` in that order and unplace the rest, in one update. */
export const reorderProjects = (order: readonly string[]) =>
	withRegistryWrite(
		Effect.flatMap(ProjectRegistryTag, (ref) =>
			saveRegistryUpdate(ref, reorderProjectState(order)),
		),
	);

export const projectInfos = Effect.gen(function* () {
	const unavailable = yield* DaemonStoreAvailability;
	const projects = (yield* allProjects).filter(
		({ slug }) => slug !== SCRATCH_PROJECT_SLUG,
	);
	return yield* withPublishedProjectGit(
		projects.map((project) => {
			const unavailableReason = unavailable.get(project.slug);
			return {
				slug: project.slug,
				...(unavailableReason !== undefined && { unavailableReason }),
				folders: project.folders,
				title: project.title,
				...(project.addedAt !== undefined && { addedAt: project.addedAt }),
				...(project.setupScript !== undefined && {
					setupScript: project.setupScript,
				}),
				...(project.sessionMode !== undefined && {
					sessionMode: project.sessionMode,
				}),
				...(project.color !== undefined && { color: project.color }),
				...(project.repositoryIdentities !== undefined && {
					repositoryIdentities: project.repositoryIdentities,
				}),
				...(project.lastUsed !== undefined && { lastUsed: project.lastUsed }),
			};
		}),
	);
});

export const broadcastProjectList = Effect.gen(function* () {
	yield* PubSub.publish(
		yield* DaemonEventBusTag,
		DaemonEvent.ProjectsChanged(),
	);
	return yield* projectInfos;
});

/** Get all ready entries as [slug, ProjectReady] pairs. */
export const readyEntries = Effect.gen(function* () {
	const ref = yield* ProjectRegistryTag;
	const state = yield* Ref.get(ref);
	const result: Array<[string, ProjectReady]> = [];
	for (const [slug, entry] of HashMap.entries(state)) {
		if (entry._tag === "Ready") {
			result.push([slug, entry]);
		}
	}
	return result;
}).pipe(Effect.withSpan("projectRegistry.readyEntries"));

/** Get all registered slugs. */
export const slugs = Effect.gen(function* () {
	const ref = yield* ProjectRegistryTag;
	const state = yield* Ref.get(ref);
	return Array.from(HashMap.keys(state));
}).pipe(Effect.withSpan("projectRegistry.slugs"));

/** Get the number of registered projects. */
export const size = Effect.gen(function* () {
	const ref = yield* ProjectRegistryTag;
	const state = yield* Ref.get(ref);
	return HashMap.size(state);
}).pipe(Effect.withSpan("projectRegistry.size"));

/**
 * Register a project without opening it. Sets status to Registering.
 * Publishes InstanceAdded event unless silent is true.
 */
export const addWithoutOpening = (
	project: StoredProject,
	options?: { silent?: boolean },
) =>
	Effect.gen(function* () {
		const ref = yield* ProjectRegistryTag;
		const bus = yield* DaemonEventBusTag;

		const entry = yield* withRegistryWrite(
			Effect.gen(function* () {
				const state = yield* Ref.get(ref);
				if (HashMap.has(state, project.slug))
					return yield* new ProjectAlreadyExists({ slug: project.slug });
				const color =
					project.color ??
					leastUsedColor(
						Array.from(HashMap.values(state), (entry) => entry.project),
					);
				const added: ProjectRegistering = {
					_tag: "Registering",
					project: { ...project, color },
				};
				yield* saveRegistryUpdate(ref, (current) =>
					HashMap.set(current, project.slug, added),
				);
				return added;
			}),
		);
		yield* announceProjectRegistration([project.slug]).pipe(
			Effect.catchCause((cause) =>
				withRegistryWrite(
					saveRegistryUpdate(ref, (state) =>
						Option.exists(
							HashMap.get(state, project.slug),
							(current) => current === entry,
						)
							? HashMap.remove(state, project.slug)
							: state,
					),
				).pipe(
					Effect.andThen(
						Effect.exit(announceProjectRegistration([project.slug])),
					),
					Effect.andThen(Effect.failCause(cause)),
				),
			),
		);

		if (!options?.silent) {
			yield* PubSub.publish(
				bus,
				DaemonEvent.InstanceAdded({ instanceId: project.slug }),
			);
		}

		yield* Effect.logInfo("Project registered");
	}).pipe(
		Effect.uninterruptible,
		Effect.annotateLogs("slug", project.slug),
		Effect.withSpan("projectRegistry.addWithoutOpening", {
			attributes: { slug: project.slug },
		}),
	);

/**
 * Transition a project to Ready state. Publishes InstanceStatusChanged only on transition.
 * Fails with ProjectNotFound if not registered.
 */
export const markReady = (slug: string) =>
	Effect.gen(function* () {
		const ref = yield* ProjectRegistryTag;
		const bus = yield* DaemonEventBusTag;

		const result = yield* Ref.modify(ref, (state) => {
			const existing = HashMap.get(state, slug);
			if (Option.isNone(existing)) {
				return ["NotFound", state] as const;
			}
			if (existing.value._tag === "Ready") {
				return ["AlreadyReady", state] as const;
			}
			const entry: ProjectReady = {
				_tag: "Ready",
				project: existing.value.project,
			};
			return ["Ready", HashMap.set(state, slug, entry)] as const;
		});

		if (result === "NotFound") {
			return yield* new ProjectNotFound({ slug });
		}
		if (result === "AlreadyReady") {
			return;
		}

		yield* PubSub.publish(
			bus,
			DaemonEvent.InstanceStatusChanged({ instanceId: slug }),
		);

		yield* Effect.logInfo("Project open");
	}).pipe(
		Effect.annotateLogs("slug", slug),
		Effect.withSpan("projectRegistry.markReady", {
			attributes: { slug },
		}),
	);

/**
 * Transition a project to Error state. Publishes InstanceStatusChanged.
 * Fails with ProjectNotFound if not registered.
 */
export const markError = (slug: string, error: string) =>
	Effect.gen(function* () {
		const ref = yield* ProjectRegistryTag;
		const bus = yield* DaemonEventBusTag;

		yield* transitionProjectUnavailable(
			yield* DaemonStoreAvailability,
			slug,
			Effect.gen(function* () {
				const notFound = yield* Ref.modify(ref, (state) => {
					const existing = HashMap.get(state, slug);
					if (Option.isNone(existing)) {
						return [true, state] as const;
					}
					const entry: ProjectError = {
						_tag: "Error",
						project: existing.value.project,
						error,
					};
					return [false, HashMap.set(state, slug, entry)] as const;
				});

				if (notFound) return yield* new ProjectNotFound({ slug });
			}),
		);

		yield* PubSub.publish(
			bus,
			DaemonEvent.InstanceStatusChanged({ instanceId: slug }),
		);

		yield* Effect.logWarning("Project open failed", { error });
	}).pipe(
		Effect.annotateLogs("slug", slug),
		Effect.withSpan("projectRegistry.markError", {
			attributes: { slug },
		}),
	);

/**
 * Remove a project and close its start (ProjectServices.close).
 * Publishes InstanceRemoved event. No-op if slug not registered.
 */
export const remove = (slug: string) =>
	Effect.flatMap(ProjectSaveLockTag, (lock) =>
		lock.withPermits(1)(
			Effect.gen(function* () {
				// The No-project entry is daemon-owned; only its sessions can go.
				if (slug === SCRATCH_PROJECT_SLUG)
					return yield* new ProjectNotFound({ slug });
				const ref = yield* ProjectRegistryTag;
				const bus = yield* DaemonEventBusTag;
				const projects = yield* ProjectServices;

				// Save last, so a stalled config write cannot keep the runners alive.
				const removed = yield* withRegistryWrite(
					Ref.modify(ref, (state) => {
						const entry = HashMap.get(state, slug);
						return [
							entry,
							Option.isSome(entry) ? HashMap.remove(state, slug) : state,
						] as const;
					}),
				);

				if (Option.isNone(removed)) return;

				yield* Effect.gen(function* () {
					const owners = yield* Effect.serviceOption(OwnerScopes);
					if (Option.isSome(owners))
						yield* owners.value
							.close({ kind: "project", projectId: slug }, "remove")
							.pipe(
								Effect.mapError(
									(cause) =>
										new WsRpcError({ message: formatErrorDetail(cause) }),
								),
							);
					// Closing only detaches; removal ends every registered runner afterwards.
					yield* projects.close(slug);
					const overrides = yield* Effect.serviceOption(OverridesStateTag);
					if (Option.isSome(overrides))
						yield* clearProject(slug).pipe(
							Effect.provideService(OverridesStateTag, overrides.value),
						);
					const orchestration =
						yield* Effect.serviceOption(DaemonOrchestration);
					if (Option.isSome(orchestration))
						yield* orchestration.value.drafts.discardProject(slug);
					const state = yield* Ref.get(yield* DaemonStateTag);
					yield* stopRegisteredRunners(
						removed.value.project.folders[0],
						state.configDir,
						{ _tag: "ProjectRemoved" },
					);
					yield* withRegistryWrite(
						saveRegistryUpdate(ref, (state) => HashMap.remove(state, slug)),
					);
					yield* announceProjectRegistration([slug]);
				}).pipe(
					Effect.catchCause((cause) =>
						// Failed removal, its save included, must remain reachable by
						// retries and a full stop, so memory is restored before saving.
						withRegistryWrite(
							Ref.update(ref, (state) =>
								HashMap.has(state, slug)
									? state
									: HashMap.set(state, slug, {
											_tag: "Registering",
											project: removed.value.project,
										}),
							).pipe(Effect.andThen(saveRegistryUpdate(ref, (state) => state))),
						).pipe(
							Effect.andThen(Effect.exit(announceProjectRegistration([slug]))),
							Effect.andThen(Effect.failCause(cause)),
						),
					),
				);
				// Removal can roll back while closing the project. Retire launch
				// serialization only after it succeeds, before a locked re-add can run.
				const workspace = yield* Effect.serviceOption(SessionWorkspaceTag);
				if (Option.isSome(workspace)) workspace.value.forgetProject?.(slug);
				yield* PubSub.publish(
					bus,
					DaemonEvent.InstanceRemoved({ instanceId: slug }),
				);
				yield* PubSub.publish(bus, DaemonEvent.ProjectsChanged());

				yield* Effect.logInfo("Project removed");
			}),
		),
	).pipe(
		Effect.uninterruptible,
		Effect.annotateLogs("slug", slug),
		Effect.withSpan("projectRegistry.remove", {
			attributes: { slug },
		}),
	);

/**
 * Update project fields. Publishes InstanceStatusChanged.
 * Fails with ProjectNotFound if slug not registered.
 */
export const updateProject = (
	slug: string,
	updates: Partial<
		Pick<
			StoredProject,
			| "title"
			| "folders"
			| "repositoryIdentities"
			| "setupScript"
			| "sessionMode"
			| "color"
			| "worktreeCleanup"
		>
	>,
) =>
	Effect.gen(function* () {
		const ref = yield* ProjectRegistryTag;
		const bus = yield* DaemonEventBusTag;

		yield* withRegistryWrite(
			Effect.gen(function* () {
				const state = yield* Ref.get(ref);
				// The No-project entry has no settings; it is not the user's project.
				if (!HashMap.has(state, slug) || slug === SCRATCH_PROJECT_SLUG)
					return yield* new ProjectNotFound({ slug });
				yield* saveRegistryUpdate(ref, (current) =>
					HashMap.modify(current, slug, (entry) => ({
						...entry,
						project: { ...entry.project, ...updates },
					})),
				);
			}),
		);

		yield* PubSub.publish(
			bus,
			DaemonEvent.InstanceStatusChanged({ instanceId: slug }),
		);
	}).pipe(
		Effect.annotateLogs("slug", slug),
		Effect.withSpan("projectRegistry.updateProject", {
			attributes: { slug },
		}),
	);

/**
 * Bump lastUsed timestamp for a project (e.g. on WS connect).
 * Publishes InstanceStatusChanged. No-op if slug not found.
 */
export const touchLastUsed = (slug: string) =>
	Effect.gen(function* () {
		const ref = yield* ProjectRegistryTag;
		const bus = yield* DaemonEventBusTag;

		const existed = yield* withRegistryWrite(
			Effect.gen(function* () {
				const existing = HashMap.get(yield* Ref.get(ref), slug);
				const now = Date.now();
				if (
					Option.isNone(existing) ||
					(existing.value.project.lastUsed !== undefined &&
						now - existing.value.project.lastUsed <= 60_000)
				)
					return false;
				yield* saveRegistryUpdate(ref, (state) =>
					HashMap.modify(state, slug, (entry) => ({
						...entry,
						project: { ...entry.project, lastUsed: now },
					})),
				);
				return true;
			}),
		);

		if (existed) {
			yield* PubSub.publish(
				bus,
				DaemonEvent.InstanceStatusChanged({ instanceId: slug }),
			);
		}
	}).pipe(
		Effect.catchTag("ConfigWriteError", (error) =>
			Effect.logWarning("Failed to save project lastUsed", { error }),
		),
		Effect.annotateLogs("slug", slug),
		Effect.withSpan("projectRegistry.touchLastUsed"),
	);

/**
 * Open a project (ProjectServices.open). Transitions
 * from Registering/Error → Ready on success, or → Error on failure.
 * Publishes appropriate InstanceStatusChanged events.
 */
export const openRegisteredProject = (slug: string) =>
	Effect.gen(function* () {
		const ref = yield* ProjectRegistryTag;
		const projects = yield* ProjectServices;

		// Verify the entry exists and is not already ready
		const state = yield* Ref.get(ref);
		const existing = HashMap.get(state, slug);
		if (Option.isNone(existing)) {
			return yield* new ProjectNotFound({ slug });
		}
		if (existing.value._tag === "Ready") {
			return yield* new ProjectAlreadyReady({ slug });
		}

		// Reset to Registering
		yield* Ref.update(ref, (s) =>
			HashMap.set(s, slug, {
				_tag: "Registering" as const,
				project: existing.value.project,
			}),
		);

		// Keep the registry state honest for both typed start failures and defects.
		yield* projects.open(slug).pipe(
			Effect.flatMap(() => markReady(slug)),
			Effect.catch((cause) => markError(slug, formatOpenFailure(cause))),
			Effect.catchDefect((defect) =>
				markError(slug, formatOpenFailure(defect)),
			),
		);
	}).pipe(
		Effect.annotateLogs("slug", slug),
		Effect.withSpan("projectRegistry.openRegisteredProject", {
			attributes: { slug },
		}),
	);

/**
 * Remove all projects and close each one's start.
 * Publishes InstanceRemoved for each removed project.
 */
export const removeAll = Effect.gen(function* () {
	const ref = yield* ProjectRegistryTag;
	const bus = yield* DaemonEventBusTag;
	const projects = yield* ProjectServices;

	const allSlugs = yield* Effect.gen(function* () {
		const removed = yield* withRegistryWrite(
			Effect.gen(function* () {
				const state = yield* Ref.get(ref);
				const removed = HashMap.filter(
					state,
					(_, slug) => slug !== SCRATCH_PROJECT_SLUG,
				);
				// Keep the daemon-owned No-project entry.
				yield* saveRegistryUpdate(
					ref,
					HashMap.filter((_, slug) => slug === SCRATCH_PROJECT_SLUG),
				);
				return removed;
			}),
		);
		const allSlugs = Array.from(HashMap.keys(removed));
		yield* announceProjectRegistration(allSlugs).pipe(
			Effect.catchCause((cause) =>
				withRegistryWrite(
					saveRegistryUpdate(ref, (state) => HashMap.union(removed, state)),
				).pipe(
					Effect.andThen(Effect.exit(announceProjectRegistration(allSlugs))),
					Effect.andThen(Effect.failCause(cause)),
				),
			),
		);
		return allSlugs;
	}).pipe(Effect.uninterruptible);

	// Close each project's start and publish removal events
	yield* Effect.forEach(
		allSlugs,
		(slug) =>
			Effect.gen(function* () {
				yield* projects.close(slug);
				const workspace = yield* Effect.serviceOption(SessionWorkspaceTag);
				if (Option.isSome(workspace)) workspace.value.forgetProject?.(slug);
				yield* PubSub.publish(
					bus,
					DaemonEvent.InstanceRemoved({ instanceId: slug }),
				);
			}),
		{ concurrency: PROJECT_REMOVE_ALL_CONCURRENCY, discard: true },
	);

	yield* Effect.logInfo(`Removed ${allSlugs.length} project(s)`);
}).pipe(Effect.withSpan("projectRegistry.removeAll"));

/**
 * Evict oldest sessions across projects. Stub implementation until
 * project access is available in later phases.
 */
export const evictOldestSessions = (count: number) =>
	Effect.gen(function* () {
		// TODO: Implement session eviction after project access is available
		yield* Effect.logInfo(`Eviction requested for ${count} sessions (stub)`);
		return [] as string[];
	}).pipe(Effect.withSpan("projectRegistry.evictOldestSessions"));

/**
 * Restart a project with its current folders: close its start, open it
 * again, and transition the project to Ready.
 */
export const reopenProject = (slug: string) =>
	Effect.gen(function* () {
		const projects = yield* ProjectServices;
		yield* projects.close(slug);
		yield* projects.open(slug).pipe(
			Effect.flatMap(() => markReady(slug)),
			Effect.catch((cause) => markError(slug, formatOpenFailure(cause))),
			Effect.catchDefect((defect) =>
				markError(slug, formatOpenFailure(defect)),
			),
		);
	}).pipe(
		Effect.annotateLogs("slug", slug),
		Effect.withSpan("projectRegistry.reopenProject"),
	);

/**
 * Check if a project is currently in Registering state
 * (i.e., opening it is in flight).
 */
export const isStarting = (slug: string) =>
	getEntry(slug).pipe(
		Effect.map(Option.map((e) => e._tag === "Registering")),
		Effect.map(Option.getOrElse(() => false)),
	);

/**
 * Create a Layer providing ProjectRegistryTag backed by a Ref<HashMap>.
 * Uses Layer.effect (not scoped) since the Ref itself has no finalizer.
 */
export const makeProjectRegistryLive = (
	initialProjects: ReadonlyArray<StoredProject> = [],
): Layer.Layer<
	ProjectRegistryTag | ProjectSaveLockTag | ProjectRegistryWriteLockTag
> =>
	Layer.effectContext(
		Effect.gen(function* () {
			const ref = yield* Ref.make<ProjectRegistryState>(
				makeInitialProjectState(initialProjects),
			);
			const lock = yield* Semaphore.make(1);
			const writeLock = yield* Semaphore.make(1);
			return Context.make(ProjectRegistryTag, ref).pipe(
				Context.add(ProjectSaveLockTag, lock),
				Context.add(ProjectRegistryWriteLockTag, writeLock),
			);
		}),
	);

/** First-session times of projects saved before addedAt existed, by slug. */
const firstSessionTimes = (projects: readonly DaemonProject[]) =>
	Effect.gen(function* () {
		const undated = projects
			.filter((project) => project.addedAt === undefined)
			.map(({ slug }) => slug);
		const store = yield* Effect.serviceOption(PersistenceStore);
		if (undated.length === 0 || Option.isNone(store))
			return new Map<string, number>();
		const rows = yield* Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			return yield* sql<{ project_id: string; added_at: number }>`
				SELECT project_id, MIN(created_at) AS added_at FROM sessions
				WHERE project_id IN ${sql.in(undated)}
				GROUP BY project_id`;
		}).pipe(Effect.provide(store.value), Effect.orDie);
		return new Map(rows.map((row) => [row.project_id, row.added_at]));
	});

const projectRegistryFromConfig = (
	projects: readonly DaemonProject[],
): Layer.Layer<
	ProjectRegistryTag | ProjectSaveLockTag | ProjectRegistryWriteLockTag,
	never,
	DaemonStateTag
> =>
	Layer.effectContext(
		Effect.gen(function* () {
			const { configDir } = yield* Ref.get(yield* DaemonStateTag);
			const addedAtBySlug = yield* firstSessionTimes(projects);
			const now = Date.now();
			// Refresh even cached identities before consumers (including HTTP/RPC) start.
			const initialProjects = yield* Effect.forEach(
				projects,
				(project) =>
					deriveRepositoryIdentities(project.folders).pipe(
						Effect.map((repositoryIdentities) => ({
							...toStoredProject(project),
							addedAt:
								project.addedAt ?? addedAtBySlug.get(project.slug) ?? now,
							repositoryIdentities,
						})),
					),
				{ concurrency: 4 },
			);
			// The No-project entry is daemon-owned and never persisted: it is added on every start.
			const scratchRoot = join(configDir, SCRATCH_FOLDER);
			mkdirSync(scratchRoot, { recursive: true });
			const ref = yield* Ref.make<ProjectRegistryState>(
				makeInitialProjectState([
					// Most recent first, so projects keep the colours their old list positions gave them.
					...withColors(
						initialProjects
							.filter(({ slug }) => slug !== SCRATCH_PROJECT_SLUG)
							.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0)),
					),
					{
						slug: SCRATCH_PROJECT_SLUG,
						title: SCRATCH_PROJECT_TITLE,
						folders: [scratchRoot],
						addedAt: now,
					},
				]),
			);
			const lock = yield* Semaphore.make(1);
			const writeLock = yield* Semaphore.make(1);
			return Context.make(ProjectRegistryTag, ref).pipe(
				Context.add(ProjectSaveLockTag, lock),
				Context.add(ProjectRegistryWriteLockTag, writeLock),
			);
		}),
	);

/** The registry of the saved projects, in the saved project order. */
export const makeProjectRegistryFromConfigLive = (
	projects: readonly DaemonProject[],
	order: readonly string[] = [],
) =>
	projectRegistryFromConfig(projects).pipe(
		Layer.tap((context) =>
			Ref.update(
				Context.get(context, ProjectRegistryTag),
				reorderProjectState(order),
			),
		),
	);

export const normalizeProjectDirectory = (directory: string): string => {
	const expanded =
		directory === "~" || directory.startsWith("~/")
			? directory.replace(/^~/, homedir())
			: directory;
	const path = resolve(expanded);
	try {
		return realpathSync(path);
	} catch {
		// Missing paths may be created; save validation reports inaccessible paths.
		return path;
	}
};

const titleForDirectory = (directory: string): string =>
	basename(directory) || "project";

export const saveProject = (input: SaveProjectInput) =>
	Effect.flatMap(ProjectSaveLockTag, (lock) =>
		lock.withPermits(1)(
			Effect.gen(function* () {
				const { configDir } = yield* Ref.get(yield* DaemonStateTag);
				const inputs = input.folders.map((folder) => {
					const path = typeof folder === "string" ? folder : folder.path;
					return {
						...(typeof folder === "string" ? {} : folder),
						path: normalizeProjectDirectory(path),
						originalPath: path.replace(/^~(?=\/|$)/, homedir()),
					};
				});
				const folders = inputs.map((folder) => folder.path);
				const projects = (yield* allProjects).filter(
					({ slug }) => slug !== SCRATCH_PROJECT_SLUG,
				);
				const existing = projects.find(
					(project) => project.slug === input.slug,
				);
				const { errors, warnings } = checkFolders(
					folders,
					projects
						.filter((project) => project.slug !== input.slug)
						.map((project) => ({
							...project,
							folders: project.folders.map(normalizeProjectDirectory),
						})),
				);
				const taken = errors.find((issue) => issue.kind === "main-taken");
				const issues: FolderIssue[] = errors.filter(
					(issue) => input.slug !== undefined || issue.kind !== "main-taken",
				);
				if (input.slug !== undefined && existing === undefined) {
					issues.push({ kind: "unknown-project", slug: input.slug });
				}
				for (const folder of inputs) {
					const owned = yield* Effect.try({
						try: () => isConduitWorktreePath(configDir, folder.originalPath),
						catch: (cause): FolderIssue => ({
							kind: isPermissionDenied(cause) ? "permission-denied" : "missing",
							path: folder.path,
						}),
					}).pipe(Effect.result);
					if (Result.isFailure(owned)) {
						issues.push(owned.failure);
						continue;
					}
					if (owned.success) {
						issues.push({
							kind: "conduit-worktree",
							path: folder.originalPath,
						});
						continue;
					}
					const disk = yield* Effect.try({
						try: () => {
							const disk = folder.create
								? lstatSync(folder.path)
								: statSync(folder.path);
							if (!folder.create && disk.isDirectory())
								readdirSync(folder.path);
							return disk;
						},
						catch: (cause): FolderIssue => ({
							kind: isPermissionDenied(cause) ? "permission-denied" : "missing",
							path: folder.path,
						}),
					}).pipe(Effect.result);
					if (Result.isFailure(disk)) {
						if (!folder.create || disk.failure.kind === "permission-denied")
							issues.push(disk.failure);
					} else if (folder.create) {
						issues.push({ kind: "create-exists", path: folder.path });
					} else if (!disk.success.isDirectory()) {
						issues.push({ kind: "not-a-folder", path: folder.path });
					}
				}
				if (issues.length > 0)
					return yield* new ProjectSaveRejected({ issues });
				if (input.slug === undefined && taken?.kind === "main-taken")
					return {
						kind: "existing" as const,
						project: yield* getProject(taken.slug),
						warnings: [],
					};
				if (!Arr.isReadonlyArrayNonEmpty(folders))
					return yield* new ProjectSaveRejected({
						issues: [{ kind: "empty" }],
					});
				const mainFolder = folders[0];
				const title =
					input.title === undefined
						? undefined
						: normalizeProjectTitle(input.title);
				if (title === "")
					return yield* new WsRpcError({
						message: "SaveProject failed: title is required",
					});
				const mainChanged =
					existing !== undefined &&
					normalizeProjectDirectory(existing.folders[0]) !== mainFolder;
				if (mainChanged) {
					// Startup finds legacy history through the main folder, so moving it
					// would orphan history that has not been imported yet.
					const unavailableReason = (yield* DaemonStoreAvailability).get(
						existing.slug,
					);
					if (unavailableReason !== undefined)
						return yield* new WsRpcError({
							message: `Fix this project's history before changing its main folder: ${unavailableReason}`,
						});
					// A send admitted between this check and the reopen is not blocked.
					const count = yield* countRunningProjectSessions(existing).pipe(
						Effect.mapError(
							(cause) =>
								new WsRpcError({
									message: `Failed to check running sessions: ${formatOpenFailure(cause)}`,
								}),
						),
					);
					if (count > 0)
						return yield* new ProjectSaveRejected({
							issues: [{ kind: "sessions-running", count }],
						});
				}
				const slug =
					existing?.slug ??
					(yield* Effect.try({
						try: () =>
							chooseProjectSlug({
								configDir,
								mainFolder,
								liveSlugs: new Set(projects.map((project) => project.slug)),
							}),
						catch: (cause) =>
							new WsRpcError({
								message: `Failed to read project storage: ${formatOpenFailure(cause)}`,
							}),
					}));
				const created: string[] = [];
				yield* Effect.gen(function* () {
					for (const folder of inputs) {
						if (!folder.create) continue;
						yield* Effect.try({
							try: () => {
								mkdirSync(folder.path);
								created.push(folder.path);
							},
							catch: (cause) =>
								new ProjectSaveRejected({
									issues: [
										{
											kind: "mkdir-failed",
											path: folder.path,
											message: formatOpenFailure(cause),
										},
									],
								}),
						});
						if (folder.create.gitInit) {
							const owner = yield* Subprocess;
							yield* owner
								.run("git", ["init"], {
									cwd: folder.path,
									env: {
										...process.env,
										GIT_DIR: undefined,
										GIT_INDEX_FILE: undefined,
									},
									timeoutMs: 30_000,
								})
								.pipe(
									Effect.flatMap((result) =>
										result.exitCode === 0
											? Effect.void
											: Effect.fail(
													new Error(
														result.stderr || `git exited ${result.exitCode}`,
													),
												),
									),
									Effect.mapError(
										(cause) =>
											new ProjectSaveRejected({
												issues: [
													{
														kind: "git-init-failed",
														path: folder.path,
														message: formatOpenFailure(cause),
													},
												],
											}),
									),
								);
						}
					}
				}).pipe(
					Effect.onError(() =>
						Effect.forEach(
							[...created].reverse(),
							(path) =>
								Effect.try({
									try: () => rmSync(path, { recursive: true, force: true }),
									catch: (cause) => cause,
								}).pipe(
									Effect.catch((cause) =>
										Effect.logWarning(
											`Failed to remove created folder ${path}: ${formatOpenFailure(cause)}`,
										),
									),
								),
							{ discard: true },
						),
					),
				);
				const canonicalFolders = Arr.map(folders, normalizeProjectDirectory);
				const repositoryIdentities =
					yield* deriveRepositoryIdentities(canonicalFolders);
				const setupScript =
					input.setupScript === undefined
						? existing?.setupScript
						: input.setupScript.trim()
							? input.setupScript
							: undefined;
				const sessionMode =
					input.sessionMode === undefined
						? existing?.sessionMode
						: (input.sessionMode ?? undefined);
				const color = input.color ?? existing?.color;
				const project: StoredProject = existing
					? {
							...existing,
							folders: canonicalFolders,
							repositoryIdentities,
							setupScript,
							sessionMode,
							...(color !== undefined && { color }),
							...(title !== undefined && { title }),
						}
					: {
							slug,
							folders: canonicalFolders,
							repositoryIdentities,
							setupScript,
							sessionMode,
							...(color !== undefined && { color }),
							title: title ?? titleForDirectory(mainFolder),
							lastUsed: Date.now(),
							addedAt: Date.now(),
						};
				if (existing) {
					yield* updateProject(slug, {
						folders: canonicalFolders,
						repositoryIdentities,
						title: project.title,
						setupScript,
						sessionMode,
						...(color !== undefined && { color }),
					});
				} else {
					const unavailable = yield* DaemonStoreAvailability;
					if (!unavailable.has(slug)) {
						const reason = yield* migrateProjectStorageForProject(configDir, {
							slug,
							path: mainFolder,
						});
						if (reason !== undefined) {
							yield* markProjectUnavailable(unavailable, slug, reason);
						} else {
							const store = yield* PersistenceStore;
							const sql = Context.get(store, SqlClient.SqlClient);
							// Enroll destination projectors as startup does, before reserving
							// the connection: recovery needs the same SQL semaphore.
							// Reserve without a SQLite transaction so the importer's own
							// connection cannot busy-wait on a blocked daemon continuation.
							// The import moves every projector cursor past the store's events,
							// so no raw write may append unprojected ones after recovery.
							const result = yield* excludingCommits(
								sql,
								Effect.scoped(
									Context.get(store, ProjectionRunnerEffectTag)
										.recover()
										.pipe(
											Effect.provideService(SqlClient.SqlClient, sql),
											Effect.andThen(sql.reserve),
											Effect.andThen(
												importProjectStoreWithBackup(configDir, {
													projectId: slug,
													sourcePath: join(
														projectStorageDir(configDir, slug),
														"events.db",
													),
												}),
											),
										),
								),
							).pipe(
								// The reservation must close before using the shared SQL client.
								// Reconcile before addWithoutOpening makes these sessions routable.
								Effect.tap((result) =>
									Effect.gen(function* () {
										if (result.error) return;
										const blocked =
											unavailable.size === 0
												? []
												: yield* sql`SELECT 1 FROM sessions
										WHERE project_id IN ${sql.in([...unavailable.keys()])} LIMIT 1`;
										if (blocked.length > 0) {
											yield* Effect.logWarning(
												"Deferring fork lineage import while stored projects are unavailable",
											);
										} else {
											// Shared mode resolves all owners from SQLite, including retained projects.
											yield* migrateForkLineage(
												configDir,
												{ projects: [] },
												sql,
											);
										}
										// Repair every currently visible family. addWithoutOpening then
										// includes the new owner and refreshes families containing its rows.
										yield* refreshCrossProjectSidebar.pipe(
											Effect.provide(store),
										);
										if (result.outcome === "imported") {
											const drafts =
												yield* Effect.serviceOption(InputDraftsTag);
											if (Option.isSome(drafts))
												yield* drafts.value.invalidateList();
										}
									}),
								),
								Effect.catch((cause) =>
									Effect.succeed<ProjectStoreImportResult>({
										projectId: slug,
										outcome: "failed" as const,
										error: new DaemonStoreImportError({
											projectId: slug,
											kind: "io",
											message: formatOpenFailure(cause),
											cause,
										}),
									}),
								),
							);
							if (result.error)
								yield* markProjectUnavailable(
									unavailable,
									slug,
									`History import failed (${result.error.kind})`,
								);
							const log =
								result.error || result.backupError
									? Effect.logWarning
									: Effect.logInfo;
							yield* log("Daemon store project import", result);
						}
					}
					yield* addWithoutOpening(project);
				}
				if (
					existing &&
					(existing.folders.length !== canonicalFolders.length ||
						existing.folders.some(
							(folder, index) =>
								normalizeProjectDirectory(folder) !== canonicalFolders[index],
						))
				) {
					yield* reopenProject(slug);
					if (mainChanged) {
						yield* stopRegisteredRunners(existing.folders[0], configDir).pipe(
							Effect.catchCause((cause) =>
								Effect.logWarning(
									`Failed to stop old project runners after saving ${slug}: ${formatOpenFailure(cause)}`,
								),
							),
						);
					}
				}
				return { kind: undefined, project: yield* getProject(slug), warnings };
			}),
		),
	).pipe(
		Effect.uninterruptible,
		Effect.withSpan("projectRegistry.saveProject"),
	);

/** Remove a project from Conduit's persisted registry. */
export const removeProjectFromEffectRegistry = remove;
