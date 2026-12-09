// Coalesces explicit config save requests and writes daemon.json snapshots to
// disk within 500 ms of the first request plus a final scope-close flush. Replaces the
// imperative persistConfig() / flushConfigSave() closures in daemon-main.ts.
import {
	Duration,
	Effect,
	Layer,
	Queue,
	Record,
	Ref,
	Schema,
	Semaphore,
} from "effect";
import { SCRATCH_PROJECT_SLUG } from "../../../contracts/scratch-project.js";
import { CurrentDaemonConfigSchema } from "../../../daemon/config-persistence.js";
import { AccountDirectory } from "../Services/account-directory.js";
import {
	type ConfigPersistence,
	ConfigPersistenceTag,
	type ConfigSnapshot,
	ConfigSnapshotTag,
} from "../Services/config-persistence-service.js";
import {
	DaemonConfigFile,
	type DaemonConfigSection,
} from "../Services/daemon-config-file.js";
import { DaemonConfigRefTag } from "../Services/daemon-config-ref.js";
import {
	DaemonSettings,
	daemonSettingsSection,
} from "../Services/daemon-settings.js";
import {
	InstanceManagerStateTag,
	persistedInstanceConfigs,
} from "../Services/instance-manager-service.js";
import {
	allProjects,
	ProjectRegistryTag,
	projectOrder,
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
	const order = yield* projectOrder;
	const directory = yield* AccountDirectory;
	const accounts = yield* directory.snapshot;
	const instanceState = yield* Ref.get(yield* InstanceManagerStateTag);
	const instances = persistedInstanceConfigs(accounts.accounts, instanceState);

	const snapshot = {
		pid: process.pid,
		...daemonSettingsSection(runtime),
		debug: false,
		...(order.length > 0 && { projectOrder: order }),
		projects: projects.map((project) => ({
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
		})),
		instances,
		accountDefaults: Record.getSomes(accounts.defaults),
		deletedAccounts: [...accounts.deleted],
	} satisfies DaemonConfigSection;
	// Snapshots remain complete decoded configs; only sections carry explicit clears.
	return yield* Schema.decodeUnknownEffect(CurrentDaemonConfigSchema)(
		Object.fromEntries(
			Object.entries(snapshot).filter(([, value]) => value !== undefined),
		),
	);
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
		const settings = yield* DaemonSettings;
		const dirty = yield* Ref.make(false);
		const permits = yield* Semaphore.make(1);
		const requests = yield* Queue.dropping<void>(1);

		const flush = permits.withPermits(1)(
			Effect.gen(function* () {
				const shouldWrite = yield* Ref.getAndSet(dirty, false);
				if (!shouldWrite) return;

				yield* Effect.gen(function* () {
					const config = yield* snapshot.build;
					yield* file.save({
						pid: config.pid,
						projectOrder: config.projectOrder,
						projects: config.projects,
						instances: config.instances,
						accountDefaults: config.accountDefaults,
						deletedAccounts: config.deletedAccounts,
					});
					// Read current settings under their lock, never from this snapshot.
					yield* settings.update((current) => current);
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
