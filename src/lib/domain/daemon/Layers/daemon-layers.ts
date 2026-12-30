// Scoped layers for daemon process lifecycle: error handling
// and leaf drainable services (KeepAwake, VersionChecker, StorageMonitor, PortScanner).
// Finalizers remove process listeners / drain services to prevent leaks in tests.

import * as NodeCommandExecutor from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Data, Effect, HashMap, Layer, PubSub, Ref, Stream } from "effect";
import { accountsStateFromConfig } from "../../../account-directory.js";
import type { TlsCerts } from "../../../cli/tls.js";
import { MANAGED_OPENCODE_ACCOUNT_ID } from "../../../contracts/provider-instance.js";
import {
	type DaemonConfig,
	defaultDaemonConfig,
	migrateDaemonConfig,
} from "../../../daemon/config-persistence.js";
import {
	closeHttpServer,
	closeServerHandle,
	createHttpServer,
	createOnboardingServer,
} from "../../../daemon/daemon-lifecycle.js";
import { makeDaemonRpcSocketLayer } from "../../../daemon/daemon-rpc-server.js";
import { loadGlobalSettings } from "../../../daemon/global-settings.js";
import * as Failure from "../../../effect/failure-classification.js";
import { ENV, resolveTraceConfig } from "../../../env.js";
import type { PortBinding, PortEndpoint } from "../../../keeper/protocol.js";
import { startContentionMetrics } from "../../../persistence/contention-metrics.js";
import {
	makePersistenceDaemonLayer,
	PersistenceStore,
} from "../../../persistence/effect/live.js";
import { ClaudeAccountScopesLive } from "../../../provider/claude/claude-account-scopes.js";
import { makeClaudeSessionRunner } from "../../../provider/claude/claude-provider-runtime.js";
import {
	type ClaudeConfigDir,
	captureClaudeLaunchLogin,
} from "../../../provider/claude/claude-sdk-env.js";
import { CodexAccountResourcesLive } from "../../../provider/codex/codex-account-resources.js";
import { readCodexSessionIdentity } from "../../../provider/codex/codex-session-store.js";
import { CursorAccountResourcesLive } from "../../../provider/cursor/cursor-account-resources.js";
import type { ProjectShellEnvResolver } from "../../../provider/project-shell-env.js";
import { ServerBuildUpdateLive } from "../../../server/build-update.js";
import {
	BrowserRpcConnectionsLive,
	makeRoutedWsRpcServerLayer,
} from "../../../server/ws-rpc.js";
import type { ClaudeSdkSeam } from "../../../types.js";
import {
	EventRetentionSchedulerTag,
	makeEventRetentionSchedulerLive,
} from "../../persistence/Services/event-retention-scheduler.js";
import { makePortWatcherLive } from "../../persistence/Services/port-watcher.js";
import { makeRunLedgerSchedulerLive } from "../../persistence/Services/run-ledger-scheduler.js";
import { RateLimiterLive } from "../../project-services/Layers/rate-limiter-layer.js";
import { SessionWorkspaceLive } from "../../project-services/Layers/session-workspace-layer.js";
import { makeStatusPollerCoreLive } from "../../project-services/Layers/status-poller-layer.js";
import { AlertsLive } from "../../project-services/Services/alerts.js";
import { GoalStuckStopReactorLive } from "../../project-services/Services/goal-stuck-stop.js";
import {
	deleteEmptyInputDrafts,
	InputDraftsLive,
} from "../../project-services/Services/input-drafts.js";
import { ProviderTurnsLive } from "../../project-services/Services/provider-turn-service.js";
import { SessionEventBusLive } from "../../project-services/Services/session-event-bus.js";
import { makeOverridesStateLive } from "../../project-services/Services/session-overrides-state.js";
import { DaemonSessionSetupLive } from "../../project-services/Services/session-setup.js";
import { SessionWorkspaceRecoveryLive } from "../../project-services/Services/session-workspace.js";
import { SessionWorkspaceHintReactorLive } from "../../project-services/Services/session-workspace-hint.js";
import { AuthManagerFromConfigLive } from "../../server/Layers/auth-middleware.js";
import {
	DaemonHttpRequestHandlerTag,
	makeDaemonHttpRouterLive,
} from "../../server/Layers/http-router-layer.js";
import {
	BrowserCommandsLive,
	ProjectRpcContextsLive,
	ProjectRpcContextsTag,
	WebSocketProjectRouterLive,
	WebSocketRoutingLive,
} from "../../server/Layers/ws-routing-layer.js";
import {
	HttpServerRefLive,
	HttpServerRefTag,
} from "../../server/Services/http-server-ref.js";
import { PushNotificationManagerLive } from "../../server/Services/push-service.js";
import { AdmissionLive } from "../Services/admission.js";
import { DaemonHandleLive } from "../Services/daemon-handle.js";
import {
	DaemonLifecycleContextLive,
	DaemonLifecycleContextTag,
} from "../Services/daemon-lifecycle-context.js";
import {
	DaemonEvent,
	DaemonEventBusLive,
	DaemonEventBusTag,
} from "../Services/daemon-pubsub.js";
import { DaemonSessionQueryLive } from "../Services/daemon-session-reader.js";
import { DaemonSettings } from "../Services/daemon-settings.js";
import { makeDaemonStateLive } from "../Services/daemon-state.js";
import { DaemonTurnsLive } from "../Services/daemon-turns.js";
import { EventLoopBlockMonitorLive } from "../Services/event-loop-delay.js";
import { InstanceHealthCheckLive } from "../Services/instance-health-service.js";
import {
	ManagedOpenCodeLifecycleLive,
	makeInstanceManagerStateLive,
} from "../Services/instance-manager-service.js";
import {
	KeeperLink,
	type ShutdownSignalTag,
	selfListen,
} from "../Services/keeper-link.js";
import { McpAccessLive } from "../Services/mcp-access.js";
import {
	type OpenCodeInstances,
	OpenCodeInstancesTag,
} from "../Services/opencode-instances-service.js";
import { makeOpenCodeProjectStreamsLive } from "../Services/opencode-project-streams.js";
import { OpenCodeSessionIdsLive } from "../Services/opencode-session-ids.js";
import {
	allProjects,
	makeProjectRegistryFromConfigLive,
	makeProjectRegistryLive,
	ProjectRegistryTag,
} from "../Services/project-registry-service.js";
import type { PollerTimings } from "../Services/project-services.js";
import { ProviderAdapters } from "../Services/provider-adapters.js";
import { SessionActivityDaemonLive } from "../Services/session-activity.js";
import { SessionDiffLive } from "../Services/session-diff.js";
import {
	makeSharedSessionDirectoryLive,
	SessionDirectory,
} from "../Services/session-directory.js";
import { SessionGit, SessionGitLive } from "../Services/session-git.js";
import { SessionManagerOwnerLive } from "../Services/session-manager-owner.js";
import {
	SessionOrchestration,
	SessionOrchestrationLive,
} from "../Services/session-orchestration.js";
import { WorkerActivityLive } from "../Services/worker-activity.js";
import { WorkerPoolLive } from "../Services/worker-pool.js";
import { WorkingTreeEditsLive } from "../Services/working-tree-edits.js";
import { WorktreeCleanupQueueLive } from "../Services/worktree-cleanup-service.js";
import { AccountPictureLive } from "./account-picture-layer.js";
import { makeAccountResourceScopesLive } from "./account-resource-scopes-layer.js";
import { AskAlertsLive } from "./ask-alerts-layer.js";
import { AutoSettleLive } from "./auto-settle-layer.js";
import { makeBrowserTabsLive } from "./browser-tabs-layer.js";
import { CategorySetLive } from "./category-set-layer.js";
import { DaemonConfigFileLive } from "./daemon-config-file-layer.js";
import { DaemonOrchestrationLive } from "./daemon-orchestration-layer.js";
import { DaemonSettingsLive } from "./daemon-settings-layer.js";
import { makeDaemonSharedStoreLayer } from "./daemon-shared-store-layer.js";
import {
	DaemonWsRpcHandlersLive,
	DaemonWsRpcHandlersTag,
} from "./daemon-ws-rpc-layer.js";
import {
	EnvironmentAccessLive,
	EnvironmentAccessTag,
} from "./environment-access-layer.js";
import { FolderTimelineEvictionLive } from "./folder-timeline-eviction-layer.js";
import { makeHostedTerminalsLive } from "./hosted-terminals-layer.js";
import {
	KeepAwakeLive,
	keepAwakeCommandPrepare,
	keepAwakeFollow,
} from "./keep-awake-layer.js";
import { LaunchRecoveryLive } from "./launch-recovery-layer.js";
import { McpWebhooksLive } from "./mcp-webhooks-layer.js";
import { MessageSurfacingSettingsLive } from "./message-surfacing-settings-layer.js";
import { OpenCodeInstancesLive } from "./opencode-instances-layer.js";
import { OwnerScopesLive } from "./owner-scopes-layer.js";
import {
	makePageBrowserInstallLive,
	testPageBrowserInstallOptions,
} from "./page-browser-install-layer.js";
import { makePageBrowserLive } from "./page-browser-layer.js";
import { PageToolLive } from "./page-tool-layer.js";
import { PinoLoggerLive } from "./pino-logger-layer.js";
import { PortScannerLive, PortScannerTag } from "./port-scanner-layer.js";
import { makePreviewGateLive } from "./preview-gate-layer.js";
import { ProjectContextLive } from "./project-context-layer.js";
import { makeProjectServicesLive } from "./project-services-layer.js";
import {
	makeProjectShellEnvLive,
	ProjectShellEnvTag,
} from "./project-shell-env-layer.js";
import { makeProviderAdaptersLive } from "./provider-adapters-layer.js";
import {
	StorageMonitorLive,
	StorageMonitorTag,
} from "./storage-monitor-layer.js";
import { SubprocessLive } from "./subprocess-layer.js";
import {
	TailscaleCliLive,
	TailscaleServeLive,
	tailscaleServePrepare,
} from "./tailscale-serve-layer.js";
import { EnsureCertsLive, TlsCertLive, TlsCertTag } from "./tls-cert-layer.js";
import { makeDaemonTracingLive } from "./tracing.js";
import { UsageLive } from "./usage-layer.js";
import { UserAvatarLive } from "./user-avatar-layer.js";
import {
	VersionCheckerLive,
	VersionCheckerTag,
} from "./version-checker-layer.js";
import { WorktreeCleanupLive } from "./worktree-cleanup-layer.js";
import { makeWorktreeLive } from "./worktree-layer.js";

