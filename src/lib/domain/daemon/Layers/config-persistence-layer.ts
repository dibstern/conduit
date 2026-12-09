// Coalesces explicit config save requests and writes daemon.json snapshots to
// disk within 500 ms of the first request plus a final scope-close flush. Replaces the
// imperative persistConfig() / flushConfigSave() closures in daemon-main.ts.
import { Duration, Effect, Layer, Queue, Record, Ref, Semaphore } from "effect";
import { SCRATCH_PROJECT_SLUG } from "../../../contracts/scratch-project.js";
import { DEFAULT_WORKTREE_CLEANUP } from "../../../contracts/worktree.js";
import {
	type DaemonConfig,
	DaemonConfigKeys,
	DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
	DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS,
	DEFAULT_AUTO_SETTLE_AFTER_DAYS,
} from "../../../daemon/config-persistence.js";
import { AccountDirectory } from "../Services/account-directory.js";
import {
	type ConfigPersistence,
	ConfigPersistenceTag,
	type ConfigSnapshot,
	ConfigSnapshotTag,
} from "../Services/config-persistence-service.js";
import { DaemonConfigFile } from "../Services/daemon-config-file.js";
import { DaemonConfigRefTag } from "../Services/daemon-config-ref.js";
import {
	InstanceManagerStateTag,
	persistedInstanceConfigs,
} from "../Services/instance-manager-service.js";
import {
	allProjects,
	ProjectRegistryTag,
} from "../Services/project-registry-service.js";

export {
	ConfigPersistenceNoopLive,
	ConfigPersistenceTag,
	ConfigSnapshotTag,
	requestConfigSave,
} from "../Services/config-persistence-service.js";

export const buildDaemonConfigSnapshot = Effect.gen(function* () {
	const configRef = yield* DaemonConfigRefTag;
	const runtime = yield* Ref.get(configRef);
	// The daemon-owned No-project entry is added on every start, never saved.
	const projects = (yield* allProjects).filter(
		({ slug }) => slug !== SCRATCH_PROJECT_SLUG,
	);
	const directory = yield* AccountDirectory;
	const accounts = yield* directory.snapshot;
	const instanceState = yield* Ref.get(yield* InstanceManagerStateTag);
	const instances = persistedInstanceConfigs(accounts.accounts, instanceState);

	return {
		pid: process.pid,
		port: runtime.port,
		pinHash: runtime.pinHash,
		tls: runtime.tlsEnabled,
		tailscaleServe: runtime.tailscaleServeEnabled ?? false,
		...(runtime.tailscaleServeCleanupPending && {
			tailscaleServeCleanupPending: true,
		}),
		debug: false,
		keepAwake: runtime.keepAwake,
		...(runtime.avatar !== undefined && { avatar: runtime.avatar }),
		autoSettleAfterDays:
			runtime.autoSettleAfterDays === undefined
				? DEFAULT_AUTO_SETTLE_AFTER_DAYS
				: runtime.autoSettleAfterDays,
		autoArchiveAfterDays:
			runtime.autoArchiveAfterDays === undefined
				? DEFAULT_AUTO_ARCHIVE_AFTER_DAYS
				: runtime.autoArchiveAfterDays,
		autoDeleteArchivedAfterDays:
			runtime.autoDeleteArchivedAfterDays === undefined
				? DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS
				: runtime.autoDeleteArchivedAfterDays,
		worktreeCleanup: runtime.worktreeCleanup ?? DEFAULT_WORKTREE_CLEANUP,
		...(runtime.usageLimits !== undefined && {
			usageLimits: runtime.usageLimits,
		}),
		...(runtime.snapshotBudget !== undefined && {
			snapshotBudget: runtime.snapshotBudget,
		}),
		...(runtime.cursorUsageBinding !== undefined && {
			cursorUsageBinding: runtime.cursorUsageBinding,
		}),
		...(runtime.keepAwakeCommand !== undefined && {
			keepAwakeCommand: runtime.keepAwakeCommand,
		}),
		...(runtime.keepAwakeArgs !== undefined && {
			keepAwakeArgs: runtime.keepAwakeArgs,
		}),
		...(runtime.newSessionProject !== undefined && {
			newSessionProject: runtime.newSessionProject,
		}),
		...(runtime.pageBrowserPath !== undefined && {
			pageBrowserPath: runtime.pageBrowserPath,
		}),
		...(runtime.pageTools !== undefined && { pageTools: runtime.pageTools }),
		...(runtime.projectOrder !== undefined && {
			projectOrder: runtime.projectOrder.filter((slug) =>
				projects.some((project) => project.slug === slug),
			),
		}),
		projects: projects.map((project) => {
			const sessionCount =
				runtime.persistedSessionCounts.get(project.slug) ?? 0;
			return {
				path: project.folders[0],
				folders: project.folders,
				...(project.repositoryIdentities !== undefined && {
					repositoryIdentities: project.repositoryIdentities,
				}),
				slug: project.slug,
				title: project.title,
				addedAt: project.addedAt ?? project.lastUsed ?? Date.now(),
				...(project.lastUsed !== undefined && { lastUsed: project.lastUsed }),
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
				...(sessionCount > 0 && { sessionCount }),
			};
		}),
		instances,
		accountDefaults: Record.getSomes(accounts.defaults),
		deletedAccounts: [...accounts.deleted],
	} satisfies DaemonConfig;
}).pipe(Effect.withSpan("configPersistence.buildSnapshot"));

