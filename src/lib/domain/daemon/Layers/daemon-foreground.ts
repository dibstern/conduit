import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as NodePath from "@effect/platform-node/NodePath";
import {
	Data,
	Deferred,
	Effect,
	Exit,
	HashMap,
	Layer,
	ManagedRuntime,
	Ref,
	Result,
} from "effect";
import {
	type DaemonConfig,
	DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
	DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS,
	DEFAULT_AUTO_SETTLE_AFTER_DAYS,
	defaultDaemonConfig,
	loadDaemonConfigStartupResult,
} from "../../../daemon/config-persistence.js";
import type {
	DaemonOptions,
	DaemonStatus,
} from "../../../daemon/daemon-types.js";
import * as Failure from "../../../effect/failure-classification.js";
import { DEFAULT_CONFIG_DIR, DEFAULT_PORT } from "../../../env.js";
import { formatErrorDetail } from "../../../errors.js";
import { setLogFile, setLogFormat, setLogLevel } from "../../../logger.js";
import type { PersistenceStore } from "../../../persistence/effect/live.js";
import { captureClaudeLaunchLogin } from "../../../provider/claude/claude-sdk-env.js";
import { stopRegisteredRunners } from "../../../provider/runner/runner-retirement.js";
import { stopPtyHost } from "../../../terminal/pty-host-client.js";
import type { OpenCodeInstance, StoredProject } from "../../../types.js";
import type { AccountDirectory } from "../Services/account-directory.js";
import type { DaemonConfigFile } from "../Services/daemon-config-file.js";
import {
	DaemonHandleTag,
	type EffectDaemonHandle,
} from "../Services/daemon-handle.js";
import { DaemonOrchestration } from "../Services/daemon-orchestration.js";
import {
	DaemonSettings,
	makeDaemonConfigFromOptions,
} from "../Services/daemon-settings.js";
import { resolveDefaultStaticDir } from "../Services/daemon-static-dir.js";
import {
	type InstanceConfigWriteLockTag,
	type InstanceManagerStateTag,
	persistInstanceState,
} from "../Services/instance-manager-service.js";
import {
	childrenOutlive,
	KeeperLink,
	ShutdownSignalTag,
	selfListen,
} from "../Services/keeper-link.js";
import { OpenCodeUnavailableError } from "../Services/opencode-smart-default.js";
import {
	normalizeProjectDirectory,
	type ProjectRegistryState,
	ProjectRegistryTag,
	type ProjectRegistryWriteLockTag,
	persistProjectRegistry,
} from "../Services/project-registry-service.js";
import { ProjectServices } from "../Services/project-services.js";
import { ProviderAdapters } from "../Services/provider-adapters.js";
import {
	type DaemonLiveOptions,
	makeDaemonGenerationLive,
} from "./daemon-layers.js";

export { OpenCodeUnavailableError };

class ForegroundDaemonStartError extends Data.TaggedError(
	"ForegroundDaemonStartError",
)<{ readonly reason: string }> {
	override get message(): string {
		return `Conduit server cannot start: ${this.reason}.`;
	}
}

export interface ForegroundDaemonHandle {
	readonly port: number;
	readonly onboardingPort: number | null;
	/** Status once startup finished, readable after a stop; getStatus() reads the live daemon. */
	readonly startupStatus: DaemonStatus;
	addProject(directory: string, instanceId?: string): Promise<StoredProject>;
	getStatus(): Promise<DaemonStatus>;
	getProjects(): Promise<ReadonlyArray<Readonly<StoredProject>>>;
	getInstances(): Promise<ReadonlyArray<Readonly<OpenCodeInstance>>>;
	removeProject(slug: string): Promise<void>;
	stop(): Promise<void>;
	/** Settles once the daemon has stepped down. */
	readonly stopped: Promise<void>;
}

class ForegroundRuntimeUnavailableError extends Error {
	constructor(operation: string) {
		super(
			`Foreground daemon operation "${operation}" is not available until the daemon context is fully Effect-owned`,
		);
		this.name = "ForegroundRuntimeUnavailableError";
	}
}

class ForegroundDaemonStopError extends Error {
	constructor(cause: unknown) {
		super(`Failed to stop foreground daemon: ${formatErrorDetail(cause)}`);
		this.name = "ForegroundDaemonStopError";
	}
}

/** Choosing either self-managed setting leaves external mode. */
const initialExternalServe = (
	options: DaemonOptions,
	saved: Partial<DaemonConfig>,
) => {
	const externalServe =
		options.externalServe ??
		(options.tailscaleServe === undefined ? saved.externalServe : undefined);
	return externalServe && { externalServe };
};