export class DaemonLifecycleLayerError extends Data.TaggedError(
	"DaemonLifecycleLayerError",
)<{
	operation: string;
	cause: unknown;
}> {
	get message(): string {
		let inner: string;
		if (this.cause instanceof Error) inner = this.cause.message;
		else if (Failure.isCause(this.cause))
			inner = Failure.renderCause(this.cause);
		else {
			try {
				inner = String(this.cause);
			} catch {
				inner = "unknown error";
			}
		}
		return `${this.operation} failed: ${inner}`;
	}
}

const loggedFinalizerPromise = (operation: string, run: () => Promise<void>) =>
	Effect.tryPromise({
		try: run,
		catch: (cause) => new DaemonLifecycleLayerError({ operation, cause }),
	}).pipe(
		Effect.catch((error) =>
			Effect.logError(`${operation} failed during shutdown`, error),
		),
	);

const closeLifecycleServer = (operation: string, close: () => Promise<void>) =>
	loggedFinalizerPromise(operation, close);

/**
 * Attaches unhandledRejection/uncaughtException handlers.
 * Finalizer removes them to prevent listener leaks.
 */
export const ProcessErrorHandlerLayer = Layer.effectDiscard(
	Effect.gen(function* () {
		const onUnhandled = (reason: unknown) => {
			console.error("[daemon] Unhandled rejection:", reason);
		};
		const onUncaught = (err: Error) => {
			console.error("[daemon] Uncaught exception:", err);
		};

		process.on("unhandledRejection", onUnhandled);
		process.on("uncaughtException", onUncaught);

		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				process.removeListener("unhandledRejection", onUnhandled);
				process.removeListener("uncaughtException", onUncaught);
			}),
		);
	}),
);

