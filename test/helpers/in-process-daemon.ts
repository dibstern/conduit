import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodePath } from "@effect/platform-node";
import { Effect, Layer, ManagedRuntime, Result } from "effect";
import { MANAGED_OPENCODE_ACCOUNT_ID } from "../../src/lib/contracts/provider-instance.js";
import { loadDaemonConfigStartupResult } from "../../src/lib/daemon/config-persistence.js";
import {
	type SendRPC,
	sendRpcRequest,
} from "../../src/lib/daemon/daemon-rpc-client.js";
import {
	type ForegroundDaemonHandle,
	startForegroundDaemon,
} from "../../src/lib/domain/daemon/Layers/daemon-foreground.js";
import {
	type DaemonLiveOptions,
	makeDaemonGenerationLive,
} from "../../src/lib/domain/daemon/Layers/daemon-layers.js";
import { AccountDirectory } from "../../src/lib/domain/daemon/Services/account-directory.js";
import { DaemonOrchestration } from "../../src/lib/domain/daemon/Services/daemon-orchestration.js";
import {
	DaemonSettings,
	makeDaemonConfigFromOptions,
} from "../../src/lib/domain/daemon/Services/daemon-settings.js";
import { OpenCodeInstancesTag } from "../../src/lib/domain/daemon/Services/opencode-instances-service.js";
import {
	addWithoutOpening,
	openRegisteredProject,
} from "../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	type ProjectParts,
	ProjectServices,
} from "../../src/lib/domain/daemon/Services/project-services.js";
import { ProviderAdapters } from "../../src/lib/domain/daemon/Services/provider-adapters.js";
import { EventRetentionTag } from "../../src/lib/domain/persistence/Services/event-retention.js";
import { SessionManagerServiceTag } from "../../src/lib/domain/project-services/Services/session-manager-service.js";
import { ProjectRpcContextsTag } from "../../src/lib/domain/server/Layers/ws-routing-layer.js";
import { verifyReplayParity } from "../../src/lib/persistence/replay-parity.js";
import { sdkDefaultClaudeConfigDir } from "../../src/lib/provider/claude/claude-sdk-env.js";
import { ProjectShellEnvResolver } from "../../src/lib/provider/project-shell-env.js";
import type {
	RpcSubscriptionScopeTag,
	WsRpcServerLayer,
} from "../../src/lib/server/ws-rpc.js";
import type { ClaudeSdkSeam } from "../../src/lib/types.js";
import type { OpenCodeRecording } from "../e2e/fixtures/recorded/types.js";
import {
	captureExistingChildren,
	stopDaemonAndAssertNoSurvivors,
} from "../e2e/helpers/daemon-survivors.js";
import { loadOpenCodeRecording } from "../e2e/helpers/recorded-loader.js";
import { TestWsClient } from "../integration/helpers/test-ws-client.js";
import { claudeSdk as fakeClaudeSdk } from "./fake-claude-process-sdk.js";
import { MockOpenCodeServer } from "./mock-opencode-server.js";

