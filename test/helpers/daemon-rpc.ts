import { join } from "node:path";
import { Effect, Layer, Ref } from "effect";
import type { AccountsState } from "../../src/lib/account-directory.js";
import { AccountPictureNone } from "../../src/lib/domain/daemon/Layers/account-picture-layer.js";
import { makeAccountResourceScopesLive } from "../../src/lib/domain/daemon/Layers/account-resource-scopes-layer.js";
import { CategorySetLive } from "../../src/lib/domain/daemon/Layers/category-set-layer.js";
import { DaemonConfigFileLive } from "../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { DaemonSettingsLive } from "../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { DaemonWsRpcHandlersLive } from "../../src/lib/domain/daemon/Layers/daemon-ws-rpc-layer.js";
import {
	KeepAwakeTag,
	keepAwakeCommandPrepare,
	keepAwakeFollow,
} from "../../src/lib/domain/daemon/Layers/keep-awake-layer.js";
import { OpenCodeInstancesLive } from "../../src/lib/domain/daemon/Layers/opencode-instances-layer.js";
import { makePageBrowserInstallLive } from "../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import { PortScannerTag } from "../../src/lib/domain/daemon/Layers/port-scanner-layer.js";
import {
	TailscaleCliTag,
	tailscaleServePrepare,
} from "../../src/lib/domain/daemon/Layers/tailscale-serve-layer.js";
import { UserAvatarLive } from "../../src/lib/domain/daemon/Layers/user-avatar-layer.js";
import { AdmissionLive } from "../../src/lib/domain/daemon/Services/admission.js";
import { DaemonConfigFile } from "../../src/lib/domain/daemon/Services/daemon-config-file.js";
import { DaemonHandleLive } from "../../src/lib/domain/daemon/Services/daemon-handle.js";
import { DaemonLifecycleContextLive } from "../../src/lib/domain/daemon/Services/daemon-lifecycle-context.js";
import { DaemonEventBusLive } from "../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import {
	type DaemonSettings,
	makeDaemonConfigFromOptions,
} from "../../src/lib/domain/daemon/Services/daemon-settings.js";
import {
	type DaemonInstanceConfig,
	type DaemonState,
	makeDaemonStateLive,
} from "../../src/lib/domain/daemon/Services/daemon-state.js";
import { InstanceHealthCheckLive } from "../../src/lib/domain/daemon/Services/instance-health-service.js";
import { makeInstanceManagerStateLive } from "../../src/lib/domain/daemon/Services/instance-manager-service.js";
import { selfListen } from "../../src/lib/domain/daemon/Services/keeper-link.js";
import {
	McpAccess,
	makeMcpAccess,
} from "../../src/lib/domain/daemon/Services/mcp-access.js";
import {
	MessageSurfacingSettings,
	type MessageSurfacingSettingsOptions,
	makeMessageSurfacingSettings,
} from "../../src/lib/domain/daemon/Services/message-surfacing-settings.js";
import { makeProjectRegistryLive } from "../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	ProjectServices,
	ProjectServicesError,
} from "../../src/lib/domain/daemon/Services/project-services.js";
import {
	makeSessionActivity,
	SessionActivityTag,
} from "../../src/lib/domain/daemon/Services/session-activity.js";
import {
	makeSharedSessionDirectoryLive,
	type SessionDirectory,
} from "../../src/lib/domain/daemon/Services/session-directory.js";
import {
	makeUsage,
	Usage,
} from "../../src/lib/domain/daemon/Services/usage.js";
import { WorkerActivity } from "../../src/lib/domain/daemon/Services/worker-activity.js";
import { PortWatcher } from "../../src/lib/domain/persistence/Services/port-watcher.js";
import { SessionEventBusLive } from "../../src/lib/domain/project-services/Services/session-event-bus.js";
import { AuthManagerFromConfigLive } from "../../src/lib/domain/server/Layers/auth-middleware.js";
import {
	makePersistenceStoreLayer,
	PersistenceStore,
	type PersistenceStoreContext,
} from "../../src/lib/persistence/effect/live.js";
import {
	type ClaudeConfigDir,
	configuredClaudeConfigDir,
} from "../../src/lib/provider/claude/claude-sdk-env.js";
import { CodexAccountResourcesLive } from "../../src/lib/provider/codex/codex-account-resources.js";
import { CursorAccountResourcesLive } from "../../src/lib/provider/cursor/cursor-account-resources.js";
import {
	BrowserRpcConnectionsLive,
	RpcCaller,
} from "../../src/lib/server/ws-rpc.js";
import type { StoredProject } from "../../src/lib/types.js";