// Leaf Service Layers (Effect-native)
// These delegate to the pure Effect Layer factories defined in the *-layer.ts
// modules. The old imperative-class bridge layers have been removed.

/**
 * VersionChecker layer — uses the pure Effect VersionCheckerLive layer.
 * Background fiber checks periodically and broadcasts updates.
 */
export const makeVersionCheckerLive = (
	config: Parameters<typeof VersionCheckerLive>[0],
) => VersionCheckerLive(config);

/**
 * StorageMonitor layer — uses the pure Effect StorageMonitorLive layer.
 * Background fiber checks disk usage and evicts when above high-water mark.
 */
export const makeStorageMonitorLive = (
	config: Parameters<typeof StorageMonitorLive>[0],
) => StorageMonitorLive(config);

/**
 * PortScanner layer — uses the pure Effect PortScannerLive layer.
 * Background fiber scans ports with hysteresis-based removal.
 */
export const makePortScannerLive = (
	config: Parameters<typeof PortScannerLive>[0],
) => PortScannerLive(config);

/** Shut down adapters while project borrows and their sinks remain live. */
export const DaemonWiringLive: Layer.Layer<never, never, ProviderAdapters> =
	Layer.effectDiscard(
		Effect.gen(function* () {
			const adapters = yield* ProviderAdapters;
			yield* Effect.addFinalizer(() => adapters.shutdown);
		}),
	);

/**
 * Hand SessionOrchestration to the provider adapters for in-session tools.
 * Late-bound because SessionOrchestration reads threads through the adapters.
 */
export const SessionToolsWiringLive: Layer.Layer<
	never,
	never,
	ProviderAdapters | SessionOrchestration
> = Layer.effectDiscard(
	Effect.gen(function* () {
		const adapters = yield* ProviderAdapters;
		yield* adapters.bindSessionOrchestration(yield* SessionOrchestration);
	}),
);

/** The served chain: the leaf cert, then the CA when there is one. */
const certChain = (certs: TlsCerts): { key: Buffer; cert: Buffer } => ({
	key: certs.key,
	cert: certs.caCertPem
		? Buffer.concat([certs.cert, Buffer.from("\n"), certs.caCertPem])
		: certs.cert,
});

/** The main server, routed to the request handler and closed with the layer. */
const mainServer = (certs: TlsCerts | null) =>
	Effect.gen(function* () {
		const ctx = yield* DaemonLifecycleContextTag;
		const httpServerRef = yield* HttpServerRefTag;
		ctx.router = yield* DaemonHttpRequestHandlerTag;
		const main = createHttpServer(ctx, certs ? certChain(certs) : undefined);
		yield* Ref.set(httpServerRef, ctx.upgradeServer ?? main);
		yield* Effect.addFinalizer(() =>
			closeLifecycleServer("closeHttpServer", () => closeHttpServer(ctx)).pipe(
				Effect.andThen(Ref.set(httpServerRef, null)),
				Effect.andThen(
					Effect.sync(() => {
						ctx.router = null;
					}),
				),
			),
		);
		return main;
	});

/** With TLS, the onboarding server, closed with the layer. */
const onboardingServer = (staticDir: string) =>
	Effect.gen(function* () {
		const ctx = yield* DaemonLifecycleContextTag;
		const tls = yield* TlsCertTag;
		if (!tls.certs) return null;
		const onboarding = yield* Effect.tryPromise({
			try: () =>
				createOnboardingServer(ctx, {
					staticDir,
					caRootPath: tls.caRootPath,
					caCertDer: tls.caCertDer,
				}),
			catch: (cause) =>
				new DaemonLifecycleLayerError({
					operation: "createOnboardingServer",
					cause,
				}),
		});
		yield* Effect.addFinalizer(() =>
			closeLifecycleServer("closeOnboardingServer", () =>
				closeServerHandle(onboarding).then(() => {
					ctx.onboardingServer = null;
				}),
			),
		);
		return onboarding;
	});

/**
 * A port the link couldn't get fails the start, and one it couldn't move is
 * logged and kept; the served ones go to ctx and the config.
 */