const initialEnrollFrom = (
	{ enrollFrom }: DaemonOptions,
	saved: Partial<DaemonConfig>,
) => {
	const chosen = enrollFrom === undefined ? saved.enrollFrom : enrollFrom;
	return chosen && { enrollFrom: chosen };
};

const initialServe = (options: DaemonOptions, saved: Partial<DaemonConfig>) => {
	const tailscaleServeEnabled =
		options.tailscaleServe ?? saved.tailscaleServe ?? false;
	return {
		tailscaleServeEnabled,
		...initialExternalServe(options, saved),
		...initialEnrollFrom(options, saved),
		tailscaleServeCleanupPending:
			!tailscaleServeEnabled &&
			(saved.tailscaleServeCleanupPending === true ||
				(options.tailscaleServe === false && saved.tailscaleServe === true)),
	};
};

const buildInitialRuntimeConfig = (
	options: DaemonOptions,
	persisted: DaemonConfig | null,
) => {
	const pinHash = options.pinHash ?? persisted?.pinHash ?? undefined;
	const keepAwakeCommand =
		options.keepAwakeCommand ?? persisted?.keepAwakeCommand;
	const keepAwakeArgs = options.keepAwakeArgs ?? persisted?.keepAwakeArgs;
	const { pageTools, browserTools, sessionTools }: Partial<DaemonConfig> =
		persisted ?? {};

	return makeDaemonConfigFromOptions({
		port: options.port ?? persisted?.port ?? DEFAULT_PORT,
		host: options.host ?? "127.0.0.1",
		hostExplicit: options.host !== undefined,
		...(pinHash != null && { pinHash }),
		tlsEnabled:
			options.tlsEnabled ??
			persisted?.tls ??
			options.defaultTlsEnabled ??
			false,
		...initialServe(options, persisted ?? {}),
		keepAwake: options.keepAwake ?? persisted?.keepAwake ?? false,
		debug: persisted?.debug === true,
		...(persisted?.avatar !== undefined && { avatar: persisted.avatar }),
		autoSettleAfterDays:
			persisted?.autoSettleAfterDays === undefined
				? DEFAULT_AUTO_SETTLE_AFTER_DAYS
				: persisted.autoSettleAfterDays,
		autoArchiveAfterDays:
			persisted?.autoArchiveAfterDays === undefined
				? DEFAULT_AUTO_ARCHIVE_AFTER_DAYS
				: persisted.autoArchiveAfterDays,
		autoDeleteArchivedAfterDays:
			persisted?.autoDeleteArchivedAfterDays === undefined
				? DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS
				: persisted.autoDeleteArchivedAfterDays,
		...(persisted?.worktreeCleanup !== undefined && {
			worktreeCleanup: persisted.worktreeCleanup,
		}),
		...(persisted?.usageLimits !== undefined && {
			usageLimits: persisted.usageLimits,
		}),
		...(persisted?.snapshotBudget !== undefined && {
			snapshotBudget: persisted.snapshotBudget,
		}),
		...(persisted?.cursorUsageBinding !== undefined && {
			cursorUsageBinding: persisted.cursorUsageBinding,
		}),
		...(keepAwakeCommand !== undefined && { keepAwakeCommand }),
		...(keepAwakeArgs !== undefined && { keepAwakeArgs }),
		...(persisted?.newSessionProject !== undefined && {
			newSessionProject: persisted.newSessionProject,
		}),
		...(persisted?.pageBrowserPath !== undefined && {
			pageBrowserPath: persisted.pageBrowserPath,
		}),
		pageTools,
		browserTools,
		sessionTools,
		startTime: Date.now(),
	});
};

const runRuntimeEffect = <R, A, E>(
	runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
	effect: Effect.Effect<A, E, R>,
): Promise<A> =>
	new Promise((resolve, reject) => {
		runtime.runCallback(effect, {
			onExit: (exit) => {
				if (Exit.isSuccess(exit)) {
					resolve(exit.value);
					return;
				}
				reject(Failure.squashCause(exit.cause));
			},
		});
	});

type ForegroundRuntimeRequirements =
	| DaemonHandleTag
	| DaemonSettings
	| InstanceManagerStateTag
	| ProjectRegistryTag
	| ProjectRegistryWriteLockTag
	| InstanceConfigWriteLockTag
	| AccountDirectory
	| DaemonConfigFile
	| ProjectServices
	| KeeperLink
	| ShutdownSignalTag
	| ProviderAdapters
	| DaemonOrchestration
	| PersistenceStore;