/** Sequential tests only: foreground startup changes process-wide logging. */
export function createInProcessDaemon() {
	const existingChildren = captureExistingChildren();
	// Keep Unix socket paths short, including on macOS.
	const root = realpathSync(mkdtempSync(join(tmpdir(), "ipd-")));
	const configDir = join(root, "config");
	const projectDir = join(root, "process-test");
	const socketPath = join(root, "relay.sock");
	let daemon: ForegroundDaemonHandle | undefined;
	try {
		for (const directory of [configDir, projectDir, join(root, "static")])
			mkdirSync(directory);
		execFileSync("git", ["-C", projectDir, "init", "-b", "main"], {
			stdio: "pipe",
		});
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}

	const rpc: SendRPC = (request) =>
		sendRpcRequest(socketPath, request, { startupRetries: 0 });
	const stop = async () => {
		if (!daemon) return;
		await stopDaemonAndAssertNoSurvivors(async () => {
			await daemon?.stop();
			daemon = undefined;
		}, existingChildren);
	};

	return {
		root,
		configDir,
		projectDir,
		rpc,
		get port() {
			if (!daemon) throw new Error("Daemon is not running");
			return daemon.port;
		},
		stop,
		/** First start or full disposal/reopen, retaining only the fixture files. */
		async restart() {
			await stop();
			daemon = await startForegroundDaemon({
				configDir,
				socketPath,
				port: 0,
				host: "127.0.0.1",
				staticDir: join(root, "static"),
				claudeConfigDir: join(root, "claude"),
				opencodeUrl: "http://127.0.0.1:0",
				smartDefault: false,
				keepAwake: false,
				logLevel: "error",
			});
		},
		async dispose() {
			try {
				await stop();
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	};
}

const makeDaemonRuntime = (
	options: Parameters<typeof makeDaemonGenerationLive>[0],
) =>
	ManagedRuntime.make(
		makeDaemonGenerationLive(options).pipe(Layer.provide(NodePath.layer)),
	);
type DaemonRuntime = ReturnType<typeof makeDaemonRuntime>;
type DaemonServices = ManagedRuntime.ManagedRuntime.Services<DaemonRuntime>;
/** The project's RPC context, which the daemon builds (82tn.16). */
type ProjectRpcServices =
	| Layer.Services<typeof WsRpcServerLayer>
	| RpcSubscriptionScopeTag
	| ProjectParts;

/** Shell capture stand-in: a fixed environment, readiness from the test. */
export class FixedShellEnv extends ProjectShellEnvResolver {
	constructor(
		private readonly fixed: Readonly<Record<string, string>>,
		private readonly ready: (
			directory: string,
		) => Promise<boolean> = async () => true,
	) {
		super({ env: fixed });
	}
	override register() {}
	override getSnapshot() {
		return { env: this.fixed, declared: {} };
	}
	override waitUntilReady(directory: string) {
		return this.ready(directory);
	}
}

export type DaemonProject = Awaited<ReturnType<typeof createDaemonProject>>;

/**
 * One project served by an in-process daemon, its OpenCode a recorded mock.
 * Browsers reach it over the daemon's `/rpc`; effects run on the daemon runtime.
 */
export async function createDaemonProject(
	recording: string | OpenCodeRecording = "chat-simple",
	options: {
		/** Holds daemon.json (accounts, named instances); a temp dir by default. */
		readonly configDir?: string;
		/** Default model ("provider/model"); null leaves the native default in control. */
		readonly defaultModel?: string | null;
		/** More settings.jsonc fields, as the daemon reads them at start. */
		readonly settings?: Readonly<Record<string, unknown>>;
		/** Null runs real runner processes, on CONDUIT_TEST_CLAUDE_QUERY_MODULE's SDK. */
		readonly claudeSdk?: ClaudeSdkSeam | null;
		readonly titleQuery?: ClaudeSdkSeam["titleQuery"];
		/** A real OpenCode server to use instead of the recording's mock. */
		readonly opencodeUrl?: string;
		readonly slug?: string;
		readonly projectDir?: string;
		readonly extraFolders?: readonly string[];
		/** Stands in for every OpenCode server (the recording's mock goes unused). */
		readonly openCodeInstances?: DaemonLiveOptions["openCodeInstances"];
		/** Stands in for shell environment capture and its readiness. */
		readonly shellEnv?: DaemonLiveOptions["shellEnv"];
		/** Shortened poll intervals and SSE grace/staleness. */
		readonly pollerTimings?: DaemonLiveOptions["pollerTimings"];
		/** A started mock the caller owns and stops, in place of the recording's. */
		readonly mock?: MockOpenCodeServer;
		/** The built frontend to serve; an empty directory by default. */
		readonly staticDir?: string;
		/** A fixed port, as a restart reuses; OS-assigned by default. */
		readonly port?: number;
		/** The page browser's executable, so the daemon never installs one. */
		readonly pageBrowserPath?: string;
		/** Daemon Settings' page tools switch; on by default. */
		readonly pageTools?: boolean;
		/** How long a Browser Tab may sit unused before it closes. */
		readonly browserTabIdleCloseMs?: number;
	} = {},
) {
	const slug = options.slug ?? "integration-test";
	const mock =
		options.mock ??
		new MockOpenCodeServer(
			typeof recording === "string"
				? loadOpenCodeRecording(recording)
				: recording,
		);
	if (!options.mock) await mock.start();
	const root = realpathSync(mkdtempSync(join(tmpdir(), "dp-")));
	const configDir = options.configDir ?? join(root, "config");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(
		join(configDir, "settings.jsonc"),
		JSON.stringify({
			...(options.defaultModel !== null && {
				defaultModel:
					options.defaultModel ?? "anthropic/claude-opus-4-5-20251101",
			}),
			...options.settings,
		}),
	);
	const loaded = loadDaemonConfigStartupResult(configDir);
	const saved = Result.isSuccess(loaded) ? loaded.success.config : undefined;
	const pageBrowserPath = options.pageBrowserPath ?? saved?.pageBrowserPath;
	const sdk =
		options.claudeSdk === undefined ? fakeClaudeSdk : options.claudeSdk;
	const daemon = makeDaemonRuntime({
		configDir,
		socketPath: join(root, "d.sock"),
		staticDir: options.staticDir ?? root,
		launchLogin: sdkDefaultClaudeConfigDir(join(root, "home", ".claude")),
		initialConfig: makeDaemonConfigFromOptions({
			port: options.port ?? 0,
			host: "127.0.0.1",
			tlsEnabled: false,
			hostExplicit: true,
			// Only the fake CLI may restore a test Serve mapping.
			tailscaleServeEnabled: Boolean(
				process.env["CONDUIT_TAILSCALE_BIN"] && saved?.tailscaleServe,
			),
			// Match foreground startup for account access and tool preferences.
			...(saved?.pinHash && { pinHash: saved.pinHash }),
			...(saved?.avatar !== undefined && { avatar: saved.avatar }),
			...(pageBrowserPath !== undefined && { pageBrowserPath }),
			pageTools: options.pageTools ?? saved?.pageTools,
			browserTools: saved?.browserTools,
			sessionTools: saved?.sessionTools,
		}),
		smartDefault: false,
		defaultOpencodeUrl: options.opencodeUrl ?? mock.url,
		...(Result.isSuccess(loaded) && {
			persistedConfig: loaded.success.config,
			persistedConfigNeedsMigration: loaded.success.needsMigration,
		}),
		// Stubbed session titles: no test makes a live title call. Capability and
		// usage probes ask for no turn; the fake answers them, so no real Claude
		// runs and a test's own query sees only its sessions.
		...(sdk && {
			claudeSdk: {
				...sdk,
				query: (params) =>
					params.options?.maxTurns === 0
						? fakeClaudeSdk.query(params)
						: sdk.query(params),
				titleQuery: options.titleQuery ?? sdk.titleQuery,
			},
		}),
		...(options.openCodeInstances && {
			openCodeInstances: options.openCodeInstances,
		}),
		...(options.shellEnv && { shellEnv: options.shellEnv }),
		...(options.pollerTimings && { pollerTimings: options.pollerTimings }),
		...(options.browserTabIdleCloseMs !== undefined && {
			browserTabIdleCloseMs: options.browserTabIdleCloseMs,
		}),
	});
	const clients: TestWsClient[] = [];
	const stop = async () => {
		for (const client of clients) await client.close().catch(() => {});
		await daemon.dispose();
		if (!options.mock) await mock.stop();
		rmSync(root, { recursive: true, force: true });
	};
	const projectDir = options.projectDir ?? process.cwd();
	try {
		const { port, projectContext } = await daemon.runPromise(
			Effect.gen(function* () {
				yield* addWithoutOpening(
					{
						slug,
						title: slug,
						folders: [projectDir, ...(options.extraFolders ?? [])],
					},
					{ silent: true },
				).pipe(
					// A reused configDir is a restart: daemon.json already holds the project.
					Effect.catchTag("ProjectAlreadyExists", () => Effect.void),
				);
				// As foreground startup does, start every project with recovery work alongside this
				// one, opened or not: recovery waits until each has lent its services.
				const projects = yield* ProjectServices;
				yield* Effect.all(
					[
						openRegisteredProject(slug).pipe(
							// A browser reconnecting after a restart can open it first.
							Effect.catchTag("ProjectAlreadyReady", () => Effect.void),
						),
						Effect.forEach(
							(yield* ProviderAdapters).recoveryProjects.filter(
								(recovering) => recovering !== slug,
							),
							(recovering) => projects.open(recovering),
							{ concurrency: "unbounded", discard: true },
						),
					],
					{ concurrency: "unbounded", discard: true },
				);
				// Foreground startup starts the provider command outbox once its
				// projects are up; Stop's abort and probe effects run there.
				yield* (yield* DaemonOrchestration).start;
				// The daemon treats an external OpenCode as running only once it is
				// in use; the deleted relay harness found each one live at start.
				const instances = yield* OpenCodeInstancesTag;
				yield* Effect.forEach(
					yield* (yield* AccountDirectory).list,
					(account) =>
						account.driver === "opencode" && !account.managed
							? Effect.scoped(instances.use(account.id, null)).pipe(
									Effect.ignore,
								)
							: Effect.void,
					{ discard: true },
				);
				return {
					port: (yield* (yield* DaemonSettings).get).port,
					projectContext: yield* (yield* ProjectRpcContextsTag)(slug),
				};
			}),
		);
		const run = <A, E>(
			effect: Effect.Effect<A, E, ProjectRpcServices | DaemonServices>,
		) => daemon.runPromise(Effect.provide(effect, projectContext));
		return {
			slug,
			port,
			baseUrl: `http://127.0.0.1:${port}`,
			configDir,
			eventsDbPath: join(configDir, "events.db"),
			mock,
			daemon,
			run,
			/** The managed OpenCode client for the project's folder. */
			opencode: () =>
				run(
					Effect.scoped(
						Effect.flatMap(OpenCodeInstancesTag, (instances) =>
							instances.use(MANAGED_OPENCODE_ACCOUNT_ID, projectDir),
						),
					),
				),
			/** The project's session manager once it is open (the automatic sweeps). */
			sessions: () =>
				daemon.runPromise(
					Effect.flatMap(ProjectServices, (projects) =>
						projects.open(slug),
					).pipe(
						Effect.andThen(SessionManagerServiceTag),
						Effect.map((managers) => managers.forProject(slug)),
					),
				),
			async connectWsClient() {
				const client = new TestWsClient(`ws://127.0.0.1:${port}/rpc?p=${slug}`);
				clients.push(client);
				await client.waitForOpen();
				return client;
			},
			checkReplayParity: () =>
				Effect.runPromise(
					verifyReplayParity(join(configDir, "events.db"), {
						projectId: slug,
						ignoredColumns: [
							"version",
							"session_sidebar.row.version",
							// A child's drained wake event need not survive its ancestor.
							// These read annotations are outside the log (ADR-0013).
							"sessions.woken_at",
							"sessions.woken_reason",
							"session_sidebar.row.snooze.woken_at",
							"session_sidebar.row.snooze.woken_reason",
						],
					}),
				),
			drainEventRetention: () =>
				run(Effect.flatMap(EventRetentionTag, (r) => r.drain())),
			stop,
		};
	} catch (error) {
		await stop();
		throw error;
	}
}