const recordBindings = (bindings: Partial<Record<PortEndpoint, PortBinding>>) =>
	Effect.gen(function* () {
		const ctx = yield* DaemonLifecycleContextTag;
		const settings = yield* DaemonSettings;
		for (const [endpoint, binding] of Object.entries(bindings)) {
			if (!("port" in binding))
				return yield* new DaemonLifecycleLayerError({
					operation: `listen on the ${endpoint} port`,
					cause: new Error(binding.bindError),
				});
			if (binding.bindError)
				yield* Effect.logError(
					`Could not move the ${endpoint} port: ${binding.bindError}; it stays on ${binding.port}`,
				);
		}
		ctx.mainPort =
			bindings.main && "port" in bindings.main ? bindings.main.port : 0;
		ctx.onboardingPort =
			bindings.onboarding && "port" in bindings.onboarding
				? bindings.onboarding.port
				: null;
		yield* settings.update((c) => ({ ...c, port: ctx.mainPort }));
	});

/**
 * The daemon's HTTP endpoints, not yet served: the main server (TLS with its
 * plain-HTTP redirect when certs exist) and, with TLS, the onboarding server.
 */
export const HttpServersLive = (staticDir: string) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			yield* mainServer((yield* TlsCertTag).certs);
			yield* onboardingServer(staticDir);
		}),
	);

/**
 * Serves the HTTP endpoints, built after the rest of the generation: a
 * connection reaches it only once every layer is up, its WebSocket upgrade
 * handler included. The Keeper link puts them on their ports; a port it can't
 * get fails the start. Tailscale Serve then points at the port main got.
 */
export const ServeLive = TailscaleServeLive.pipe(
	Layer.provideMerge(
		Layer.effectDiscard(
			Effect.gen(function* () {
				const ctx = yield* DaemonLifecycleContextTag;
				const { port, host } = yield* (yield* DaemonSettings).get;
				if (!ctx.httpServer)
					return yield* Effect.die("ServeLive is built after HttpServersLive");
				const bindings = yield* (yield* KeeperLink).serve({
					main: { server: ctx.httpServer, port, host },
					...(ctx.onboardingServer && {
						onboarding: {
							server: ctx.onboardingServer,
							// bindTarget moves it to the port after the one main got.
							port: port === 0 ? 0 : port + 1,
							host,
						},
					}),
				});
				yield* recordBindings(bindings);
				const access = yield* Effect.serviceOption(EnvironmentAccessTag);
				if (access._tag === "Some")
					yield* access.value.bound(verifiedPort(bindings.main));
			}),
		),
	),
);

/** Local clients use the browser RPC contract and handler layer. */
export const DaemonRpcServerLive = Layer.effectDiscard(
	Effect.gen(function* () {
		const ctx = yield* DaemonLifecycleContextTag;
		const handlers = yield* DaemonWsRpcHandlersTag;
		const directory = yield* SessionDirectory;
		const resolveRpcContext = yield* ProjectRpcContextsTag;
		const server = makeDaemonRpcSocketLayer(
			ctx.socketPath,
			makeRoutedWsRpcServerLayer(resolveRpcContext, handlers).pipe(
				Layer.provide(Layer.succeed(SessionDirectory, directory)),
			),
			{
				onClientCountChange: (count) => {
					ctx.clientCount = count;
				},
			},
		);
		yield* Layer.build(server).pipe(
			Effect.mapError(
				(cause) =>
					new DaemonLifecycleLayerError({ operation: "startRpcServer", cause }),
			),
		);
	}),
);

/**
 * Options for composing the full DaemonLive layer.
 *
 * Simplified from the original DaemonLiveOptions — fields that are now
 * provided by Layers (keepAwake config, versionCheck config, storageMon
 * config, configPath) have been moved to DaemonOptions or
 * are derived internally. Only server lifecycle context (still imperative)
 * and optional background service configs remain.
 */
export interface DaemonLiveOptions {
	/** Launch login captured before the legacy startup environment mutation. */
	launchLogin?: ClaudeConfigDir;
	// Server lifecycle (still partially imperative — AP-38 deferred)
	staticDir: string;

	/** Full runtime config snapshot used to seed DaemonSettings. */
	initialConfig: DaemonSettings;

	// Background services — Effect-native config types (all optional for phased migration)
	versionCheck?: Parameters<typeof VersionCheckerLive>[0];
	storageMon?: Parameters<typeof StorageMonitorLive>[0];
	portScanner?: Parameters<typeof PortScannerLive>[0];
	defaultOpencodeUrl?: string;
	smartDefault?: boolean;
	smartDefaultUrl?: string;

	// DaemonOptions-derived values (computed by caller from DaemonOptions)
	configDir: string;
	socketPath: string;

	/** Already decoded startup snapshot; seeds the project and instance registries. */
	persistedConfig?: DaemonConfig;
	/** Computed while loading that snapshot, before normalization discards the old values. */
	persistedConfigNeedsMigration?: boolean;
	/** Reads those three again at Takeover: the serving generation can save settings during Warm-up. */
	readConfig?: () => Pick<
		DaemonLiveOptions,
		"initialConfig" | "persistedConfig" | "persistedConfigNeedsMigration"
	>;
	/** Taken first at Takeover, before the store opens. In-process test daemons share no lease. */
	serverLease?: Layer.Layer<never, unknown, ShutdownSignalTag>;
	/** How the daemon reaches its fixed endpoints: fromKeeper under a Keeper; selfListen by default. */
	keeperLink?: Layer.Layer<KeeperLink | ShutdownSignalTag>;
	/** Test seam: an in-process Claude SDK for the provider adapters and every project. */
	claudeSdk?: ClaudeSdkSeam;
	/** Test seam: stands in for every OpenCode server the daemon reaches. */
	openCodeInstances?: OpenCodeInstances;
	/** Test seam: stands in for project shell environment capture and readiness. */
	shellEnv?: ProjectShellEnvResolver;
	/** Test seam: shortened poll intervals and SSE grace/staleness, so gating runs in test time. */
	pollerTimings?: PollerTimings;
	/** Test seam: how long a Browser Tab may sit unused before it closes. */
	browserTabIdleCloseMs?: number;
}