export async function startForegroundDaemon(
	options: DaemonOptions,
	/** Under a Keeper, fromKeeper; an in-process daemon listens for itself. */
	keeperLink: (
		socketPath: string,
	) => Layer.Layer<KeeperLink | ShutdownSignalTag> = selfListen,
): Promise<ForegroundDaemonHandle> {
	if (options.logLevel) setLogLevel(options.logLevel);
	if (options.logFormat) setLogFormat(options.logFormat);

	const configDir = options.configDir ?? DEFAULT_CONFIG_DIR;
	const launchLogin = captureClaudeLaunchLogin(
		process.env,
		options.claudeConfigDir,
	);
	const readConfig = () => {
		const loaded = loadDaemonConfigStartupResult(configDir);
		if (Result.isFailure(loaded) && loaded.failure._tag !== "NotFound") {
			throw loaded.failure;
		}
		const persisted = Result.isSuccess(loaded) ? loaded.success.config : null;
		return {
			initialConfig: buildInitialRuntimeConfig(options, persisted),
			persistedConfig: persisted ?? defaultDaemonConfig(),
			persistedConfigNeedsMigration:
				Result.isFailure(loaded) || loaded.success.needsMigration,
		};
	};
	// Read now too, so a config that can't load fails Warm-up, not Takeover.
	const config = readConfig();
	const socketPath = options.socketPath ?? join(configDir, "relay.sock");
	mkdirSync(configDir, { recursive: true });

	let runtime: ManagedRuntime.ManagedRuntime<
		ForegroundRuntimeRequirements,
		unknown
	> | null = null;
	let handle: EffectDaemonHandle | null = null;
	let startupStatus: DaemonStatus;
	let onboardingPort: number | null = null;
	let stopped = false;
	let projectState: Ref.Ref<ProjectRegistryState> | undefined;
	let settleStopped!: {
		resolve: () => void;
		reject: (error: unknown) => void;
	};
	const stopSettled = new Promise<void>((resolve, reject) => {
		settleStopped = { resolve, reject };
	});
	// A failed stop is reported through `stopped`; don't also surface it as an unhandled rejection.
	stopSettled.catch(() => {});

	const requireRuntime = () => {
		if (runtime == null || handle == null || stopped) {
			throw new ForegroundRuntimeUnavailableError("runtime unavailable");
		}
		return { runtime, handle };
	};

	const runHandleEffect = async <A, E>(
		effect: (handle: EffectDaemonHandle) => Effect.Effect<A, E>,
	) => {
		const current = requireRuntime();
		return runRuntimeEffect(current.runtime, effect(current.handle));
	};

	// Step-down: the one path that stops the daemon, run once the request is decided.
	const stepDown = async (current: NonNullable<typeof runtime>) => {
		stopped = true;
		try {
			await runRuntimeEffect(
				current,
				Effect.gen(function* () {
					const settings = yield* DaemonSettings;
					yield* settings.update((config) => ({
						...config,
						shuttingDown: true,
					}));
				}),
			).catch((error: unknown) => {
				throw new ForegroundDaemonStopError(error);
			});
		} finally {
			await current.dispose();
			runtime = null;
			handle = null;
		}
	};

	const liveOptions: DaemonLiveOptions = {
		launchLogin,
		configDir,
		socketPath,
		staticDir: options.staticDir ?? resolveDefaultStaticDir(),
		...config,
		readConfig,
		...(options.opencodeUrl !== undefined && {
			defaultOpencodeUrl: options.opencodeUrl,
		}),
		smartDefault: options.smartDefault ?? true,
		...(options.smartDefaultUrl !== undefined && {
			smartDefaultUrl: options.smartDefaultUrl,
		}),
	};

	// A native file lock excludes concurrent owners even across a stale RPC socket.
	// SQLite releases it on process death; no process identity or stale lock cleanup is needed.
	const serverLease = Layer.effectDiscard(
		Effect.acquireRelease(
			Effect.try({
				try: () => {
					const lease = new DatabaseSync(
						join(configDir, "server.lock.sqlite"),
						{
							timeout: 0,
						},
					);
					try {
						lease.exec("BEGIN IMMEDIATE");
						// Only the lease holder writes daemon.log: two writers would each rotate it.
						setLogFile(join(configDir, "daemon.log"));
						return lease;
					} catch (cause) {
						lease.close();
						// node:sqlite reports the SQLite result code as errcode; the primary
						// code (low byte) is SQLITE_BUSY (5) or SQLITE_LOCKED (6).
						if (
							cause instanceof Error &&
							"errcode" in cause &&
							typeof cause.errcode === "number" &&
							[5, 6].includes(cause.errcode & 0xff)
						) {
							throw new ForegroundDaemonStartError({
								reason: `a server is already running for ${configDir}`,
							});
						}
						throw cause;
					}
				},
				catch: (cause) => cause,
			}),
			(lease) =>
				Effect.gen(function* () {
					if (!(yield* childrenOutlive)) {
						// Read intent after request and project scopes have drained.
						const registered = projectState
							? Array.from(HashMap.values(yield* Ref.get(projectState)))
							: [];
						// Registrations include detached runners whose project never opened.
						yield* Effect.validate(
							registered,
							({ project }) =>
								stopRegisteredRunners(project.folders[0], configDir, {
									_tag: "Explicit",
								}),
							{ concurrency: 4 },
						).pipe(
							Effect.orDie,
							Effect.ensuring(
								Effect.promise(() => stopPtyHost({ configDir, force: true })),
							),
						);
					}
				}).pipe(Effect.ensuring(Effect.sync(() => lease.close()))),
		),
	);
	runtime = ManagedRuntime.make(
		makeDaemonGenerationLive({
			...liveOptions,
			serverLease,
			keeperLink: keeperLink(socketPath),
		}).pipe(Layer.provide(NodePath.layer)),
	);
	try {
		handle = await runRuntimeEffect(runtime, DaemonHandleTag);
		// Startup runs once the generation serves, so a project slow to recover
		// doesn't hold the daemon. It ends by telling the Keeper it started: an
		// exit before that is a failed start, not a crash to restart from.
		projectState = await runRuntimeEffect(runtime, ProjectRegistryTag);
		await runRuntimeEffect(
			runtime,
			Effect.gen(function* () {
				const projects = yield* ProjectServices;
				const adapters = yield* ProviderAdapters;
				// The registry owns startup colour and repository-identity refreshes.
				yield* persistProjectRegistry;
				yield* persistInstanceState;
				// Persist CLI overrides and migrated settings before startup completes.
				yield* (yield* DaemonSettings).update((current) => current);
				// Every recovery project opens in its generation before the shared
				// pass starts. Starting them together avoids serial startup
				// waiting on a project that has not yet reached the barrier.
				yield* Effect.forEach(
					adapters.recoveryProjects,
					(slug) =>
						projects
							.open(slug)
							.pipe(
								Effect.catchCause((cause) =>
									Failure.isInterruptedOnly(cause)
										? Effect.failCause(cause)
										: adapters
												.projectFailed(slug)
												.pipe(
													Effect.andThen(
														Effect.logError(
															`Failed to recover project "${slug}"`,
															cause,
														),
													),
												),
								),
							),
					{
						concurrency: Math.max(1, adapters.recoveryProjects.length),
						discard: true,
					},
				);
				yield* adapters.recover;
				yield* (yield* DaemonOrchestration).start;
				yield* (yield* KeeperLink).started;
			}),
		);
		({ startupStatus, onboardingPort } = await runRuntimeEffect(
			runtime,
			Effect.all({
				startupStatus: handle.getStatus(),
				onboardingPort: handle.onboardingPort,
			}),
		));
	} catch (error) {
		await runtime.dispose();
		runtime = null;
		handle = null;
		throw error;
	}
	// A signal, a closed Keeper channel and a Shutdown all decide this one request.
	const serving = runtime;
	runRuntimeEffect(serving, Effect.flatMap(ShutdownSignalTag, Deferred.await))
		.then(() => stepDown(serving))
		.then(settleStopped.resolve, settleStopped.reject);

	return {
		get port() {
			return startupStatus.port;
		},
		get startupStatus() {
			return startupStatus;
		},
		get onboardingPort() {
			return onboardingPort;
		},
		addProject: (directory, instanceId) =>
			runHandleEffect((h) =>
				h.getProjects().pipe(
					Effect.flatMap((projects) => {
						const normalized = normalizeProjectDirectory(directory);
						const existing = projects.find(
							(project) =>
								normalizeProjectDirectory(project.folders[0]) === normalized,
						);
						return existing
							? Effect.succeed(existing)
							: h
									.saveProject({
										folders: [directory],
										...(instanceId !== undefined && { instanceId }),
									})
									.pipe(Effect.map((result) => result.project));
					}),
				),
			),
		getStatus: () => runHandleEffect((h) => h.getStatus()),
		getProjects: () => runHandleEffect((h) => h.getProjects()),
		getInstances: () => runHandleEffect((h) => h.getInstances()),
		removeProject: (slug) => runHandleEffect((h) => h.removeProject(slug)),
		// A stop asks as `conduit stop` does, so a Keeper decides it.
		stop: async () => {
			if (!stopped) {
				await runRuntimeEffect(
					requireRuntime().runtime,
					Effect.flatMap(KeeperLink, (link) => link.ask("stop")),
				);
			}
			return stopSettled;
		},
		stopped: stopSettled,
	};
}
