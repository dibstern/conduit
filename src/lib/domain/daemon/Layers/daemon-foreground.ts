import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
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
import { isDaemonRunning } from "../../../daemon/daemon-utils.js";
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
import { ConfigPersistenceTag } from "../Services/config-persistence-service.js";
import type { DaemonConfigFile } from "../Services/daemon-config-file.js";
import {
	commitDaemonRuntimeConfig,
	type DaemonConfigRefTag,
	type DaemonRuntimeConfig,
	makeDaemonConfigFromOptions,
} from "../Services/daemon-config-ref.js";
import {
	DaemonHandleTag,
	type EffectDaemonHandle,
} from "../Services/daemon-handle.js";
import { DaemonOrchestration } from "../Services/daemon-orchestration.js";
import { resolveDefaultStaticDir } from "../Services/daemon-static-dir.js";
import {
	type InstanceConfigWriteLockTag,
	type InstanceManagerState,
	InstanceManagerStateTag,
	persistInstanceState,
	requestManagedOpenCodeShutdown,
} from "../Services/instance-manager-service.js";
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
	makeDaemonLive,
	ShutdownSignalTag,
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
	addProject(directory: string, instanceId?: string): Promise<StoredProject>;
	getStatus(): DaemonStatus;
	getProjects(): ReadonlyArray<Readonly<StoredProject>>;
	getInstances(): ReadonlyArray<Readonly<OpenCodeInstance>>;
	removeProject(slug: string): Promise<void>;
	stop(): Promise<void>;
	/** Settles after teardown with the effective mode; a full stop overrides a concurrent restart. */
	readonly stopped: Promise<"restart" | "stop">;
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
		super(`Failed to flush foreground daemon: ${formatErrorDetail(cause)}`);
		this.name = "ForegroundDaemonStopError";
	}
}