/** A test's Claude SDK also answers the capability and usage probes, so no real Claude runs. */
const claudeProbeQuery = (sdk: ClaudeSdkSeam | undefined) =>
	sdk ? { queryFactory: sdk.query } : {};

/**
 * Warm-up: the layers a Daemon Generation builds before Takeover (ADR-0020). A next
 * generation builds them while the old one still serves, so each must stay inside
 * this process. RIn = never rejects a layer that needs the store, Daemon Settings or
 * any other Takeover service. Types can't see a layer that opens a file, socket or
 * child process itself, so this list admits only in-process state.
 */
const makeDaemonWarmUpLive = ({
	configDir,
	socketPath,
	keeperLink,
}: DaemonLiveOptions) =>
	Layer.mergeAll(
		PinoLoggerLive,
		keeperLink ?? selfListen(socketPath),
		SessionActivityDaemonLive.pipe(
			Layer.provideMerge(Layer.merge(DaemonEventBusLive, SessionEventBusLive)),
		),
		BrowserRpcConnectionsLive,
		DaemonLifecycleContextLive(socketPath),
		makeDaemonStateLive({ configDir, socketPath }),
		HttpServerRefLive,
		// One alert feed for the daemon: every project's services publish to it,
		// so a tab on any project hears completions from all of them (82tn.12).
		AlertsLive,
		WorktreeCleanupQueueLive,
		// One send limiter for the daemon, keyed by tab, as t3code keeps its limits
		// server-wide (apps/server/src/server.ts:375). Process-fake benchmarks lift it.
		RateLimiterLive({
			maxRequests:
				process.env["NODE_ENV"] === "test" &&
				process.send &&
				process.env["CONDUIT_TEST_CLAUDE_QUERY_MODULE"]
					? 10_000
					: 5,
			windowMs: 10_000,
		}),
	) satisfies Layer.Layer<never, unknown, never>;

/**
 * A Daemon Generation: Warm-up's layers, then Takeover's once the Keeper says to
 * take over (without a Keeper, at once), on the config read at that moment. It
 * serves last.
 */
export const makeDaemonGenerationLive = (options: DaemonLiveOptions) =>
	ServeLive.pipe(
		Layer.provideMerge(
			Layer.unwrap(
				Effect.gen(function* () {
					yield* (yield* KeeperLink).takeOver;
					return makeDaemonLive({ ...options, ...options.readConfig?.() });
				}),
			),
		),
		Layer.provideMerge(makeDaemonWarmUpLive(options)),
	);

/**
 * Compose all daemon lifecycle Layers into a single Layer using tiered
 * `Layer.provideMerge` composition.
 *
 * Tiers (AP-37 / AP-R2-16):
 *   Tier 0 — Foundation: independent Layers with no inter-dependencies
 *   Tier 1 — Services: Layers that depend on foundation Tags
 *   Tier 2 — Registries: state containers and factories
 *   Tier 3 — Servers: imperative server lifecycle (still takes DaemonLifecycleContext)
 *   Tier 4 — Background: optional background service fibers
 *   Tier 5 — Scoped fibers: discovery, WS routing (need registries + config)
 *
 * Each tier uses `Layer.provideMerge` so downstream tiers can access
 * upstream Tags without re-providing them. Scope finalizers run in
 * reverse order on shutdown. These tiers are Takeover, built on Warm-up's
 * layers.
 */