export const makeDaemonStoreTestLayer = (filename = ":memory:") =>
	Layer.effect(
		PersistenceStore,
		Effect.context<PersistenceStoreContext>(),
	).pipe(
		Layer.provideMerge(makePersistenceStoreLayer(filename)),
		Layer.merge(SessionEventBusLive),
	);

export const makeDaemonRpcTestLayer = (
	projects: ReadonlyArray<StoredProject> = [],
	/** Handler fixtures open no project unless a test lends these calls. */
	projectServices: Partial<ProjectServices["Service"]> = {},
	options: {
		config?: Partial<DaemonSettings>;
		configDir?: string;
		messageSurfacing?: MessageSurfacingSettingsOptions;
		/** Routing fixtures may supply a lookup double. */
		sessionDirectory?: Layer.Layer<SessionDirectory>;
		instances?: ReadonlyArray<DaemonInstanceConfig>;
		launchLogin?: ClaudeConfigDir;
		accountsState?: AccountsState;
		tailscaleCli?: Layer.Layer<TailscaleCliTag>;
		configFile?: Layer.Layer<DaemonConfigFile>;
	} = {},
) => {
	const store = makeDaemonStoreTestLayer(
		options.configDir ? join(options.configDir, "events.db") : ":memory:",
	);
	const prepareOwners = Layer.merge(
		options.tailscaleCli ??
			Layer.succeed(TailscaleCliTag)({
				exec: () => Effect.succeed('{"BackendState":"Stopped"}'),
			}),
		Layer.effect(
			KeepAwakeTag,
			Effect.gen(function* () {
				const active = yield* Ref.make(false);
				return {
					activate: () => Ref.set(active, true),
					deactivate: () => Ref.set(active, false),
					commandLine: ({ keepAwakeCommand, keepAwakeArgs }) =>
						[keepAwakeCommand ?? "keep-awake", ...(keepAwakeArgs ?? [])].join(
							" ",
						),
					isActive: () => Ref.get(active),
				};
			}),
		),
	);
	const base = Layer.mergeAll(
		options.configFile ??
			(options.configDir
				? DaemonConfigFileLive(options.configDir)
				: Layer.succeed(DaemonConfigFile)({ save: () => Effect.void })),
		Layer.effect(
			MessageSurfacingSettings,
			makeMessageSurfacingSettings(
				options.configDir ?? "/tmp/daemon-rpc-fixture",
				options.messageSurfacing ?? { env: {} },
			),
		),
		CategorySetLive(options.configDir ?? "/tmp/daemon-rpc-fixture"),
		Layer.effect(
			McpAccess,
			makeMcpAccess(options.configDir ?? "/tmp/daemon-rpc-fixture"),
		),
		Layer.effect(SessionActivityTag, makeSessionActivity),
		makeProjectRegistryLive(projects),
		Layer.succeed(ProjectServices)({
			forProject: (projectId) =>
				Effect.fail(
					new ProjectServicesError({
						projectId,
						reason: "This fixture serves no project contexts",
					}),
				),
			generation: (projectId) =>
				Effect.fail(
					new ProjectServicesError({
						projectId,
						reason: "This fixture serves no project contexts",
					}),
				),
			open: () => Effect.die("Unexpected project start"),
			opened: () => Effect.succeedNone,
			close: () => Effect.void,
			...projectServices,
		}),
		DaemonEventBusLive,
		makeAccountResourceScopesLive(),
		BrowserRpcConnectionsLive,
		Layer.succeed(RpcCaller)({ kind: "cli" }),
		InstanceHealthCheckLive,
		Layer.unwrap(
			Effect.gen(function* () {
				return DaemonSettingsLive(
					{ ...makeDaemonConfigFromOptions({ port: 0 }), ...options.config },
					[yield* tailscaleServePrepare, yield* keepAwakeCommandPrepare],
					[yield* keepAwakeFollow],
				);
			}),
		).pipe(
			Layer.provideMerge(prepareOwners),
			Layer.provide(
				options.configFile ??
					(options.configDir
						? DaemonConfigFileLive(options.configDir)
						: Layer.succeed(DaemonConfigFile)({ save: () => Effect.void })),
			),
		),
		makeDaemonStateLive({
			configDir: options.configDir ?? "/tmp/daemon-rpc-fixture",
			socketPath: "/tmp/daemon-rpc-fixture/relay.sock",
		} satisfies Partial<DaemonState>),
		DaemonLifecycleContextLive("/tmp/daemon-rpc-fixture/relay.sock"),
		selfListen("/tmp/daemon-rpc-fixture/relay.sock"),
		makeInstanceManagerStateLive(undefined, options.instances ?? [], {
			...(options.accountsState !== undefined && {
				accountsState: options.accountsState,
			}),
			launchLogin:
				options.launchLogin ??
				configuredClaudeConfigDir("/tmp/daemon-rpc-fixture/claude"),
		}),
		Layer.effect(
			Usage,
			makeUsage({
				accounts: Effect.succeed([]),
				readers: {
					codex: { read: () => Effect.die("Unexpected Codex usage read") },
					claude: { read: () => Effect.die("Unexpected Claude usage read") },
					cursor: { read: () => Effect.die("Unexpected Cursor usage read") },
				},
			}),
		),
		Layer.succeed(PortWatcher)({
			mark: () => Effect.succeed({ kind: "unclaimed" } as const),
			known: () => true,
			watch: Effect.never,
		}),
		Layer.succeed(PortScannerTag)({
			getKnownPorts: () => Effect.succeed(new Set<number>()),
			scanNow: () => Effect.succeed({ discovered: [], lost: [], active: [] }),
		}),
	).pipe(Layer.provideMerge(store));
	const withDirectory = (
		options.sessionDirectory ?? makeSharedSessionDirectoryLive
	).pipe(Layer.provideMerge(base));
	const dependencies = Layer.mergeAll(
		AdmissionLive,
		// These tests drive single RPCs; drain.test.ts covers the real counts.
		Layer.succeed(WorkerActivity)({
			snapshot: Effect.die("Unexpected activity read"),
			touched: () => {},
		}),
		OpenCodeInstancesLive,
		CodexAccountResourcesLive(options.configDir ?? "/tmp/daemon-rpc-fixture"),
		CursorAccountResourcesLive(
			options.configDir ?? "/tmp/daemon-rpc-fixture",
			`${options.configDir ?? "/tmp/daemon-rpc-fixture"}/legacy-cursor-auth.json`,
		),
		makePageBrowserInstallLive(options.configDir ?? "/tmp/daemon-rpc-fixture", {
			autoInstall: false,
		}),
	).pipe(
		Layer.provideMerge(
			AuthManagerFromConfigLive.pipe(Layer.provideMerge(withDirectory)),
		),
	);
	return DaemonWsRpcHandlersLive.pipe(
		Layer.provideMerge(
			DaemonHandleLive.pipe(
				Layer.provideMerge(
					UserAvatarLive.pipe(
						Layer.provide(AccountPictureNone),
						Layer.provideMerge(dependencies),
					),
				),
			),
		),
	);
};