const buildInitialRuntimeConfig = (
	options: DaemonOptions,
	persisted: DaemonConfig | null,
) => {
	const pinHash = options.pinHash ?? persisted?.pinHash ?? undefined;
	const keepAwakeCommand =
		options.keepAwakeCommand ?? persisted?.keepAwakeCommand ?? undefined;
	const keepAwakeArgs =
		options.keepAwakeArgs ?? persisted?.keepAwakeArgs ?? undefined;

	const tailscaleServeEnabled =
		options.tailscaleServe ?? persisted?.tailscaleServe ?? false;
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
		tailscaleServeEnabled,
		tailscaleServeCleanupPending:
			!tailscaleServeEnabled &&
			(persisted?.tailscaleServeCleanupPending === true ||
				(options.tailscaleServe === false &&
					persisted?.tailscaleServe === true)),
		keepAwake: options.keepAwake ?? persisted?.keepAwake ?? false,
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
		...(persisted?.pageTools !== undefined && {
			pageTools: persisted.pageTools,
		}),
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

const makeInitialStatus = (options: DaemonOptions): DaemonStatus => ({
	ok: true,
	uptime: 0,
	port: options.port ?? DEFAULT_PORT,
	host: options.host ?? "127.0.0.1",
	projectCount: 0,
	sessionCount: 0,
	clientCount: 0,
	pinEnabled: options.pinHash != null,
	tlsEnabled: options.tlsEnabled ?? false,
	keepAwake: options.keepAwake ?? false,
	keepAwakeCommand: null,
	projects: [],
});

type ForegroundRuntimeRequirements =
	| DaemonHandleTag
	| ConfigPersistenceTag
	| DaemonConfigRefTag
	| InstanceManagerStateTag
	| ProjectRegistryTag
	| ProjectRegistryWriteLockTag
	| InstanceConfigWriteLockTag
	| AccountDirectory
	| DaemonConfigFile
	| ProjectServices
	| ShutdownSignalTag
	| ProviderAdapters
	| DaemonOrchestration
	| PersistenceStore;

export async function startForegroundDaemon(
	options: DaemonOptions,
): Promise<ForegroundDaemonHandle> {
	if (options.logLevel) setLogLevel(options.logLevel);
	if (options.logFormat) setLogFormat(options.logFormat);

	const configDir = options.configDir ?? DEFAULT_CONFIG_DIR;
	const launchLogin = captureClaudeLaunchLogin(
		process.env,
		options.claudeConfigDir,
	);
	const loaded = loadDaemonConfigStartupResult(configDir);
	if (Result.isFailure(loaded) && loaded.failure._tag !== "NotFound") {
		throw loaded.failure;
	}
	const persisted = Result.isSuccess(loaded) ? loaded.success.config : null;
	const initialConfig = buildInitialRuntimeConfig(options, persisted);
	const socketPath = options.socketPath ?? join(configDir, "relay.sock");
	// Check before acquiring runtime resources or replacing a stale RPC socket.
	await new Promise<void>((ready, fail) => {
		const probe = createServer();
		probe.once("error", (error: NodeJS.ErrnoException) => {
			fail(
				error.code === "EADDRINUSE"
					? new ForegroundDaemonStartError({
							reason: `port ${initialConfig.port} is already in use (${initialConfig.host})`,
						})
					: error,
			);
		});
		probe.listen(initialConfig.port, initialConfig.host, () => {
			probe.close((error) => (error ? fail(error) : ready()));
		});
	});
	if (await isDaemonRunning(socketPath)) {
		throw new ForegroundDaemonStartError({
			reason: `a server is already running for ${configDir}`,
		});
	}
	mkdirSync(configDir, { recursive: true });
	setLogFile(join(configDir, "daemon.log"));

	let runtime: ManagedRuntime.ManagedRuntime<
		ForegroundRuntimeRequirements,
		unknown
	> | null = null;
	let handle: EffectDaemonHandle | null = null;
	let status = makeInitialStatus(options);
	let onboardingPort: number | null = null;
	let projects: ReadonlyArray<Readonly<StoredProject>> = [];
	let instances: ReadonlyArray<Readonly<OpenCodeInstance>> = [];
	let stopped = false;
	let refreshInFlight: Promise<void> | null = null;
	let stopInFlight: Promise<void> | null = null;
	let shutdownMode: "restart" | "stop" = "restart";
	let instanceState: Ref.Ref<InstanceManagerState> | undefined;
	let projectState: Ref.Ref<ProjectRegistryState> | undefined;
	const fullStopRequested = Effect.suspend(() =>
		instanceState === undefined
			? Effect.succeed(shutdownMode === "stop")
			: Ref.get(instanceState).pipe(
					Effect.map((state) => state.stopManagedProcesses === true),
				),
	);
	let settleStopped!: {
		resolve: (mode: "restart" | "stop") => void;
		reject: (error: unknown) => void;
	};
	const stopSettled = new Promise<"restart" | "stop">((resolve, reject) => {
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

	const refreshSnapshots = async () => {
		const current = requireRuntime();
		const snapshot = await runRuntimeEffect(
			current.runtime,
			Effect.all({
				status: current.handle.getStatus(),
				onboardingPort: current.handle.onboardingPort,
				projects: current.handle.getProjects(),
				instances: current.handle.getInstances(),
			}),
		);
		status = snapshot.status;
		onboardingPort = snapshot.onboardingPort;
		projects = snapshot.projects;
		instances = snapshot.instances;
	};

	const requestSnapshotRefresh = () => {
		if (
			refreshInFlight != null ||
			stopped ||
			runtime == null ||
			handle == null
		) {
			return;
		}
		refreshInFlight = refreshSnapshots()
			.catch(() => {
				// Foreground sync getters return the latest successful snapshot.
			})
			.finally(() => {
				refreshInFlight = null;
			});
	};

	const runHandleEffect = async <A, E>(
		effect: (handle: EffectDaemonHandle) => Effect.Effect<A, E>,
	) => {
		const current = requireRuntime();
		const result = await runRuntimeEffect(
			current.runtime,
			effect(current.handle),
		);
		await refreshSnapshots();
		return result;
	};

	const teardown = async (mode: "restart" | "stop") => {
		if (stopInFlight != null) return stopInFlight;
		const currentRuntime = runtime;
		if (currentRuntime == null || stopped) return;
		stopped = true;
		stopInFlight = (async () => {
			shutdownMode = mode;
			// The Deferred wakes shutdown once; a committed full stop remains authoritative.
			if (await runRuntimeEffect(currentRuntime, fullStopRequested)) {
				shutdownMode = "stop";
			}
			try {
				if (shutdownMode === "stop") {
					await runRuntimeEffect(
						currentRuntime,
						requestManagedOpenCodeShutdown,
					);
				}
				await runRuntimeEffect(
					currentRuntime,
					Effect.gen(function* () {
						yield* commitDaemonRuntimeConfig((config) => ({
							...config,
							shuttingDown: true,
						}));
						const persistence = yield* ConfigPersistenceTag;
						yield* persistence.requestSave;
						yield* persistence.flush;
					}),
				).catch((error: unknown) => {
					throw new ForegroundDaemonStopError(error);
				});
			} finally {
				await currentRuntime.dispose();
				runtime = null;
				handle = null;
			}
		})().finally(() => {
			stopInFlight = null;
		});
		stopInFlight.then(
			() => settleStopped.resolve(shutdownMode),
			settleStopped.reject,
		);
		return stopInFlight;
	};

	const mirrorRuntimeConfig = (config: DaemonRuntimeConfig) => {
		status = {
			...status,
			port: config.port,
			host: config.host,
			pinEnabled: config.pinHash !== null,
			tlsEnabled: config.tlsEnabled,
			keepAwake: config.keepAwake,
		};
	};
	const liveOptions: DaemonLiveOptions = {
		launchLogin,
		configDir,
		socketPath,
		staticDir: options.staticDir ?? resolveDefaultStaticDir(),
		initialConfig,
		configMirror: {
			set: (config) =>
				Effect.sync(() => {
					mirrorRuntimeConfig(config);
				}),
		},

		...(options.opencodeUrl !== undefined && {
			defaultOpencodeUrl: options.opencodeUrl,
		}),
		smartDefault: options.smartDefault ?? true,
		...(options.smartDefaultUrl !== undefined && {
			smartDefaultUrl: options.smartDefaultUrl,
		}),
		keepAwake: initialConfig.keepAwakeCommand
			? {
					command: initialConfig.keepAwakeCommand,
					...(initialConfig.keepAwakeArgs !== undefined && {
						args: [...initialConfig.keepAwakeArgs],
					}),
				}
			: {},
		persistedConfig: persisted ?? defaultDaemonConfig(),
		persistedConfigNeedsMigration:
			Result.isFailure(loaded) || loaded.success.needsMigration,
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
					if (yield* fullStopRequested) {
						// Read intent after request and project scopes have drained.
						const registered = projectState
							? Array.from(HashMap.values(yield* Ref.get(projectState)))
							: [];
						// Registrations include detached runners whose project never opened.
						yield* Effect.validate(
							registered,
							({ project }) =>
								stopRegisteredRunners(project.folders[0], configDir),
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
		makeDaemonLive(liveOptions).pipe(
			Layer.provide(NodePath.layer),
			Layer.provide(serverLease),
		),
	);
	try {
		handle = await runRuntimeEffect(runtime, DaemonHandleTag);
		instanceState = await runRuntimeEffect(runtime, InstanceManagerStateTag);
		projectState = await runRuntimeEffect(runtime, ProjectRegistryTag);
		await runRuntimeEffect(
			runtime,
			Effect.gen(function* () {
				const projects = yield* ProjectServices;
				const adapters = yield* ProviderAdapters;
				// The registry owns startup colour and repository-identity refreshes.
				yield* persistProjectRegistry;
				yield* persistInstanceState;
				// Settings retain their transitional persistence path.
				yield* (yield* ConfigPersistenceTag).requestSave;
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
				yield* (yield* ConfigPersistenceTag).flush;
			}),
		);
		await refreshSnapshots();
	} catch (error) {
		await runtime.dispose();
		runtime = null;
		handle = null;
		throw error;
	}
	// Signals preserve durable children; explicit RPC shutdown performs a full stop.
	runRuntimeEffect(runtime, Effect.flatMap(ShutdownSignalTag, Deferred.await))
		.then((mode) => teardown(mode))
		.catch(() => {
			// Runtime disposed before a signal arrived, or stop failed (reported via `stopped`).
		});

	return {
		get port() {
			return status.port;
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
		getStatus: () => {
			requestSnapshotRefresh();
			return status;
		},
		getProjects: () => {
			requestSnapshotRefresh();
			return projects;
		},
		getInstances: () => {
			requestSnapshotRefresh();
			return instances;
		},
		removeProject: (slug) => runHandleEffect((h) => h.removeProject(slug)),
		stop: () => teardown("stop"),
		stopped: stopSettled,
	};
}
