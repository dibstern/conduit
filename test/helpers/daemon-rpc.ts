import { join } from "node:path";
import { Deferred, Effect, Layer, Ref } from "effect";
import type { AccountsState } from "../../src/lib/account-directory.js";
import { AccountPictureNone } from "../../src/lib/domain/daemon/Layers/account-picture-layer.js";
import { makeAccountResourceScopesLive } from "../../src/lib/domain/daemon/Layers/account-resource-scopes-layer.js";
import { CategorySetLive } from "../../src/lib/domain/daemon/Layers/category-set-layer.js";
import { DaemonConfigFileLive } from "../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { ShutdownSignalTag } from "../../src/lib/domain/daemon/Layers/daemon-layers.js";
import { DaemonSettingsLive } from "../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { DaemonWsRpcHandlersLive } from "../../src/lib/domain/daemon/Layers/daemon-ws-rpc-layer.js";
import {
	KeepAwakeFollowerLive,
	KeepAwakeTag,
	keepAwakeCommandPrepare,
} from "../../src/lib/domain/daemon/Layers/keep-awake-layer.js";
import { OpenCodeInstancesLive } from "../../src/lib/domain/daemon/Layers/opencode-instances-layer.js";
import { makePageBrowserInstallLive } from "../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import { PortScannerTag } from "../../src/lib/domain/daemon/Layers/port-scanner-layer.js";
import {
	TailscaleCliTag,
	tailscaleServePrepare,
} from "../../src/lib/domain/daemon/Layers/tailscale-serve-layer.js";
import { UserAvatarLive } from "../../src/lib/domain/daemon/Layers/user-avatar-layer.js";
import type { AccountDirectory } from "../../src/lib/domain/daemon/Services/account-directory.js";
import {
	ConfigPersistenceNoopLive,
	type ConfigPersistenceTag,
} from "../../src/lib/domain/daemon/Services/config-persistence-service.js";
import { DaemonConfigFile } from "../../src/lib/domain/daemon/Services/daemon-config-file.js";
import {
	type DaemonConfigRefTag,
	type DaemonRuntimeConfig,
	makeDaemonConfigFromOptions,
} from "../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { DaemonHandleLive } from "../../src/lib/domain/daemon/Services/daemon-handle.js";
import { DaemonLifecycleContextLive } from "../../src/lib/domain/daemon/Services/daemon-lifecycle-context.js";
import { DaemonEventBusLive } from "../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import type { DaemonSettings } from "../../src/lib/domain/daemon/Services/daemon-settings.js";
import {
	type DaemonInstanceConfig,
	type DaemonState,
	type DaemonStateTag,
	makeDaemonStateLive,
} from "../../src/lib/domain/daemon/Services/daemon-state.js";
import { InstanceHealthCheckLive } from "../../src/lib/domain/daemon/Services/instance-health-service.js";
import {
	type InstanceManagerStateTag,
	makeInstanceManagerStateLive,
} from "../../src/lib/domain/daemon/Services/instance-manager-service.js";
import {
	MessageSurfacingSettings,
	type MessageSurfacingSettingsOptions,
	makeMessageSurfacingSettings,
} from "../../src/lib/domain/daemon/Services/message-surfacing-settings.js";
import {
	makeProjectRegistryLive,
	type ProjectRegistryTag,
} from "../../src/lib/domain/daemon/Services/project-registry-service.js";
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
		config?: Partial<DaemonRuntimeConfig>;
		configDir?: string;
		messageSurfacing?: MessageSurfacingSettingsOptions;
		/** Routing fixtures may supply a lookup double. */
		sessionDirectory?: Layer.Layer<SessionDirectory>;
		instances?: ReadonlyArray<DaemonInstanceConfig>;
		launchLogin?: ClaudeConfigDir;
		accountsState?: AccountsState;
		tailscaleCli?: Layer.Layer<TailscaleCliTag>;
		configFile?: Layer.Layer<DaemonConfigFile>;
		persistence?: Layer.Layer<
			ConfigPersistenceTag,
			never,
			| DaemonStateTag
			| DaemonConfigFile
			| DaemonConfigRefTag
			| DaemonSettings
			| AccountDirectory
			| ProjectRegistryTag
			| InstanceManagerStateTag
		>;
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
				const command = yield* Ref.make<string | null>(null);
				return {
					activate: () => Ref.set(active, true),
					deactivate: () => Ref.set(active, false),
					setCommand: (executable, args) =>
						Ref.set(command, [executable, ...args].join(" ")),
					getCommand: () => Ref.get(command),
					isActive: () => Ref.get(active),
					isSupported: () => Effect.succeed(true),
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
				);
			}),
		).pipe(
			Layer.provideMerge(prepareOwners),
			Layer.provide(
				DaemonConfigFileLive(options.configDir ?? "/tmp/daemon-rpc-fixture"),
			),
		),
		makeDaemonStateLive({
			port: 0,
			configDir: options.configDir ?? "/tmp/daemon-rpc-fixture",
			socketPath: "/tmp/daemon-rpc-fixture/relay.sock",
		} satisfies Partial<DaemonState>),
		DaemonLifecycleContextLive("/tmp/daemon-rpc-fixture/relay.sock"),
		Layer.effect(ShutdownSignalTag, Deferred.make<"restart" | "stop">()),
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
		KeepAwakeFollowerLive,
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
			Layer.merge(
				AuthManagerFromConfigLive,
				options.persistence ?? ConfigPersistenceNoopLive,
			).pipe(Layer.provideMerge(withDirectory)),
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