const makeDaemonLive = (options: DaemonLiveOptions) => {
	const { configDir } = options;
	const launchLogin =
		options.launchLogin ?? captureClaudeLaunchLogin(process.env);
	const accountsState = accountsStateFromConfig(
		options.persistedConfig ?? defaultDaemonConfig(),
		launchLogin,
	);
	const configMigration =
		options.persistedConfig === undefined
			? Layer.empty
			: Layer.effectDiscard(
					migrateDaemonConfig(
						options.persistedConfig,
						configDir,
						options.persistedConfigNeedsMigration ?? false,
					),
				);
	const storageStartup = makeDaemonSharedStoreLayer(
		configDir,
		options.persistedConfig ?? defaultDaemonConfig(),
	).pipe(
		Layer.provideMerge(configMigration),
		Layer.provide(options.serverLease ?? Layer.empty),
	);

	// Tier 0: Foundation (no inter-dependencies)
	// These Layers have zero dependencies on other Tags. They form the base
	// of the Layer stack that all subsequent tiers build on.
	const configFile = DaemonConfigFileLive(configDir);
	const keepAwake = KeepAwakeLive(options.initialConfig).pipe(
		Layer.provide(NodeCommandExecutor.layer),
		Layer.provide(NodeFileSystem.layer),
	);
	const settings = Layer.unwrap(
		Effect.gen(function* () {
			return DaemonSettingsLive(
				options.initialConfig,
				[yield* tailscaleServePrepare, yield* keepAwakeCommandPrepare],
				[yield* keepAwakeFollow],
			);
		}),
	).pipe(
		Layer.provideMerge(Layer.mergeAll(configFile, TailscaleCliLive, keepAwake)),
	);
	const foundation = Layer.mergeAll(
		// Its warnings reach stdout until the server lease opens daemon.log.
		EventLoopBlockMonitorLive,
		SubprocessLive,
		Layer.effectDiscard(
			Effect.acquireRelease(Effect.sync(startContentionMetrics), (metrics) =>
				Effect.tryPromise(async () => {
					await metrics?.close();
				}).pipe(
					Effect.catch((error) =>
						Effect.logError("Contention metrics shutdown failed", error),
					),
				),
			),
		),
		makeDaemonTracingLive(resolveTraceConfig(configDir)),
		settings,
		InstanceHealthCheckLive,
		ProcessErrorHandlerLayer,
		configFile,
	).pipe(Layer.provideMerge(storageStartup));

	// These Layers depend on Tags from Tier 0 (primarily DaemonSettings).
	// Layer.provideMerge makes Tier 0 Tags available AND passes them through.
	//
	// TlsCertLive depends on both DaemonSettings (Tier 0) and EnsureCertsTag.
	// EnsureCertsLive is provided to TlsCertLive directly (intra-tier dependency).
	const tlsCertWithDeps = TlsCertLive(configDir).pipe(
		Layer.provide(EnsureCertsLive),
	);
	const services = Layer.mergeAll(
		Layer.suspend(() => makeOverridesStateLive(loadGlobalSettings(configDir))),
		CategorySetLive(configDir),
		AuthManagerFromConfigLive,
		EnvironmentAccessLive(configDir),
		WorkerPoolLive(configDir),
		tlsCertWithDeps,
		EnsureCertsLive,
		PushNotificationManagerLive(configDir),
		options.shellEnv
			? Layer.succeed(ProjectShellEnvTag, options.shellEnv)
			: makeProjectShellEnvLive(),
		makeAccountResourceScopesLive(),
		AdmissionLive,
	).pipe(Layer.provideMerge(foundation));

	const versionCheckLayer = options.versionCheck
		? makeVersionCheckerLive(options.versionCheck)
		: Layer.succeed(VersionCheckerTag, {
				getLatestKnown: () => Effect.succeed(null),
				getCurrentVersion: () => Effect.succeed("unknown"),
			});
	const portScannerLayer = options.portScanner
		? makePortScannerLive(options.portScanner)
		: Layer.succeed(PortScannerTag, {
				getKnownPorts: () => Effect.succeed(new Set<number>()),
				scanNow: () => Effect.succeed({ discovered: [], lost: [], active: [] }),
			});
	const auxiliaryServices = Layer.merge(
		versionCheckLayer,
		portScannerLayer,
	).pipe(Layer.provideMerge(services));

	// Compose registry layers explicitly to preserve type information.
	const projectRegistryLayer = options.persistedConfig
		? makeProjectRegistryFromConfigLive(
				options.persistedConfig.projects,
				options.persistedConfig.projectOrder,
			)
		: makeProjectRegistryLive();
	const instanceManagerOptions = {
		launchLogin,
		accountsState: {
			...accountsState,
			// OpenCode startup owns creating its managed default and its metadata.
			accounts: accountsState.accounts.filter(
				(account) =>
					account.id !== MANAGED_OPENCODE_ACCOUNT_ID ||
					options.persistedConfig?.instances?.some(
						({ id }) => id === account.id,
					),
			),
		},
		...(options.defaultOpencodeUrl !== undefined && {
			defaultOpencodeUrl: options.defaultOpencodeUrl,
		}),
		...(options.smartDefault !== undefined && {
			smartDefault: options.smartDefault,
		}),
		...(options.smartDefaultUrl !== undefined && {
			smartDefaultUrl: options.smartDefaultUrl,
		}),
	};
	const instanceManagerLayer = makeInstanceManagerStateLive(
		undefined,
		options.persistedConfig?.instances ?? [],
		instanceManagerOptions,
	);

	const registryBase = Layer.merge(
		projectRegistryLayer,
		instanceManagerLayer,
	).pipe(Layer.provideMerge(auxiliaryServices));
	const registryState = Layer.merge(
		CursorAccountResourcesLive(configDir),
		CodexAccountResourcesLive(configDir),
	).pipe(Layer.provideMerge(registryBase));

	const accountScopes = ClaudeAccountScopesLive(
		configDir,
		claudeProbeQuery(options.claudeSdk),
	).pipe(Layer.provideMerge(registryState));
	const withAvatar = UserAvatarLive.pipe(
		Layer.provide(AccountPictureLive),
		Layer.provideMerge(accountScopes),
	);
	const withManagedOpenCodeServers = ManagedOpenCodeLifecycleLive(
		configDir,
	).pipe(Layer.provideMerge(withAvatar));

	// The one owner of Conduit's map onto OpenCode's own session ids (82tn.80).
	const withOpenCodeSessionIds = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			return OpenCodeSessionIdsLive.pipe(
				Layer.provide(Layer.succeedContext(store)),
			);
		}),
	).pipe(Layer.provideMerge(withManagedOpenCodeServers));
	const withOpenCodeInstances = (
		options.openCodeInstances
			? Layer.succeed(OpenCodeInstancesTag, options.openCodeInstances)
			: OpenCodeInstancesLive
	).pipe(Layer.provideMerge(withOpenCodeSessionIds));
	const withSessionDirectory = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			return makeSharedSessionDirectoryLive.pipe(
				Layer.provide(Layer.succeedContext(store)),
			);
		}),
	).pipe(Layer.provideMerge(withOpenCodeInstances));
	// Each registered project's OpenCode stream lives in its owner scope (82tn.16).
	const withOwnerScopes = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			const registry = yield* ProjectRegistryTag;
			return makeOpenCodeProjectStreamsLive(() =>
				[...HashMap.values(Ref.getUnsafe(registry))].map(
					({ project }) => project,
				),
			).pipe(Layer.provide(Layer.succeedContext(store)));
		}),
	).pipe(
		Layer.provideMerge(
			OwnerScopesLive.pipe(Layer.provideMerge(withSessionDirectory)),
		),
	);
	const withProjectContext = ProjectContextLive.pipe(
		Layer.provideMerge(withOwnerScopes),
	);
	const withInputDrafts = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			yield* deleteEmptyInputDrafts().pipe(Effect.provide(store));
			return InputDraftsLive.pipe(Layer.provide(Layer.succeedContext(store)));
		}),
	).pipe(Layer.provideMerge(withProjectContext));
	// One PortWatcher per daemon (CONTRACT.md 8.7), serving every registered project's sessions.
	// One watcher, one alarm scheduler, one retention scheduler and one status poller per daemon,
	// serving registered projects' sessions; retention and the poller run once at start, so a
	// project no tab opens is reclaimed and settled too.
	const withPortWatcher = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			const registry = yield* ProjectRegistryTag;
			const served = allProjects.pipe(
				Effect.map((projects) => projects.map(({ slug }) => slug)),
				Effect.provideService(ProjectRegistryTag, registry),
			);
			return Layer.merge(
				makePortWatcherLive(
					(sessionId) =>
						readCodexSessionIdentity(configDir, sessionId)?.threadId,
					served,
				),
				makeRunLedgerSchedulerLive(served),
			).pipe(
				Layer.merge(
					makeStatusPollerCoreLive(options.pollerTimings?.statusPollerInterval),
				),
				Layer.merge(
					Layer.effectDiscard(
						Effect.flatMap(EventRetentionSchedulerTag, (s) => s.kick),
					).pipe(Layer.provideMerge(makeEventRetentionSchedulerLive(served))),
				),
				Layer.provide(
					makePersistenceDaemonLayer().pipe(
						Layer.provideMerge(Layer.succeedContext(store)),
					),
				),
			);
		}),
	).pipe(Layer.provideMerge(withInputDrafts));
	const withPageTool = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			return PageToolLive.pipe(
				Layer.provide(
					makePersistenceDaemonLayer().pipe(
						Layer.provideMerge(Layer.succeedContext(store)),
					),
				),
			);
		}),
	).pipe(
		// html_preview loads pages in the Page Browser, which launches the pinned
		// browser on its first job (1h0n3.7). Daemon Settings shows and steers its
		// install (1h0n3.22); tests download at start only from a mirror they serve.
		Layer.provideMerge(
			makeBrowserTabsLive({ idleCloseMs: options.browserTabIdleCloseMs }),
		),
		Layer.provideMerge(makePageBrowserLive(configDir)),
		Layer.provideMerge(
			makePageBrowserInstallLive(
				configDir,
				process.env["NODE_ENV"] === "test"
					? testPageBrowserInstallOptions(
							process.env["CONDUIT_TEST_PAGE_BROWSER_MIRROR"],
						)
					: {},
			),
		),
		Layer.provideMerge(withPortWatcher),
	);
	// Runner adapters record account usage readings (Codex), so Usage precedes them,
	// and answer page tool calls, so the Page Tool does too.
	const withProviderAdapters = makeProviderAdaptersLive(
		configDir,
		options.claudeSdk
			? {
					claudeSdk: options.claudeSdk,
					claudeRunnerFactory: makeClaudeSessionRunner,
				}
			: {},
	).pipe(
		Layer.provideMerge(
			UsageLive(claudeProbeQuery(options.claudeSdk)).pipe(
				Layer.provideMerge(withPageTool),
			),
		),
	);
	const withWorktrees = Layer.mergeAll(
		makeWorktreeLive(configDir, {
			setupTimeoutMs: ENV.worktreeSetupTimeoutMs,
		}),
		MessageSurfacingSettingsLive,
		McpAccessLive,
	).pipe(Layer.provideMerge(withProviderAdapters));
	const withSessionGit = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			return SessionGitLive.pipe(
				Layer.provide(
					makePersistenceDaemonLayer().pipe(
						Layer.provideMerge(Layer.succeedContext(store)),
					),
				),
			);
		}),
	).pipe(Layer.provideMerge(withWorktrees));
	const withSessionDiff = SessionDiffLive(configDir).pipe(
		Layer.provideMerge(withSessionGit),
	);
	const withWorkingTreeEdits = Layer.unwrap(
		Effect.map(PersistenceStore, (store) =>
			WorkingTreeEditsLive.pipe(Layer.provide(Layer.succeedContext(store))),
		),
	).pipe(Layer.provideMerge(withSessionDiff));
	const withGitChanges = Layer.effectDiscard(
		Effect.gen(function* () {
			const git = yield* SessionGit;
			const bus = yield* DaemonEventBusTag;
			yield* git.changes.pipe(
				Stream.runForEach(() =>
					PubSub.publish(bus, DaemonEvent.ProjectsChanged()),
				),
				Effect.forkScoped,
			);
		}),
	).pipe(Layer.provideMerge(withWorkingTreeEdits));
	const withNewSessionProjectChanges = Layer.effectDiscard(
		Effect.gen(function* () {
			const settings = yield* DaemonSettings;
			const bus = yield* DaemonEventBusTag;
			yield* settings.changes.pipe(
				Stream.map((value) => value.newSessionProject),
				Stream.changes,
				Stream.drop(1),
				Stream.runForEach(() =>
					PubSub.publish(bus, DaemonEvent.ProjectsChanged()),
				),
				Effect.forkScoped({ startImmediately: true }),
			);
		}),
	).pipe(Layer.provideMerge(withGitChanges));
	const withSessionWorkspace = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			return SessionWorkspaceLive.pipe(
				Layer.provide(
					makePersistenceDaemonLayer().pipe(
						Layer.provideMerge(Layer.succeedContext(store)),
					),
				),
			);
		}),
	).pipe(Layer.provideMerge(withNewSessionProjectChanges));
	// Before any launch can start: undoes the Workspace Intents a crash left unfinished.
	const withWorkspaceRecovery = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			return SessionWorkspaceRecoveryLive.pipe(
				Layer.provide(
					makePersistenceDaemonLayer().pipe(
						Layer.provideMerge(Layer.succeedContext(store)),
					),
				),
			);
		}),
	).pipe(Layer.provideMerge(withSessionWorkspace));
	const withSessionSetup = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			return DaemonSessionSetupLive.pipe(
				Layer.provide(
					makePersistenceDaemonLayer().pipe(
						Layer.provideMerge(Layer.succeedContext(store)),
					),
				),
			);
		}),
	).pipe(Layer.provideMerge(withWorkspaceRecovery));
	// Before runs can start: it finishes evictions a crash interrupted.
	const withEviction = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			return FolderTimelineEvictionLive.pipe(
				Layer.provide(
					makePersistenceDaemonLayer().pipe(
						Layer.provideMerge(Layer.succeedContext(store)),
					),
				),
			);
		}),
	).pipe(Layer.provideMerge(withSessionSetup));
	const withSessionManager = Layer.mergeAll(
		SessionManagerOwnerLive,
		DaemonTurnsLive,
		ProviderTurnsLive,
	).pipe(Layer.provideMerge(withEviction));
	const withOrchestration = Layer.merge(
		DaemonOrchestrationLive,
		makeHostedTerminalsLive(configDir),
	).pipe(Layer.provideMerge(withSessionManager));
	// Each project's context comes from the registry (82tn.16).
	const withProjectServices = makeProjectServicesLive({
		configDir,
		claudeSdk: options.claudeSdk,
		pollerTimings: options.pollerTimings,
	}).pipe(Layer.provideMerge(withOrchestration));
	// /mcp reads sessions through the daemon store and opens their projects, and
	// launches through the browser's own commands in each project's RPC context.
	const withSessionOrchestration = SessionOrchestrationLive.pipe(
		Layer.provideMerge(BrowserCommandsLive),
		Layer.provideMerge(ProjectRpcContextsLive),
		Layer.provideMerge(WebSocketProjectRouterLive),
		Layer.provideMerge(DaemonSessionQueryLive),
		Layer.provideMerge(withProjectServices),
	);
	const withDaemonControl = DaemonHandleLive.pipe(
		Layer.provideMerge(withSessionOrchestration),
	);
	// Before the servers start and after they stop, so no request sees a launch it ends.
	const withLaunchRecovery = LaunchRecoveryLive.pipe(
		Layer.provideMerge(withDaemonControl),
	);

	// Tier 3: Servers (imperative lifecycle)
	const httpRequestHandler = makeDaemonHttpRouterLive(options.staticDir);
	// The listening server is the server layer's, as t3code's HTTP layer owns
	// its server (apps/server/src/server.ts:305-320).
	const servers = HttpServersLive(options.staticDir).pipe(
		Layer.provideMerge(httpRequestHandler),
		Layer.provideMerge(withLaunchRecovery),
	);

	const withDaemonWiring = Layer.mergeAll(
		DaemonWiringLive,
		SessionToolsWiringLive,
	).pipe(Layer.provideMerge(servers));

	// Tier 4: Background services (optional)
	// When a config is not provided, a no-op stub Layer provides the Tag
	// so the service is always resolvable. This avoids type erasure and
	// ensures wiring tests can verify all Tags without any casts.
	const storageMonLayer = options.storageMon
		? makeStorageMonitorLive(options.storageMon)
		: Layer.succeed(StorageMonitorTag, {
				getUsage: () => Effect.succeed(0),
				getLastCheck: () => Effect.succeed(0),
			});
	const withBackground = storageMonLayer.pipe(
		Layer.provideMerge(withDaemonWiring),
	);

	const withWsProjectRouter = DaemonWsRpcHandlersLive.pipe(
		Layer.provideMerge(WorkerActivityLive),
		Layer.provideMerge(withBackground),
	);

	// Tier 5: Scoped fiber Layers (need registries + config)
	// Side-effect-only Layers (scopedDiscard) that fork background fibers.
	// They read Tags from upstream tiers via Layer.provideMerge passthrough.
	// One goal-stuck and one workspace-hint reactor for every project (82tn.16).
	const reactors = Layer.unwrap(
		Effect.gen(function* () {
			const store = yield* PersistenceStore;
			return Layer.merge(
				GoalStuckStopReactorLive,
				SessionWorkspaceHintReactorLive,
			).pipe(
				Layer.provide(
					makePersistenceDaemonLayer().pipe(
						Layer.provideMerge(Layer.succeedContext(store)),
					),
				),
			);
		}),
	);
	const scopedFibers = Layer.mergeAll(
		DaemonRpcServerLive,
		AskAlertsLive,
		McpWebhooksLive,
		reactors,
		AutoSettleLive(),
		WorktreeCleanupLive(),
		WebSocketRoutingLive,
		ServerBuildUpdateLive,
		makePreviewGateLive(configDir),
	).pipe(Layer.provideMerge(withWsProjectRouter));

	return scopedFibers;
};

// A failed move retains the previous listener, whose bind address is unknown.
function verifiedPort(binding: PortBinding | undefined) {
	return binding && "port" in binding && !binding.bindError ? binding.port : 0;
}