export const ConfigSnapshotFromEffectStateLive = Layer.effect(
	ConfigSnapshotTag,
	Effect.gen(function* () {
		const configRef = yield* DaemonConfigRefTag;
		const projectRegistry = yield* ProjectRegistryTag;
		const instanceState = yield* InstanceManagerStateTag;
		const directory = yield* AccountDirectory;
		return {
			build: buildDaemonConfigSnapshot.pipe(
				Effect.provideService(DaemonConfigRefTag, configRef),
				Effect.provideService(ProjectRegistryTag, projectRegistry),
				Effect.provideService(InstanceManagerStateTag, instanceState),
				Effect.provideService(AccountDirectory, directory),
			),
		} satisfies ConfigSnapshot;
	}),
);

const CONFIG_PERSISTENCE_RETRY_DELAY = Duration.millis(500);

export const ConfigPersistenceLive = Layer.effect(
	ConfigPersistenceTag,
	Effect.gen(function* () {
		const snapshot = yield* ConfigSnapshotTag;
		const file = yield* DaemonConfigFile;
		const dirty = yield* Ref.make(false);
		const permits = yield* Semaphore.make(1);
		const requests = yield* Queue.dropping<void>(1);

		const flush = permits.withPermits(1)(
			Effect.gen(function* () {
				const shouldWrite = yield* Ref.getAndSet(dirty, false);
				if (!shouldWrite) return;

				yield* Effect.gen(function* () {
					const config = yield* snapshot.build;
					const section = Object.fromEntries(
						DaemonConfigKeys.filter((key) => key !== "debug").map((key) => [
							key,
							config[key],
						]),
					);
					yield* file.save(section);
				}).pipe(Effect.onError(() => Ref.set(dirty, true)));
			}).pipe(
				// Disk writes cannot be cancelled. Retain the permit until the
				// write completes, even when the requesting RPC disconnects.
				Effect.uninterruptible,
			),
		);

		const scheduleRetry = Effect.sleep(CONFIG_PERSISTENCE_RETRY_DELAY).pipe(
			Effect.andThen(Queue.offer(requests, void 0)),
			Effect.asVoid,
		);

		const logFlush = (options?: { retry?: boolean }) =>
			flush.pipe(
				Effect.catch((e) =>
					Effect.logWarning("Config persistence failed").pipe(
						Effect.annotateLogs("error", String(e)),
						Effect.andThen(options?.retry ? scheduleRetry : Effect.void),
					),
				),
			);

		const backgroundFlush = logFlush({ retry: true });
		const finalizerFlush = logFlush();

		const requestSave = Ref.set(dirty, true).pipe(
			Effect.andThen(Queue.offer(requests, void 0)),
			Effect.asVoid,
		);

		yield* Effect.forkScoped(
			Effect.gen(function* () {
				yield* Queue.take(requests);
				yield* Effect.sleep(Duration.millis(500));
				yield* Queue.clear(requests);
				yield* backgroundFlush;
			}).pipe(Effect.forever),
		);

		yield* Effect.addFinalizer(() => finalizerFlush);

		return {
			requestSave,
			flush,
		} satisfies ConfigPersistence;
	}),
);
