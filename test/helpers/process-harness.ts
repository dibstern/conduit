import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import {
	Cause,
	Context,
	Effect,
	Result as Either,
	Exit,
	Fiber,
	Layer,
	ManagedRuntime,
	Option,
	Schema,
	Stream,
} from "effect";
import { RpcClient, type RpcGroup, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import WebSocket from "ws";
import {
	AccountIdSchema,
	MANAGED_OPENCODE_ACCOUNT_ID,
	type ProviderDriverKind,
} from "../../src/lib/contracts/provider-instance.js";
import {
	type PtyEnvelope,
	SubscribeApprovals,
	WsRpcGroup,
	type WsRpcRequest,
} from "../../src/lib/contracts/ws-rpc.js";
import {
	type DaemonConfig,
	loadDaemonConfigResult,
} from "../../src/lib/daemon/config-persistence.js";
import { sendRpcRequest } from "../../src/lib/daemon/daemon-rpc-client.js";
import type { GlobalSettings } from "../../src/lib/daemon/global-settings.js";
import { decodeSessionDetail } from "../../src/lib/frontend/transport/session-detail-wire.js";
import {
	inspectManagedOpenCodeProcess,
	isProcessAlive,
	type ManagedOpenCodeRecord,
	stopManagedOpenCode,
} from "../../src/lib/instance/managed-opencode-process.js";
import { projectStorageDir } from "../../src/lib/persistence/project-storage.js";
import {
	makeProductionProcessTable,
	sameProcess,
} from "../../src/lib/provider/runner/process-table.js";
import type {
	ModelInfo,
	ProviderAgentInfo,
} from "../../src/lib/provider/types.js";
import {
	type PtyInfo,
	type SessionPermissionMode,
	WS_PROTOCOL_VERSION,
} from "../../src/lib/shared-types.js";
import { stopPtyHost } from "../../src/lib/terminal/pty-host-client.js";
import { isRecord } from "../../src/lib/utils.js";
import type {
	ClaudeReplayPlan,
	ClaudeTraceName,
} from "../e2e/helpers/claude-trace-replayer.js";
import { loadOpenCodeRecording } from "../e2e/helpers/recorded-loader.js";
import {
	cleanupTestClaudeRunners,
	testRunnerAlive,
} from "./claude-runner-cleanup.js";
import { assembleDetailRows } from "./detail-rows.js";
import { type ProcessMark, responseChunks } from "./fake-claude-process-sdk.js";
import { MockOpenCodeServer } from "./mock-opencode-server.js";
import { readAppendedText } from "./read-appended-text.js";
import {
	type RpcBuildIdentity,
	RpcDecodeDiagnostics,
} from "./rpc-decode-diagnostics.js";
import { shownSessions } from "./shown-sessions.js";

const cleanupProcesses = makeProductionProcessTable();

export { responseChunks };

const TIMEOUT_MS = 15_000;
// Loaded four-worker runs reached 22.9s. Leave 5s within the 30s hook deadline.
// A browser's first subscriptions share it: without the startup browser probe
// they absorb the project's cold start.
const STARTUP_TIMEOUT_MS = 25_000;

function remainingTimeout(deadline: number | undefined, timeoutMs?: number) {
	return Math.max(
		1,
		Math.min(
			timeoutMs ?? (deadline === undefined ? TIMEOUT_MS : Infinity),
			deadline === undefined ? Infinity : deadline - performance.now(),
		),
	);
}

// The two-build tests drive a daemon built from main, whose approvals feed
// (wire 7) is per project and requires `projectSlug`; wire 8 made it daemon-wide
// (82tn.13). The current contract strips the key on encode, so the harness's
// copy accepts it for that older build.
const HarnessRpcGroup = WsRpcGroup.omit("SubscribeApprovals").add(
	SubscribeApprovals.setPayload({
		...SubscribeApprovals.payloadSchema.fields,
		projectSlug: Schema.optional(Schema.NonEmptyString),
	}),
);

class BrowserRpc extends Context.Service<
	BrowserRpc,
	RpcClient.RpcClient<
		RpcGroup.Rpcs<typeof HarnessRpcGroup>,
		import("effect/rpc/RpcClientError").RpcClientError
	>
>()("ProcessHarnessBrowserRpc") {}

function browserRpcRuntime(
	port: number,
	onDisconnect?: (error: Error) => void,
	diagnostics?: RpcDecodeDiagnostics,
	pin?: string,
) {
	const protocol = RpcClient.layerProtocolSocket().pipe(
		Layer.provide(Socket.layerWebSocket(`ws://127.0.0.1:${port}/rpc`)),
		Layer.provide(
			Layer.succeed(Socket.WebSocketConstructor)((url) => {
				const socket = new WebSocket(
					url,
					pin ? { headers: { "x-relay-pin": pin } } : undefined,
				);
				socket.once("error", (error) => onDisconnect?.(error));
				socket.once("close", () =>
					onDisconnect?.(new Error("Browser RPC socket closed")),
				);
				return socket as unknown as globalThis.WebSocket;
			}),
		),
		Layer.provide(
			Layer.succeed(RpcSerialization.RpcSerialization)(
				diagnostics?.serialization(`ws://127.0.0.1:${port}/rpc`) ??
					RpcSerialization.json,
			),
		),
	);
	return ManagedRuntime.make(
		Layer.effect(BrowserRpc, RpcClient.make(HarnessRpcGroup)).pipe(
			Layer.provide(protocol),
		),
	);
}

interface Generation {
	pid: number;
	port: number;
	projects: string[];
	instances: Array<{ managed: boolean; url?: string }>;
	signal?: NodeJS.Signals | null;
	exitCode?: number | null;
	fakeSdkActive?: boolean;
	startupMs?: number;
}

export interface BrowserFrame {
	message: Record<string, unknown>;
	at: bigint;
}

/** The SubscribePtys envelope a `{ type: "pty" }` frame records, if any. */
export function ptyEnvelope(
	message: Record<string, unknown>,
): PtyEnvelope | undefined {
	return message["type"] === "pty"
		? (message as unknown as PtyEnvelope)
		: undefined;
}

// An upgrade test starts on an older build, which refuses a config with no pid.
// This build ignores the key.
const OLD_BUILD_CONFIG = { pid: 0 };

export class ProcessHarness {
	readonly root: string;
	readonly projectDir: string;
	readonly configDir: string;
	readonly marks: ProcessMark[] = [];
	readonly generations: Generation[] = [];
	readonly browsers: ProcessBrowser[] = [];
	readonly cliPids: number[] = [];
	readonly rpcDiagnostics: RpcDecodeDiagnostics;
	private cachedLegacyStoreWitness?: string;
	/** The PIN requestRpc set, which later browsers sign in with. */
	private pin: string | undefined;
	private child: ChildProcess | undefined;
	private exit: Promise<void> | undefined;
	private logs = "";
	private port = 0;
	private disposed = false;
	private supervisorStopped = false;
	private respawning: Promise<void> | undefined;
	private environment: NodeJS.ProcessEnv = {};
	private defaultOpenCode: Server | undefined;
	private defaultOpenCodeUrl = "http://127.0.0.1:0";
	private opencodeIdleTimeoutMs: number | undefined;
	private recordedOpenCode: MockOpenCodeServer | undefined;
	private readonly ownedOpenCode = new Map<string, ManagedOpenCodeRecord>();
	private readonly ownedOpenCodeProcesses = new Map<string, Set<number>>();
	private readonly observedOpenCodeProcesses = new Set<number>();
	private readonly ownershipErrors: unknown[] = [];
	private readonly configReadErrors = new Set<string>();
	private readonly ownershipObserver: ReturnType<typeof setInterval>;
	private readonly managedCleanup: Array<{
		supervisorPid: number;
		controlAuthenticated: boolean;
		stopAccepted: boolean;
		pids: number[];
		remainingPids: number[];
	}> = [];
	private runnerCleanup:
		| Awaited<ReturnType<typeof cleanupTestClaudeRunners>>
		| undefined;
	private readonly runnerStartTimes = new Map<number, string>();

	private constructor(
		private dist?: string,
		private readonly enqueueMarkDelayMs = 0,
		private readonly realSdk = false,
		private readonly shellEnvProof = false,
		private readonly managedOpenCode = false,
		ignoreOpenCodeSigterm = false,
		pauseOpenCodeSupervisor = false,
		private readonly runnerLifecycle?: {
			helloDelayMs?: number;
			idleExitDelayMs?: number;
			/** The runner suspends itself as it announces an idle exit; wake it with SIGCONT. */
			suspendIdleExit?: boolean;
			idleDayMs?: number;
			nonDefaultConfigDir?: boolean;
			idleTimeoutMs?: number | null;
			serverProtocolVersion?: number;
			runnerHelloProtocolVersion?: number;
			runnerHelloAfterFirst?: boolean;
			runnerHelloWithoutRunIds?: boolean;
			runnerHelloWithoutCursorCredentials?: boolean;
		},
		private readonly queryInitializationDelayMs = 0,
		private readonly queryInitializationFailures = 0,
		private readonly blockCapabilitiesProbe = false,
		capabilityModels?: readonly ModelInfo[],
		private readonly restartProof = false,
		private readonly holdRunnerAck: boolean | "place-user-message" = false,
		private readonly holdRunnerOutput?:
			| "permission-request"
			| "question-request"
			| "answer-permission"
			| "resolve-permission"
			| "send-turn",
		private buildId?: string,
		private readonly upgradeSinkProof = false,
		private readonly subagentPollTimeoutMs?: number,
		rootPrefix = "/tmp/conduit-process-",
		private readonly foregroundCli = false,
		private readonly autoStartOpenCode = false,
		private readonly opencodeRecording?: string,
		private readonly claudeReplay?: {
			readonly turns: readonly ClaudeTraceName[];
			/** Test-derived trace variants, isolated from committed recordings. */
			readonly tracesDir?: string;
			readonly delayMs?: number;
			/** Relative paths resolve against the isolated project. */
			readonly reportedCwd?: string;
			readonly enterPath?: string;
			/** Simulate Claude's sticky worktree and map captured declarations to directives. */
			readonly followWorkspaceDirectives?: boolean;
			/** Make one captured turn end at a usage limit, without replacing its tools. */
			readonly usageLimitTurn?: number;
			/** Pause result delivery until the test writes claude-replay-release. */
			readonly holdBeforeResult?: boolean;
			/**
			 * The replayer's own holds, opened in reach order by claudeReplayer.release().
			 * The runner plays them, so they read as they do in production's runner process.
			 */
			readonly plan?: Pick<
				ClaudeReplayPlan,
				| "holdAfterResult"
				| "holdBefore"
				| "transcriptOnlySubagents"
				| "endAfterTrace"
				| "holdSubagentReadAfter"
			>;
			/** Serve subagent transcript reads from the trace's captured reads. */
			readonly subagentReads?: boolean;
			/** A session's replacement runner plays on from the session's next turn. */
			readonly turnsOutliveRunner?: boolean;
			/** Enable server diagnostics when a replay checks warning logs. */
			readonly logLevel?: "warn" | "info";
		},
		private readonly claudeCaptureDir?: string,
		realOpenCode?: string,
		capabilityAgents?: readonly ProviderAgentInfo[],
		private continuationSweepIntervalMs?: number,
		private readonly logLevel?: "warn" | "info",
		globalSettings?: GlobalSettings,
		private readonly respawnOnExit = false,
		managedOpenCodeId = "managed-test",
		private readonly opencodeBorrowIdleTimeoutMs?: number,
		private readonly opencodeInitiallyIdle = false,
		private readonly draftPreWarmTtlMs?: number,
		private readonly managedOpenCodeStopGraceMs?: number,
		private readonly deadline?: number,
		private readonly legacyStoreWitness = false,
		private readonly serverLogFile?: string,
	) {
		this.root = realpathSync(mkdtempSync(rootPrefix));
		this.rpcDiagnostics = new RpcDecodeDiagnostics(
			this.rpcBuildIdentity(),
			join(
				"test-results",
				"process-harness",
				`rpc-decode-${basename(this.root)}.json`,
			),
		);
		this.projectDir = join(this.root, "process-test");
		this.configDir = join(
			this.root,
			runnerLifecycle?.nonDefaultConfigDir ? "active-config" : "config",
		);
		for (const directory of [
			"home",
			"config",
			"claude",
			"process-test",
			"cache",
			"static",
			"data",
			"active-config",
		]) {
			mkdirSync(join(this.root, directory));
		}
		if (globalSettings)
			writeFileSync(
				join(this.configDir, "settings.jsonc"),
				JSON.stringify(globalSettings, null, 2),
			);
		// macOS resolves the login Keychain under HOME, so an isolated HOME hides
		// the Claude login. Link only the Keychains dir for real-SDK runs.
		if (realSdk && process.platform === "darwin") {
			mkdirSync(join(this.root, "home", "Library"));
			symlinkSync(
				join(userInfo().homedir, "Library", "Keychains"),
				join(this.root, "home", "Library", "Keychains"),
			);
		}
		if (blockCapabilitiesProbe)
			writeFileSync(join(this.root, "capabilities-probe-gated"), "hold");
		if (capabilityModels || capabilityAgents)
			writeFileSync(
				join(this.root, "capabilities-probe-result.json"),
				JSON.stringify({
					models: capabilityModels ?? [],
					agents: capabilityAgents ?? [],
					commands: [],
				}),
			);
		// Server/runner instrumentation changes across restarts. Keep it out of
		// the captured login shell env so it cannot masquerade as an account env
		// change and reopen the SDK query that an upgrade is meant to preserve.
		const clearTestEnv =
			'for key in $(env | cut -d= -f1); do case "$key" in CONDUIT_TEST_*) unset "$key";; esac; done\n';
		writeFileSync(join(this.root, "home/.profile"), clearTestEnv);
		if (shellEnvProof) {
			// Keep real profile capture independent of host startup files and tools.
			writeFileSync(
				join(this.root, "home/.zshenv"),
				"unsetopt GLOBAL_RCS\nexport PATH=/usr/bin:/bin\n",
			);
			writeFileSync(
				join(this.root, "home/.zprofile"),
				`${clearTestEnv}export CONDUIT_ENV_PROOF=server-cache\nexport ANTHROPIC_API_KEY=must-remove\nexport ANTHROPIC_MODEL=must-remove\nexport PATH="/tmp/conduit-cached-env-bin:$PATH"\n`,
			);
		}
		if (foregroundCli && !dist)
			throw new Error("Foreground CLI coverage requires a build");
		if (managedOpenCode || foregroundCli) {
			mkdirSync(join(this.root, "bin"));
			const executable = join(this.root, "bin", "opencode");
			copyFileSync(
				fileURLToPath(
					new URL(
						realOpenCode
							? "./real-opencode-proxy.mjs"
							: "./fake-opencode-process.mjs",
						import.meta.url,
					),
				),
				executable,
			);
			chmodSync(executable, 0o755);
			if (realOpenCode)
				symlinkSync(realOpenCode, join(this.root, "bin", "opencode-real"));
		}
		// The user has already answered the avatar question, so the first-run
		// dialog stays shut over the specs that are not about it.
		const config: DaemonConfig = {
			avatar: { kind: "initial" },
			port: 0,
			pinHash: null,
			tls: false,
			debug: false,
			keepAwake: false,
			projects: foregroundCli
				? [
						{
							path: this.projectDir,
							folders: [this.projectDir],
							slug: "process-test",
							addedAt: Date.now(),
						},
					]
				: [],
			...(managedOpenCode
				? {
						instances: [
							{
								id: managedOpenCodeId,
								name: "Managed test",
								port: 0,
								managed: true,
								driver: "opencode",
								env: {
									OPENCODE_SERVER_USERNAME: "test-user",
									CONDUIT_TEST_OPENCODE_IGNORE_SIGTERM: String(
										ignoreOpenCodeSigterm,
									),
									CONDUIT_TEST_OPENCODE_PAUSE_SUPERVISOR: String(
										pauseOpenCodeSupervisor,
									),
								},
							},
						],
					}
				: {}),
		};
		writeFileSync(
			join(this.configDir, "daemon.json"),
			JSON.stringify({ ...config, ...OLD_BUILD_CONFIG }),
		);
		writeFileSync(
			join(this.root, "runner-identity-fixture.mjs"),
			`import childProcess from "node:child_process";
import fs, { existsSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
const root = ${JSON.stringify(this.root)};
if (process.env.HOME !== join(root, "home")) throw new Error("Runner identity fixture requires isolated HOME");
${
	legacyStoreWitness
		? `// Witness native SQLite lifetimes, including C++ WAL/SHM writes invisible to JS fs hooks.
const sqliteModule = await import("node:sqlite");
const sqlite = sqliteModule.default;
const { threadId } = await import("node:worker_threads");
const witness = join(root, "legacy-store-witness.jsonl");
const recordLegacyStore = (kind, entry = {}) => fs.appendFileSync(witness, JSON.stringify({
  kind, pid: process.pid, threadId, handle: entry.handle, path: entry.path,
}) + "\\n");
const legacyPath = (value, sidecars = false) => {
  if (Buffer.isBuffer(value)) value = value.toString("utf8");
  if (typeof value === "string" && value.startsWith("file:")) value = new URL(value);
  if (value instanceof URL) value = fileURLToPath(value);
  if (typeof value !== "string" || value === ":memory:") return;
  const absolute = resolve(value);
  let parent = dirname(absolute);
  const missing = [basename(absolute)];
  for (;;) {
    try { parent = fs.realpathSync(parent); break; }
    catch (cause) {
      if (!["ENOENT", "ENOTDIR"].includes(cause.code) || dirname(parent) === parent) throw cause;
      missing.unshift(basename(parent));
      parent = dirname(parent);
    }
  }
  const path = join(parent, ...missing);
  const names = sidecars ? ["events.db", "events.db-wal", "events.db-shm"] : ["events.db"];
  if (!path.startsWith(root + sep) || !names.includes(basename(path))) return;
  // Exact legacy layouts cover new fixture projects too, excluding shared, backup and temp stores.
  if (dirname(dirname(path)) !== ${JSON.stringify(join(this.configDir, "projects"))} && basename(dirname(path)) !== ".conduit") return;
  return relative(root, path);
};
let nextHandle = 0;
const handles = new WeakMap();
const NativeDatabaseSync = sqlite.DatabaseSync;
sqlite.DatabaseSync = new Proxy(NativeDatabaseSync, {
  construct(target, args, newTarget) {
    const path = legacyPath(args[0]);
    if (!path) return Reflect.construct(target, args, newTarget);
    const entry = { handle: ++nextHandle, path, active: true };
    recordLegacyStore("acquire", entry);
    let db;
    try { db = Reflect.construct(target, args, newTarget); }
    catch (cause) { recordLegacyStore("failed", entry); throw cause; }
    entry.active = db.isOpen;
    handles.set(db, entry);
    if (!entry.active) recordLegacyStore("dormant", entry);
    return db;
  },
});
for (const method of ["close", Symbol.dispose]) {
  NativeDatabaseSync.prototype[method] = new Proxy(NativeDatabaseSync.prototype[method], {
    apply(target, receiver, args) {
      const result = Reflect.apply(target, receiver, args);
      const entry = handles.get(receiver);
      if (entry?.active) {
        entry.active = false;
        recordLegacyStore("close", entry);
      }
      return result;
    },
  });
}
NativeDatabaseSync.prototype.open = new Proxy(NativeDatabaseSync.prototype.open, {
  apply(target, receiver, args) {
    const previous = handles.get(receiver);
    if (!previous) return Reflect.apply(target, receiver, args);
    const entry = { handle: ++nextHandle, path: previous.path, active: true };
    recordLegacyStore("acquire", entry);
    let result;
    try { result = Reflect.apply(target, receiver, args); }
    catch (cause) { recordLegacyStore("failed", entry); throw cause; }
    handles.set(receiver, entry);
    return result;
  },
});
fs.renameSync = new Proxy(fs.renameSync, {
  apply(target, receiver, args) {
    const path = legacyPath(args[1], true);
    const result = Reflect.apply(target, receiver, args);
    // Recording after native success also witnesses promotions straddling the epoch.
    if (path) recordLegacyStore("promote", { handle: ++nextHandle, path });
    return result;
  },
});
// Node does not resync sqlite's named exports, so expose the proxy through a fresh ESM facade.
const facadeURL = new URL("./legacy-store-sqlite.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "node:sqlite" && context.parentURL !== facadeURL && !context.conditions.includes("require"))
      return { url: facadeURL, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url !== facadeURL) return nextLoad(url, context);
    return {
      format: "module", shortCircuit: true,
      source: 'import sqlite from "node:sqlite"; export default sqlite; ' +
        Object.keys(sqliteModule).filter(name => name !== "default")
          .map(name => 'export const ' + name + '=sqlite[' + JSON.stringify(name) + '];').join(" "),
    };
  },
});
`
		: ""
}if (process.env.CONDUIT_TEST_NATIVE_RUNNER_LOADER === "1") {
  // Built daemons and runners need only erasable fixture types, not tsx's async loader on every JS import.
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try { return nextResolve(specifier, context); }
      catch (cause) {
        if (cause.code !== "ERR_MODULE_NOT_FOUND" || !context.parentURL?.endsWith(".ts") || !specifier.startsWith(".") || !specifier.endsWith(".js")) throw cause;
        return nextResolve(specifier.slice(0, -3) + ".ts", context);
      }
    },
  });
  const tsx = ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href)};
  for (let index = process.execArgv.length - 2; index >= 0; index--) {
    if (process.execArgv[index] === "--import" && process.execArgv[index + 1] === tsx) process.execArgv.splice(index, 2);
  }
}
if (/claude-session-runner\\.(js|ts)$/.test(process.argv[1] ?? "")) {
  writeFileSync(join(root, "runner-argv-" + process.pid + ".json"), JSON.stringify(process.argv));
  writeFileSync(join(root, "runner-birth-" + process.pid), process.pid + "-" + Date.now());
}
const executeFile = childProcess.execFileSync;
childProcess.execFileSync = (command, args, options) => {
  try { return executeFile(command, args, options); }
  catch (cause) {
    if (command !== "ps" || !Array.isArray(args) || cause.code !== "EPERM") throw cause;
    const path = join(root, "runner-argv-" + args.at(-1) + ".json");
    if (!existsSync(path)) throw cause;
    if (args.includes("command=")) return process.execPath + " " + JSON.parse(readFileSync(path, "utf8")).slice(1).join(" ");
    const birth = join(root, "runner-birth-" + args.at(-1));
    if (args.includes("lstart=") && args.includes("stat=") && existsSync(birth)) return readFileSync(birth, "utf8") + " S";
    throw cause;
  }
};
syncBuiltinESMExports();
${legacyStoreWitness ? 'recordLegacyStore("boot");\n' : ""}`,
		);
		if (foregroundCli && dist) {
			writeFileSync(
				join(this.root, "cli-fixture.mjs"),
				`import { existsSync, readFileSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Effect } from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("effect")).href)};
import { ClaudeDriver } from ${JSON.stringify(pathToFileURL(join(dist, "src/lib/provider/claude/claude-provider-instance.js")).href)};
import { ProviderRegistry } from ${JSON.stringify(pathToFileURL(join(dist, "src/lib/provider/provider-registry.js")).href)};
import { ProviderAdapters } from ${JSON.stringify(pathToFileURL(join(dist, "src/lib/domain/daemon/Services/provider-adapters.js")).href)};
import { ConfigTag } from ${JSON.stringify(pathToFileURL(join(dist, "src/lib/domain/project-services/Services/services.js")).href)};
const root = ${JSON.stringify(this.root)};
if (process.env.HOME !== join(root, "home") || !process.send) throw new Error("CLI fixture requires isolated HOME and IPC");
const identitySaveGate = join(root, "managed-identity-save-gated");
const removalSaveGate = join(root, "removal-config-rename-gated");
const rename = fsPromises.rename;
fsPromises.rename = async (source, destination) => {
  if (destination === ${JSON.stringify(join(this.configDir, "daemon.json"))} && (existsSync(identitySaveGate) || existsSync(removalSaveGate))) {
    const pending = JSON.parse(readFileSync(source, "utf8"));
    if (existsSync(identitySaveGate) && pending.instances?.some(instance => instance.processIdentity)) {
      writeFileSync(identitySaveGate + "-started", "identity has not been persisted");
      while (!existsSync(identitySaveGate + "-release")) await new Promise(done => setTimeout(done, 10));
    }
    if (existsSync(removalSaveGate) && Array.isArray(pending.projects) && !pending.projects.some(project => project.slug === readFileSync(removalSaveGate, "utf8"))) {
      writeFileSync(removalSaveGate + "-started", JSON.stringify({ projects: pending.projects.map(project => project.slug) }));
      while (!existsSync(removalSaveGate + "-release")) await new Promise(done => setTimeout(done, 10));
    }
  }
  return rename(source, destination);
};
syncBuiltinESMExports();
// The fixture loads in the Keeper too, which ignores SIGINT; mark only the daemon's.
if (process.env.CONDUIT_KEEPER_DAEMON === "1") process.on("SIGINT", () => writeFileSync(join(root, "sigint-observed"), "observed"));
// Each Daemon Generation measures itself; its snapshots reach the harness through the Keeper.
if (process.env.CONDUIT_KEEPER_DAEMON === "1" && process.env.CONDUIT_TEST_SUBPROCESS_BUDGET) (await import(${JSON.stringify(new URL("./daemon-budget-metrics.ts", import.meta.url).href)})).recordDaemonBudgetMetrics(process.env.CONDUIT_TEST_SUBPROCESS_BUDGET);
const create = ClaudeDriver.create;
const waitForGate = (gate, workspaceRoot) => Effect.promise(async () => {
  if (existsSync(gate)) {
    writeFileSync(gate + "-started", workspaceRoot);
    while (!existsSync(gate + "-release")) await new Promise(done => setTimeout(done, 10));
  }
});
Object.assign(ClaudeDriver, { create: deps => create({ ...deps, capabilitiesService: { get: () => Effect.succeed(
  existsSync(join(root, "capabilities-probe-result.json"))
    ? JSON.parse(readFileSync(join(root, "capabilities-probe-result.json"), "utf8"))
    : { models: [], agents: [], commands: [] }
) } }) });
// Registry lookup runs in a project's services, after the daemon adapter exists.
// Gate each project borrow, and inject failure only after its real adoption.
const observedAdapters = new WeakSet();
const getInstance = ProviderRegistry.prototype.getInstanceEffect;
ProviderRegistry.prototype.getInstanceEffect = function (providerId) {
  const registry = this;
  return Effect.gen(function* () {
    const shared = yield* Effect.serviceOption(ProviderAdapters);
    if (shared._tag === "Some" && !observedAdapters.has(shared.value)) {
      const owner = shared.value;
      observedAdapters.add(owner);
      const register = owner.registerProject;
      Object.assign(owner, { registerProject: (projectId, context, onBackgroundWorkChanged) => Effect.gen(function* () {
        const { projectDir } = yield* ConfigTag;
        const projectGate = join(projectDir, ".conduit", "recovery-gated");
        const gate = existsSync(projectGate) ? projectGate : join(root, "capabilities-probe-gated");
        // Lend services before gating so other projects can finish shared recovery.
        yield* register(projectId, context, onBackgroundWorkChanged);
        yield* waitForGate(gate, projectDir);
        yield* owner.recover;
        const failureGate = join(projectDir, ".conduit", "recovery-fail-after-adoption");
        yield* waitForGate(failureGate, projectDir);
        if (existsSync(failureGate)) {
          writeFileSync(failureGate + "-failed", "original recovery completed before fixture failure");
          throw new Error("fixture recovery failed after authenticated runner adoption");
        }
      }) });
    }
    return yield* getInstance.call(registry, providerId);
  });
};
`,
			);
		}
		this.ownershipObserver = setInterval(() => {
			try {
				this.rememberManagedOpenCode();
			} catch (cause) {
				this.ownershipErrors.push(cause);
			}
		}, 25);
		this.ownershipObserver.unref();
		this.rememberManagedOpenCode();
	}

	daemonStorePath(): string {
		return join(this.configDir, "events.db");
	}

	/**
	 * Started runs of the session without their run-end file capture. The
	 * daemon records it beside the bus, after the turn has settled (f02e9.8),
	 * so a test that pins a settled session's events waits for this to empty.
	 */
	uncapturedRuns(sessionId: string): string[] {
		const db = new Database(this.daemonStorePath(), { readonly: true });
		try {
			return db
				.prepare<[string], { run_id: string }>(
					`SELECT json_extract(started.metadata, '$.runId') AS run_id FROM events started
					WHERE started.session_id = ? AND started.type = 'run.started'
					AND json_extract(started.metadata, '$.runId') = json_extract(started.data, '$.requestedRunId')
					AND NOT EXISTS (SELECT 1 FROM events captured WHERE captured.session_id = started.session_id
						AND captured.type = 'run.changes_captured'
						AND json_extract(captured.data, '$.runId') = json_extract(started.metadata, '$.runId'))`,
				)
				.all(sessionId)
				.map(({ run_id }) => run_id);
		} finally {
			db.close();
		}
	}

	/**
	 * Turn off auto-settle and auto-archive before the next start. A seeded
	 * store of old, read sessions is otherwise due for both all at once.
	 */
	disableIdlePolicies(): void {
		writeFileSync(
			join(this.configDir, "daemon.json"),
			JSON.stringify({
				...Either.getOrThrow(loadDaemonConfigResult(this.configDir)),
				autoSettleAfterDays: null,
				autoArchiveAfterDays: null,
			}),
		);
	}

	promptIdForProviderRequest(providerRequestId: string): string | undefined {
		const db = new Database(this.daemonStorePath(), { readonly: true });
		try {
			return db
				.prepare<[string], { id: string }>(
					"SELECT id FROM pending_approvals WHERE provider_request_id = ? ORDER BY created_at DESC LIMIT 1",
				)
				.get(providerRequestId)?.id;
		} finally {
			db.close();
		}
	}

	providerRequestIdForPrompt(promptId: string): string | undefined {
		const db = new Database(this.daemonStorePath(), { readonly: true });
		try {
			return (
				db
					.prepare<[string], { provider_request_id: string | null }>(
						"SELECT provider_request_id FROM pending_approvals WHERE id = ?",
					)
					.get(promptId)?.provider_request_id ?? undefined
			);
		} finally {
			db.close();
		}
	}

	/** Offline source for startup-import fixtures, never a daemon runtime store. */
	legacyProjectStorePath(slug = "process-test"): string {
		return join(projectStorageDir(this.configDir, slug), "events.db");
	}

	static create(
		options: {
			dist?: string;
			enqueueMarkDelayMs?: number;
			realSdk?: boolean;
			shellEnvProof?: boolean;
			managedOpenCode?: boolean;
			/** Seed the managed fixture as the default or a named OpenCode instance. */
			managedOpenCodeId?: string;
			/** Test-only inventory borrow grace; production keeps its 30-second grace. */
			opencodeBorrowIdleTimeoutMs?: number;
			/** A recording's mid-turn status begins only when its first prompt fires. */
			opencodeInitiallyIdle?: boolean;
			ignoreOpenCodeSigterm?: boolean;
			pauseOpenCodeSupervisor?: boolean;
			runnerLifecycle?: ProcessHarness["runnerLifecycle"];
			queryInitializationDelayMs?: number;
			/** Keep draft reservation expiry observable without a ten-minute wait. */
			draftPreWarmTtlMs?: number;
			/** Test-only SIGTERM grace for the fixture-owned managed process group. */
			managedOpenCodeStopGraceMs?: number;
			/** Absolute performance.now() deadline shared by startup, RPC and event waits. */
			deadline?: number;
			queryInitializationFailures?: number;
			blockCapabilitiesProbe?: boolean;
			capabilityModels?: readonly ModelInfo[];
			capabilityAgents?: readonly ProviderAgentInfo[];
			globalSettings?: GlobalSettings;
			restartProof?: boolean;
			continuationSweepIntervalMs?: number;
			/** Enable warning diagnostics for provider lifecycle regressions. */
			logLevel?: "warn" | "info";
			/** Stand in for a login service: respawn exited daemons on the same port. */
			respawnOnExit?: boolean;
			holdRunnerAck?: boolean | "place-user-message";
			holdRunnerOutput?:
				| "permission-request"
				| "question-request"
				| "answer-permission"
				| "resolve-permission"
				| "send-turn";
			buildId?: string;
			upgradeSinkProof?: boolean;
			subagentPollTimeoutMs?: number;
			rootPrefix?: string;
			foregroundCli?: boolean;
			/** Append native legacy-store acquisition and promotion evidence in the preload. */
			legacyStoreWitness?: boolean;
			/** Append every server generation's stdout/stderr, beyond the in-memory tail. */
			serverLogFile?: string;
			autoStartOpenCode?: boolean;
			opencodeRecording?: string;
			claudeReplay?: ProcessHarness["claudeReplay"];
			claudeCaptureDir?: string;
			/** Real OpenCode binary to run, behind a logging proxy, instead of the fake. */
			realOpenCode?: string;
		} = {},
	): ProcessHarness {
		return new ProcessHarness(
			(options.dist ?? process.env["CONDUIT_TEST_DIST"])
				? resolve(options.dist ?? process.env["CONDUIT_TEST_DIST"] ?? "dist")
				: undefined,
			options.enqueueMarkDelayMs,
			options.realSdk,
			options.shellEnvProof,
			options.managedOpenCode,
			options.ignoreOpenCodeSigterm,
			options.pauseOpenCodeSupervisor,
			options.runnerLifecycle,
			options.queryInitializationDelayMs,
			options.queryInitializationFailures,
			options.blockCapabilitiesProbe,
			options.capabilityModels,
			options.restartProof,
			options.holdRunnerAck,
			options.holdRunnerOutput,
			options.buildId,
			options.upgradeSinkProof,
			options.subagentPollTimeoutMs,
			options.rootPrefix,
			options.foregroundCli,
			options.autoStartOpenCode,
			options.opencodeRecording,
			options.claudeReplay,
			options.claudeCaptureDir,
			options.realOpenCode,
			options.capabilityAgents,
			options.continuationSweepIntervalMs,
			options.logLevel,
			options.globalSettings,
			options.respawnOnExit,
			options.managedOpenCodeId,
			options.opencodeBorrowIdleTimeoutMs,
			options.opencodeInitiallyIdle,
			options.draftPreWarmTtlMs,
			options.managedOpenCodeStopGraceMs,
			options.deadline,
			options.legacyStoreWitness,
			options.serverLogFile,
		);
	}

	static async start(
		options: Parameters<typeof ProcessHarness.create>[0] = {},
	): Promise<ProcessHarness> {
		const harness = ProcessHarness.create(options);
		try {
			await harness.restart();
			return harness;
		} catch (error) {
			await harness.dispose();
			throw error;
		}
	}

	async restart(
		options: {
			/** Replace daemon code while detached runners retain their old bundle. */
			dist?: string;
			/** Allow slow module loading without extending RPC or turn deadlines. */
			startupTimeoutMs?: number;
			/** A process fixture may need longer to load the test SDK in a runner. */
			runnerStartupTimeoutMs?: number;
			/** Keep a hanging worktree setup case short without changing the user setting. */
			setupTimeoutMs?: number;
			skipBrowserProbe?: boolean;
			cliArgs?: string[];
			/** Use service arguments verbatim, without appended port/host/TLS flags. */
			exactCliArgs?: boolean;
			buildId?: string;
			queryInitializationDelayMs?: number;
			continuationSweepIntervalMs?: number;
			serviceEnvironment?: Partial<
				Pick<
					NodeJS.ProcessEnv,
					| "CONDUIT_SERVICE"
					| "CONDUIT_TEST_APPROVAL_TOOL"
					| "TYPESAFE_BASE_URL"
					| "TYPESAFE_API_KEY"
					| "CONDUIT_OUTBOX_DRAIN_INTERVAL_MS"
					| "CONDUIT_AUTO_SETTLE_SWEEP_INTERVAL_MS"
					| "CONDUIT_PORT_WATCH_INTERVAL_MS"
					| "CONDUIT_PORT_WATCH_HOLD_MS"
					| "CONDUIT_STATUS_RECONCILIATION_INTERVAL_MS"
					| "CONDUIT_MESSAGE_POLLER_INTERVAL_MS"
					| "CONDUIT_QUOTA_READ_MAX_AGE_MS"
					| "CONDUIT_TAILSCALE_BIN"
					| "CONDUIT_PREVIEW_GATE_LINGER_MS"
					| "CONDUIT_BUILD_READY_PATH"
					| "NODE_OPTIONS"
					| "TZ"
					| "NODE_TLS_REJECT_UNAUTHORIZED"
					| "OPENCODE_PURE"
					| "CONDUIT_SERVER_BUILD_ID"
					| "CONDUIT_SLOW_RPC_MS"
					| "CONDUIT_TEST_SUBPROCESS_BUDGET"
					| "CONDUIT_TEST_ADVANCE_BUS_CAPACITY"
					| "CONDUIT_TEST_DRAFT_SEND_BEFORE_COMMIT_MS"
					| "CONDUIT_TEST_PAGE_PUBLISH_BEFORE_COMMIT_MS"
					| "CONDUIT_TEST_PAGE_BROWSER_MIRROR"
					| "CONDUIT_TEST_RUNNER_SWAP_PAUSE"
					| "CONDUIT_TEST_SEND_CONTINUATION_PAUSE"
					| "CONDUIT_TEST_RPC_DEFECT"
					| "CONDUIT_TEST_RESTORE_PAUSE_AT"
					| "CONDUIT_TEST_OPENCODE_FORK_PAUSE_AT"
					| "CONDUIT_TEST_OPENCODE_LISTEN_DELAY_MS"
					| "CONDUIT_OPENCODE_START_TIMEOUT_MS"
					| "CONDUIT_PERMISSION_TIMEOUT_MS"
					| "CONDUIT_TRACE_ENABLED"
					| "CONDUIT_TRACE_FILE"
					| "CONDUIT_TRACE_MAX_BYTES"
					| "CONDUIT_TRACE_MIN_MS"
					| "CONDUIT_TRACE_SESSION"
					| "CONDUIT_CURSOR_SDK_TRACE"
					| "CONDUIT_CURSOR_SDK_CAPTURE"
					| "CONDUIT_CODEX_APP_SERVER_TRACE"
					| "CONDUIT_TEST_CODEX_GOAL_SUCCESSOR_TIMEOUT_MS"
					| "CONDUIT_TEST_CODEX_TRACE_MAP"
					| "CONDUIT_TEST_CODEX_TRANSPORTS"
					| "OPENAI_API_KEY"
					| "CODEX_API_KEY"
					| "CODEX_ACCESS_TOKEN"
					| "CONDUIT_TEST_CODEX_USAGE_TRACE"
					| "CONDUIT_CODEX_APP_SERVER_TRACE_GATE"
					| "CONDUIT_CODEX_APP_SERVER_CAPTURE"
					| "CONDUIT_CODEX_APP_SERVER_TRACE_REPORT"
					| "CONDUIT_CODEX_BINARY"
					| "CONDUIT_TEST_CURSOR_CLOSE_DELAY_MS"
					| "CONDUIT_TEST_CURSOR_DISPOSE_DELAY_MS"
					| "CONDUIT_TEST_CURSOR_AUTH_STATE"
					| "CONDUIT_TEST_CURSOR_LOGIN_DELAY_MS"
					| "CONDUIT_TEST_CURSOR_LOGIN_URL_DELAY_MS"
					| "CONDUIT_TEST_CURSOR_LOGIN_TIMEOUT_MS"
					| "CURSOR_API_KEY"
					| "CURSOR_BACKEND_URL"
					| "CURSOR_AUTH_TOKEN"
					| "CONDUIT_TEST_CURSOR_DASHBOARD_URL"
					| "CONDUIT_TEST_CURSOR_KEYCHAIN"
					| "CONDUIT_TEST_CURSOR_CATALOG_TTL_MS"
					| "CONDUIT_TEST_CURSOR_DELTA_DELAY_MS"
					| "CONDUIT_TEST_CURSOR_WAIT_DELAY_MS"
					| "CONDUIT_TEST_CURSOR_CANCEL_TERMINAL_DELAY_MS"
					| "CONDUIT_TEST_CURSOR_CANCEL_NEVER_SETTLES"
					| "CONDUIT_TEST_CURSOR_SEND_GATE"
					| "CONDUIT_TEST_HOLD_RUNNER_OUTPUT"
					| "CONDUIT_TEST_RUNNER_WITHOUT_ACCOUNT_REBIND"
					| "CONDUIT_TEST_CURSOR_STREAM_GATE"
					| "CONDUIT_TEST_RUN_LEDGER_PROBE_MS"
					| "CONDUIT_TEST_OPENCODE_MAX_RESTARTS"
					| "CONDUIT_TEST_RUN_LEDGER_NATIVE_COMMAND_MS"
					| "CONDUIT_TEST_STOP_ABORT_WAIT_MS"
					| "CONDUIT_TEST_REAL_CLAUDE_DEAF_INTERRUPT"
					| "CONDUIT_TEST_HEAD_MOVE_DELAY_MS"
					| "CONDUIT_CONTENTION_METRICS"
					| "XPC_SERVICE_NAME"
				>
			>;
			/** Prepend recording command shims for this daemon and its runners. */
			pathPrefix?: string;
			/** An already-running OpenCode the default instance should point at. */
			opencodeUrl?: string;
			/** OpenCode idle grace, kept for later restarts. */
			opencodeIdleTimeoutMs?: number;
			/** Listen on the previous port, so open tabs reconnect by themselves. */
			keepPort?: boolean;
			/**
			 * Record event-loop stalls, read-model and sidebar reads to this JSON
			 * file, flushed every 250ms.
			 */
			metricsFile?: string;
			/** Retain complete daemon output instead of only its 8 KB log tail. */
			logFile?: string;
			/**
			 * With `metricsFile`, also append SQLite statements of 1ms or more to
			 * `<metricsFile>.statements.jsonl`, and record a CPU profile between the
			 * spec writing `<metricsFile>.start` and `.stop`; the server writes
			 * `.started` once sampling and `.cpuprofile` once stopped.
			 */
			profile?: boolean;
		} = {},
	): Promise<void> {
		if (this.disposed) throw new Error("Harness is disposed");
		if (this.child)
			throw new Error("Kill or stop the current child before restarting");
		this.buildId = options.buildId ?? this.buildId;
		this.dist = options.dist === undefined ? this.dist : resolve(options.dist);
		this.rpcDiagnostics.buildIdentity = this.rpcBuildIdentity();
		this.continuationSweepIntervalMs =
			options.continuationSweepIntervalMs ?? this.continuationSweepIntervalMs;
		this.logs = "";
		// A healthy daemon at warn writes nothing (conduit-test-kb0ch), so the
		// retained log exists from the start instead of on first output.
		if (options.logFile) appendFileSync(options.logFile, "");
		const runnerStartupTimeoutMs =
			options.runnerStartupTimeoutMs ??
			(this.deadline === undefined
				? undefined
				: remainingTimeout(this.deadline));
		if (options.opencodeUrl) this.defaultOpenCodeUrl = options.opencodeUrl;
		this.opencodeIdleTimeoutMs =
			options.opencodeIdleTimeoutMs ?? this.opencodeIdleTimeoutMs;
		if (this.opencodeRecording && !this.recordedOpenCode) {
			this.recordedOpenCode = new MockOpenCodeServer(
				loadOpenCodeRecording(this.opencodeRecording),
				this.opencodeInitiallyIdle,
			);
			await this.recordedOpenCode.start();
			this.defaultOpenCodeUrl = this.recordedOpenCode.url;
		}
		const sdkModule = pathToFileURL(
			fileURLToPath(
				new URL(
					this.claudeReplay
						? "./replay-claude-process-sdk.ts"
						: this.realSdk
							? "./real-claude-process-sdk.ts"
							: "./fake-claude-process-sdk.ts",
					import.meta.url,
				),
			),
		).href;
		if (
			this.foregroundCli &&
			!this.autoStartOpenCode &&
			!this.defaultOpenCode &&
			!this.recordedOpenCode &&
			!options.opencodeUrl
		) {
			// Keep CLI smart-default discovery on a reachable, fixture-owned endpoint.
			const server = createHttpServer(async (request, response) => {
				const path = request.url?.split("?")[0];
				const gate = join(this.root, "opencode-event-gated");
				if (
					request.method === "GET" &&
					path === "/global/event" &&
					existsSync(gate)
				) {
					writeFileSync(`${gate}-started`, request.url ?? "/global/event");
					while (!existsSync(`${gate}-release`) && !response.destroyed)
						await new Promise<void>((done) => setTimeout(done, 10));
					if (response.destroyed) return;
				}
				response.setHeader("Content-Type", "application/json");
				response.end(
					path === "/session"
						? "[]"
						: JSON.stringify({ healthy: true, version: "process-test" }),
				);
			});
			this.defaultOpenCode = server;
			await new Promise<void>((done, fail) => {
				server.once("error", fail);
				server.listen(0, "127.0.0.1", done);
			});
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("No isolated OpenCode placeholder port");
			this.defaultOpenCodeUrl = `http://127.0.0.1:${address.port}`;
			const config = Either.getOrThrowWith(
				loadDaemonConfigResult(this.configDir),
				(error) => error,
			);
			if (!config) throw new Error("Invalid process harness seed config");
			writeFileSync(
				join(this.configDir, "daemon.json"),
				JSON.stringify({
					...config,
					...OLD_BUILD_CONFIG,
					instances: [
						{
							id: MANAGED_OPENCODE_ACCOUNT_ID,
							name: "External test",
							port: address.port,
							managed: false,
							url: this.defaultOpenCodeUrl,
							driver: "opencode",
						},
						...(config.instances ?? []),
					],
				}),
			);
		}
		// The daemon binds port 0 and reports the port it got. A number picked
		// here and freed before the daemon binds it can be taken in between.
		const requestedPort = options.keepPort ? this.port : 0;
		const startupAt = performance.now();
		const child = spawn(
			process.execPath,
			[
				"--disable-warning=DEP0205",
				...(this.dist && !this.realSdk
					? []
					: [
							"--import",
							pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
						]),
				"--import",
				pathToFileURL(join(this.root, "runner-identity-fixture.mjs")).href,
				...(this.foregroundCli
					? ["--import", pathToFileURL(join(this.root, "cli-fixture.mjs")).href]
					: []),
				...(this.foregroundCli && this.dist
					? [
							join(this.dist, "src/bin/cli.js"),
							...(options.cliArgs ?? ["serve"]),
							...(options.exactCliArgs
								? []
								: [
										"--port",
										String(requestedPort),
										"--host",
										"127.0.0.1",
										"--no-https",
									]),
						]
					: [
							fileURLToPath(
								new URL("./process-harness-server.ts", import.meta.url),
							),
							this.root,
							...(this.dist ? [this.dist] : []),
						]),
			],
			{
				// A test may remove the project folder to restart without it.
				cwd: existsSync(this.projectDir) ? this.projectDir : this.root,
				env: (this.environment = {
					...options.serviceEnvironment,
					// Bootstrap once, including configs replaced by a fixture before start.
					CONDUIT_TEST_REGISTER_PROJECT:
						this.generations.length === 0 ? "1" : "0",
					...(requestedPort
						? { CONDUIT_TEST_PORT: String(requestedPort) }
						: {}),
					...(options.metricsFile
						? { CONDUIT_TEST_SERVER_METRICS: options.metricsFile }
						: {}),
					...(options.profile ? { CONDUIT_TEST_SERVER_PROFILE: "1" } : {}),
					PATH: [
						options.pathPrefix,
						...(this.managedOpenCode || this.foregroundCli
							? [join(this.root, "bin")]
							: []),
						process.env["PATH"] ?? "",
					]
						.filter((part) => part !== undefined)
						.join(":"),
					HOME: join(this.root, "home"),
					SHELL: "/bin/sh",
					XDG_CONFIG_HOME: join(this.root, "config"),
					XDG_CACHE_HOME: join(this.root, "cache"),
					// Reuse V8 compilation across fixtures and workers, including tsx's
					// loader thread. Per-fixture HOME/XDG directories stay isolated.
					NODE_COMPILE_CACHE:
						process.env["NODE_COMPILE_CACHE"] ??
						join(tmpdir(), "conduit-process-harness-compile-cache"),
					XDG_DATA_HOME: join(this.root, "data"),
					CONDUIT_CONFIG_DIR: join(this.root, "config"),
					...(this.opencodeBorrowIdleTimeoutMs === undefined
						? {}
						: {
								CONDUIT_TEST_OPENCODE_BORROW_IDLE_TIMEOUT_MS: String(
									this.opencodeBorrowIdleTimeoutMs,
								),
							}),
					CLAUDE_CONFIG_DIR: this.realSdk
						? (process.env["CONDUIT_TEST_REAL_CLAUDE_CONFIG_DIR"] ??
							join(userInfo().homedir, ".claude"))
						: join(this.root, "claude"),
					OPENCODE_URL: this.defaultOpenCodeUrl,
					...(this.opencodeRecording
						? { CONDUIT_TEST_OPENCODE_URL: this.defaultOpenCodeUrl }
						: {}),
					// An explicit config path must keep the login's original Keychain service.
					...(this.realSdk
						? {
								// Claude reads its Keychain login with USER as the account name.
								USER: userInfo().username,
								CLAUDE_SECURESTORAGE_CONFIG_DIR:
									process.env["CLAUDE_SECURESTORAGE_CONFIG_DIR"] ??
									process.env["CONDUIT_TEST_REAL_CLAUDE_CONFIG_DIR"] ??
									"",
							}
						: {}),
					CONDUIT_TEST_CLAUDE_QUERY_MODULE: sdkModule,
					...(this.dist && !this.realSdk
						? { CONDUIT_TEST_NATIVE_RUNNER_LOADER: "1" }
						: {}),
					...(this.managedOpenCodeStopGraceMs === undefined
						? {}
						: {
								CONDUIT_TEST_OPENCODE_STOP_GRACE_MS: String(
									this.managedOpenCodeStopGraceMs,
								),
							}),
					...(options.setupTimeoutMs === undefined
						? {}
						: {
								CONDUIT_WORKTREE_SETUP_TIMEOUT_MS: String(
									options.setupTimeoutMs,
								),
							}),
					...(runnerStartupTimeoutMs === undefined
						? {}
						: {
								CONDUIT_TEST_RUNNER_STARTUP_TIMEOUT_MS: String(
									runnerStartupTimeoutMs,
								),
							}),
					CONDUIT_TEST_CLAUDE_OPTIONS_FILE: join(
						this.root,
						"claude-options.jsonl",
					),
					// Title queries run in the daemon, so they stay out of the runner log.
					CONDUIT_TEST_CLAUDE_TITLES_FILE: join(
						this.root,
						"claude-titles.jsonl",
					),
					...(this.claudeCaptureDir
						? { CONDUIT_CLAUDE_SDK_CAPTURE: this.claudeCaptureDir }
						: {}),
					...(this.claudeReplay
						? {
								CONDUIT_TEST_CLAUDE_REPLAY_TURNS: JSON.stringify(
									this.claudeReplay.turns,
								),
								CONDUIT_TEST_CLAUDE_REPLAY_DELAY_MS: String(
									this.claudeReplay.delayMs ?? 0,
								),
								CONDUIT_TEST_CLAUDE_REPLAY_PROJECT_DIR: this.projectDir,
								CONDUIT_TEST_CLAUDE_REPLAY_TRACES_DIR:
									this.claudeReplay.tracesDir,
								CONDUIT_TEST_CLAUDE_REPLAY_HOLD: join(
									this.root,
									"claude-replay-hold",
								),
								...(this.claudeReplay.followWorkspaceDirectives
									? { CONDUIT_TEST_CLAUDE_REPLAY_WORKSPACE_MOVES: "1" }
									: {}),
								...(this.claudeReplay.turnsOutliveRunner
									? { CONDUIT_TEST_CLAUDE_REPLAY_TURN_CHECKPOINT: "1" }
									: {}),
								...(this.claudeReplay.usageLimitTurn
									? {
											CONDUIT_TEST_CLAUDE_REPLAY_USAGE_LIMIT_TURN: String(
												this.claudeReplay.usageLimitTurn,
											),
										}
									: {}),
								...(this.claudeReplay.reportedCwd
									? {
											CONDUIT_TEST_CLAUDE_REPLAY_CWD: resolve(
												this.projectDir,
												this.claudeReplay.reportedCwd,
											),
										}
									: {}),
								...(this.claudeReplay.enterPath
									? {
											CONDUIT_TEST_CLAUDE_REPLAY_ENTER_PATH: resolve(
												this.projectDir,
												this.claudeReplay.enterPath,
											),
										}
									: {}),
								...(this.claudeReplay.plan
									? {
											CONDUIT_TEST_CLAUDE_REPLAY_PLAN: JSON.stringify(
												this.claudeReplay.plan,
											),
										}
									: {}),
								...(this.claudeReplay.subagentReads
									? { CONDUIT_TEST_CLAUDE_REPLAY_SUBAGENT_READS: "1" }
									: {}),
								...(this.claudeReplay.holdBeforeResult
									? {
											CONDUIT_TEST_CLAUDE_REPLAY_RESULT_RELEASE: join(
												this.root,
												"claude-replay-release",
											),
										}
									: {}),
							}
						: {}),
					CONDUIT_TEST_ENQUEUE_MARK_DELAY_MS: String(this.enqueueMarkDelayMs),
					...Object.fromEntries(
						[
							[
								"CONDUIT_TEST_RUNNER_HELLO_DELAY_MS",
								this.runnerLifecycle?.helloDelayMs,
							],
							[
								"CONDUIT_TEST_RUNNER_IDLE_EXIT_DELAY_MS",
								this.runnerLifecycle?.idleExitDelayMs,
							],
							[
								"CONDUIT_TEST_RUNNER_IDLE_DAY_MS",
								this.runnerLifecycle?.idleDayMs,
							],
						]
							.filter(([, value]) => value !== undefined)
							.map(([key, value]) => [key, String(value)]),
					),
					...(this.runnerLifecycle?.suspendIdleExit
						? { CONDUIT_TEST_RUNNER_SUSPEND_IDLE_EXIT: "1" }
						: {}),
					...(this.runnerLifecycle?.nonDefaultConfigDir
						? {
								CONDUIT_TEST_DAEMON_CONFIG_DIR: this.configDir,
							}
						: {}),
					...(this.runnerLifecycle?.idleTimeoutMs !== undefined
						? {
								CONDUIT_TEST_RUNNER_IDLE_MS: String(
									this.runnerLifecycle.idleTimeoutMs,
								),
							}
						: {}),
					...(this.runnerLifecycle?.serverProtocolVersion !== undefined
						? {
								CONDUIT_TEST_SERVER_PROTOCOL_VERSION: String(
									this.runnerLifecycle.serverProtocolVersion,
								),
							}
						: {}),
					...(this.runnerLifecycle?.runnerHelloProtocolVersion !== undefined
						? {
								CONDUIT_TEST_RUNNER_HELLO_VERSION: String(
									this.runnerLifecycle.runnerHelloProtocolVersion,
								),
							}
						: {}),
					...(this.runnerLifecycle?.runnerHelloAfterFirst
						? { CONDUIT_TEST_RUNNER_HELLO_AFTER_FIRST: "1" }
						: {}),
					...(this.runnerLifecycle?.runnerHelloWithoutRunIds
						? { CONDUIT_TEST_RUNNER_HELLO_WITHOUT_RUN_IDS: "1" }
						: {}),
					...(this.runnerLifecycle?.runnerHelloWithoutCursorCredentials
						? { CONDUIT_TEST_RUNNER_HELLO_WITHOUT_CURSOR_CREDENTIALS: "1" }
						: {}),
					...(this.opencodeIdleTimeoutMs !== undefined
						? {
								CONDUIT_OPENCODE_IDLE_TIMEOUT_MS: String(
									this.opencodeIdleTimeoutMs,
								),
							}
						: {}),
					CONDUIT_TEST_QUERY_INITIALIZATION_DELAY_MS: String(
						options.queryInitializationDelayMs ??
							this.queryInitializationDelayMs,
					),
					...(this.draftPreWarmTtlMs === undefined
						? {}
						: {
								CONDUIT_TEST_DRAFT_PREWARM_TTL_MS: String(
									this.draftPreWarmTtlMs,
								),
							}),
					...(this.buildId ? { CONDUIT_TEST_BUILD_ID: this.buildId } : {}),
					...(this.upgradeSinkProof
						? { CONDUIT_TEST_UPGRADE_SINK_PROOF: "1" }
						: {}),
					...(this.subagentPollTimeoutMs !== undefined
						? {
								CONDUIT_TEST_SUBAGENT_POLL_TIMEOUT_MS: String(
									this.subagentPollTimeoutMs,
								),
							}
						: {}),
					CONDUIT_TEST_QUERY_INITIALIZATION_FAILURES: String(
						this.queryInitializationFailures,
					),
					...(this.restartProof
						? {
								CONDUIT_TEST_PROCESS_PROOF: join(this.root, "sdk-proof.ndjson"),
							}
						: {}),
					...(this.continuationSweepIntervalMs !== undefined
						? {
								CONDUIT_CONTINUATION_SWEEP_INTERVAL_MS: String(
									this.continuationSweepIntervalMs,
								),
							}
						: {}),
					...(this.holdRunnerAck
						? {
								CONDUIT_TEST_HOLD_RUNNER_ACK:
									this.holdRunnerAck === true
										? "text.delta"
										: this.holdRunnerAck,
							}
						: {}),
					...(this.holdRunnerOutput && this.generations.length === 0
						? { CONDUIT_TEST_HOLD_RUNNER_OUTPUT: this.holdRunnerOutput }
						: {}),
					...(this.shellEnvProof
						? { SHELL: "/bin/zsh", ZDOTDIR: join(this.root, "home") }
						: {}),
					NODE_ENV: "test",
					LOG_LEVEL: this.logLevel ?? this.claudeReplay?.logLevel ?? "error",
				}),
				stdio: ["ignore", "pipe", "pipe", "ipc"],
				// The Keeper's own process group, which a terminal's Ctrl-C reaches.
				detached: this.foregroundCli,
			},
		);
		this.child = child;
		child.stdout?.on("data", (data: Buffer) => {
			this.logs = (this.logs + data.toString()).slice(-8000);
			if (options.logFile) appendFileSync(options.logFile, data);
			if (this.serverLogFile && this.serverLogFile !== options.logFile)
				appendFileSync(this.serverLogFile, data);
		});
		child.stderr?.on("data", (data: Buffer) => {
			this.logs = (this.logs + data.toString()).slice(-8000);
			if (options.logFile) appendFileSync(options.logFile, data);
			if (this.serverLogFile && this.serverLogFile !== options.logFile)
				appendFileSync(this.serverLogFile, data);
		});
		let generation: Generation | undefined;
		let fakeSdkActive = false;
		let probeProjectDir = this.projectDir;
		const fakeSdkProjects = new Set<string>();
		this.exit = new Promise<void>((done) => {
			child.once("exit", (exitCode, signal) => {
				if (generation) Object.assign(generation, { exitCode, signal });
				done();
				if (generation && this.respawnOnExit && !this.supervisorStopped) {
					this.child = undefined;
					this.respawning = this.restart({
						...options,
						keepPort: true,
						skipBrowserProbe: true,
					}).catch((cause: unknown) => {
						this.ownershipErrors.push(cause);
					});
				}
			});
			child.once("error", () => done());
		});
		await new Promise<void>((done, fail) => {
			let finished = false;
			const timer = setTimeout(
				() => {
					if (child.pid !== undefined)
						this.marks.push({
							kind: "startup-phase",
							phase: "startup-timeout",
							pid: child.pid,
							at: Date.now(),
							elapsedMs: Math.round(performance.now() - startupAt),
						});
					finished = true;
					// The phases reached place a stall that happens after the daemon's
					// last log line, which the log alone cannot.
					const phases = this.marks.filter(
						(mark) => mark.kind === "startup-phase" && mark.pid === child.pid,
					);
					fail(
						new Error(
							`Server startup timeout\nphases: ${JSON.stringify(phases)}\n${this.logs}`,
						),
					);
				},
				remainingTimeout(
					this.deadline,
					options.startupTimeoutMs ??
						(this.deadline === undefined ? STARTUP_TIMEOUT_MS : undefined),
				),
			);
			const onExit = () => {
				finished = true;
				clearTimeout(timer);
				fail(new Error(`Server exited before ready\n${this.logs}`));
			};
			const onError = (error: Error) => {
				finished = true;
				clearTimeout(timer);
				fail(error);
			};
			child.once("exit", onExit);
			child.once("error", onError);
			const ready = (value: Generation) => {
				this.marks.push({
					kind: "startup-phase",
					phase: finished ? "ready-after-finish" : "ready-received",
					pid: value.pid,
					at: Date.now(),
					elapsedMs: Math.round(performance.now() - startupAt),
				});
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				child.off("exit", onExit);
				child.off("error", onError);
				generation = {
					...value,
					fakeSdkActive,
					startupMs: Math.round(performance.now() - startupAt),
				};
				this.port = generation.port;
				this.generations.push(generation);
				done();
			};
			child.on("message", (value: unknown) => {
				if (!isRecord(value) || value["channel"] !== "conduit-process-test")
					return;
				if (value["kind"] === "ready") {
					ready(value as unknown as Generation);
				} else if (value["kind"] === "fake-sdk-active") {
					if (
						value["module"] === sdkModule &&
						typeof value["projectDir"] === "string"
					) {
						fakeSdkProjects.add(value["projectDir"]);
						if (value["projectDir"] === probeProjectDir) {
							fakeSdkActive = true;
							if (generation) generation.fakeSdkActive = true;
						}
					}
				} else {
					const pid = value["pid"];
					if (
						typeof pid === "number" &&
						["runner-spawned", "runner-started", "query"].includes(
							String(value["kind"]),
						) &&
						!this.runnerStartTimes.has(pid)
					) {
						const current = cleanupProcesses.identify([pid]).get(pid);
						if (current?.state === "running" && current.startTime !== undefined)
							this.runnerStartTimes.set(pid, current.startTime);
					}
					this.marks.push(value as unknown as ProcessMark);
				}
			});
			if (this.foregroundCli) {
				void (async () => {
					while (!finished) {
						try {
							const status = await this.requestRpc({ _tag: "GetStatus" });
							const instances = await this.requestRpc({ _tag: "GetInstances" });
							if (
								child.pid &&
								(options.exactCliArgs ||
									// Port 0 until the HTTP server binds.
									(requestedPort === 0
										? status.port !== 0
										: status.port === requestedPort))
							) {
								ready({
									pid: child.pid,
									port: status.port,
									projects: status.projects.map(
										(project) => project.folders[0],
									),
									instances: instances.instances.map((instance) => ({
										managed: instance.managed,
										...(instance.url !== undefined
											? { url: instance.url }
											: {}),
									})),
								});
							}
						} catch {
							// The socket is absent until this foreground process listens.
						}
						if (!finished)
							await new Promise<void>((resolve) => setTimeout(resolve, 25));
					}
				})();
			}
		});
		this.rememberManagedOpenCode();
		// Project registration is lazy. Attach without sending a prompt so the
		// selected build must acknowledge its live fake factories before use.
		if (options.skipBrowserProbe || this.realSdk) return;
		const { projects: registered } = await this.requestRpc({
			_tag: "GetProjects",
		});
		const projects = registered.filter(
			(project) => !project.missing && project.unavailableReason === undefined,
		);
		const project =
			projects.find((project) => project.slug === "process-test") ??
			projects[0];
		// The ready handshake and daemon RPC succeeded. With no available project,
		// there are no project services to open, so the project SDK probe is inapplicable.
		if (!project) return;
		probeProjectDir = project.folders[0];
		fakeSdkActive = fakeSdkProjects.has(probeProjectDir);
		if (generation) generation.fakeSdkActive = fakeSdkActive;
		const probe = await ProcessBrowser.connect(
			this.port,
			undefined,
			undefined,
			project.slug,
			false,
			this.rpcDiagnostics,
			this.deadline,
		);
		try {
			// Activation arrives over IPC; polling spent wall time without helping
			// a cold daemon load its modules on a busy machine.
			const controller = new AbortController();
			const timer = setTimeout(
				() => controller.abort(),
				remainingTimeout(
					this.deadline,
					this.deadline === undefined ? 5000 : undefined,
				),
			);
			try {
				while (!this.generations.at(-1)?.fakeSdkActive) {
					await once(child, "message", { signal: controller.signal });
				}
			} catch (cause) {
				throw new Error(
					"Fake Claude SDK activation was not acknowledged; refusing to send prompts to this build",
					{ cause },
				);
			} finally {
				clearTimeout(timer);
			}
		} finally {
			await probe.close();
		}
	}

	get baseUrl(): string {
		return `http://127.0.0.1:${this.port}`;
	}

	/**
	 * Opens the replay plan's holds, as the in-process replayer does: the runner
	 * appends each hold it reaches to claude-replay-hold.reached and waits until
	 * the test has released as many. `fail` throws in place of the held line, as
	 * the SDK's stream does when its Claude process is killed.
	 */
	get claudeReplayer():
		| { held(): Promise<void>; release(): void; fail(): void }
		| undefined {
		if (!this.claudeReplay?.plan) return undefined;
		const lines = (file: string) =>
			existsSync(file)
				? readFileSync(file, "utf8").split("\n").filter(Boolean).length
				: 0;
		const hold = join(this.root, "claude-replay-hold");
		return {
			// The runner appends each hold it reaches; the test's timeout bounds the wait.
			held: () =>
				new Promise<void>((resolve) => {
					const check = () => {
						if (lines(`${hold}.reached`) <= lines(`${hold}.released`)) return;
						watcher.close();
						resolve();
					};
					const watcher = watch(this.root, check).on("error", () =>
						watcher.close(),
					);
					check();
				}),
			release: () => appendFileSync(`${hold}.released`, "release\n"),
			fail: () => appendFileSync(`${hold}.released`, "fail\n"),
		};
	}

	opencodeRequestBodies(): readonly {
		pid?: number;
		/** The serving process's CONDUIT_TEST_OPENCODE_STATE_PREFIX, which title servers inherit from managed accounts. */
		statePrefix?: string;
		method: string;
		path: string;
		body: string;
	}[] {
		const file = join(this.configDir, "fake-opencode-request-bodies.jsonl");
		return (
			this.recordedOpenCode?.requestBodies ??
			(existsSync(file)
				? readAppendedText(file)
						.trim()
						.split("\n")
						.filter(Boolean)
						.map(
							(line) =>
								JSON.parse(line) as {
									pid?: number;
									statePrefix?: string;
									method: string;
									path: string;
									body: string;
								},
						)
				: [])
		);
	}

	opencodeRequests() {
		const file = join(this.configDir, "fake-opencode-requests.jsonl");
		return existsSync(file)
			? readAppendedText(file)
					.trim()
					.split("\n")
					.filter(Boolean)
					.map(
						(line) =>
							JSON.parse(line) as {
								pid: number;
								at: number;
								method: string;
								url: string;
								directory?: string;
							},
					)
			: [];
	}

	opencodeStreamConnections() {
		const file = join(this.configDir, "fake-opencode-stream-connections.jsonl");
		return existsSync(file)
			? readAppendedText(file)
					.trim()
					.split("\n")
					.filter(Boolean)
					.map(
						(line) =>
							JSON.parse(line) as {
								pid: number;
								at: number;
								action: "open" | "close";
								connectionId: number;
								path: string;
							},
					)
			: [];
	}

	async emitOpenCodeEvent(
		envelope: unknown,
		instanceId: string = MANAGED_OPENCODE_ACCOUNT_ID,
	): Promise<void> {
		await this.openCodeTestCommand("emit-event", envelope, instanceId);
	}

	async closeOpenCodeStreams(
		options: { silenceReconnect?: boolean } = {},
	): Promise<void> {
		await this.openCodeTestCommand("close-streams", options);
	}

	/** Serve a status from /session/status and emit it as session.status. */
	async setOpenCodeStatus(
		directory: string,
		sessionID: string,
		status: { type: "busy" | "idle" | "retry"; [key: string]: unknown },
		instanceId: string = MANAGED_OPENCODE_ACCOUNT_ID,
	): Promise<void> {
		await this.openCodeTestCommand(
			"set-status",
			{ directory, sessionID, status },
			instanceId,
		);
	}

	/** Sample /session/status reads on arrival but answer them only on release. */
	async holdOpenCodeStatusReads(): Promise<void> {
		await this.openCodeTestCommand("hold-status", {});
	}

	async releaseOpenCodeStatusReads(): Promise<void> {
		await this.openCodeTestCommand("release-status", {});
	}

	/** Status reads held so far, with the statuses each one sampled. */
	opencodeHeldStatusReads() {
		const file = join(this.configDir, "fake-opencode-held-status.jsonl");
		return existsSync(file)
			? readAppendedText(file)
					.trim()
					.split("\n")
					.filter(Boolean)
					.map(
						(line) =>
							JSON.parse(line) as {
								at: number;
								directory?: string;
								statuses: string;
							},
					)
			: [];
	}

	/** Serve a pending prompt from /permission or /question and emit it as asked. */
	async addOpenCodePrompt(
		kind: "permission" | "question",
		directory: string,
		item: { id: string; sessionID: string; [key: string]: unknown },
		instanceId: string = MANAGED_OPENCODE_ACCOUNT_ID,
	): Promise<void> {
		await this.openCodeTestCommand(
			`add-${kind}`,
			{ directory, item },
			instanceId,
		);
	}

	/** Record but do not emit matching events from then on. */
	async dropOpenCodeEvents(
		rules: readonly { type: string; status?: string }[],
	): Promise<void> {
		await this.openCodeTestCommand("drop-events", { rules });
	}

	/** Answer the next native create of the session with a 500. */
	async failOpenCodeCreate(sessionID: string): Promise<void> {
		await this.openCodeTestCommand("fail-create", { sessionID });
	}

	opencodeDroppedEvents(): unknown[] {
		const file = join(this.configDir, "fake-opencode-dropped-events.jsonl");
		return existsSync(file)
			? readAppendedText(file)
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line): unknown => JSON.parse(line))
			: [];
	}

	private async openCodeTestCommand(
		command: string,
		body: unknown,
		instanceId: string = MANAGED_OPENCODE_ACCOUNT_ID,
	): Promise<void> {
		const instance = Either.getOrThrowWith(
			loadDaemonConfigResult(this.configDir),
			(error) => error,
		)?.instances?.find(({ id }) => id === instanceId);
		if (!instance?.port)
			throw new Error(`No fake OpenCode instance ${instanceId}`);
		const response = await fetch(
			`http://127.0.0.1:${instance.port}/test/${command}`,
			{
				method: "POST",
				headers: {
					Authorization: `Basic ${Buffer.from(`${instance.env?.["OPENCODE_SERVER_USERNAME"] ?? "opencode"}:${instance.env?.["OPENCODE_SERVER_PASSWORD"]}`).toString("base64")}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(2000),
			},
		);
		if (!response.ok)
			throw new Error(`Fake OpenCode ${command}: ${response.status}`);
		await response.arrayBuffer();
	}

	claudeOptions(): readonly {
		pid: number;
		options: Record<string, unknown>;
		prompt?: string;
		configDir?: string | null;
		resumeId?: string | null;
	}[] {
		const file = join(this.root, "claude-options.jsonl");
		if (!existsSync(file)) return [];
		return readAppendedText(file)
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map(
				(line) =>
					JSON.parse(line) as {
						pid: number;
						options: Record<string, unknown>;
						prompt?: string;
						configDir?: string | null;
						resumeId?: string | null;
					},
			);
	}

	claudeTitles(): readonly { prompt: string; cwd?: string }[] {
		const file = join(this.root, "claude-titles.jsonl");
		if (!existsSync(file)) return [];
		return readAppendedText(file)
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => JSON.parse(line) as { prompt: string; cwd?: string });
	}

	async connect(
		sessionId?: string,
		originId?: string,
		projectSlug = "process-test",
		/** False keeps a large store's sidebar rows from each opening a detail stream. */
		followRows = true,
	): Promise<ProcessBrowser> {
		const browser = await ProcessBrowser.connect(
			this.port,
			sessionId,
			originId,
			projectSlug,
			followRows,
			this.rpcDiagnostics,
			this.deadline,
			this.pin,
		);
		this.browsers.push(browser);
		return browser;
	}

	/** Close before any SubscribePtys or ListPtys can discover hosted terminals. */
	async closePtyWithoutBrowser(ptyId: string): Promise<void> {
		const runtime = browserRpcRuntime(
			this.port,
			undefined,
			this.rpcDiagnostics,
		);
		try {
			const rpc = await runtime.runPromise(
				BrowserRpc.pipe(Effect.timeout(TIMEOUT_MS)),
			);
			await runtime.runPromise(
				rpc
					.ClosePty({ projectSlug: "process-test", ptyId })
					.pipe(Effect.timeout(TIMEOUT_MS)),
			);
		} finally {
			await runtime.dispose();
		}
	}

	async kill(): Promise<void> {
		await this.stop("SIGKILL");
	}

	async terminate(): Promise<void> {
		// Foreground runtime disposal takes about five seconds even without PTYs.
		await this.stop("SIGTERM", 10_000);
	}

	async signal(signal: "SIGINT" | "SIGTERM"): Promise<void> {
		await this.stop(signal, 10_000);
	}

	/** Bound assertion polls and direct RPCs by the fixture's shared deadline. */
	remainingTimeMs(timeoutMs?: number): number {
		return remainingTimeout(this.deadline, timeoutMs);
	}

	/** Fixture IPC and browser RPC travel independently; wait on the mark itself. */
	async waitForMark(
		predicate: (mark: ProcessMark) => boolean,
		cursor = 0,
		signal?: AbortSignal,
	): Promise<ProcessMark> {
		const controller = new AbortController();
		const timer = signal
			? undefined
			: setTimeout(() => controller.abort(), remainingTimeout(this.deadline));
		try {
			for (;;) {
				const mark = this.marks.slice(cursor).find(predicate);
				if (mark) return mark;
				if (!this.child) throw new Error("No server to receive fixture marks");
				await once(this.child, "message", {
					signal: signal ?? controller.signal,
				});
			}
		} finally {
			clearTimeout(timer);
		}
	}

	async runCli(
		args: string[],
		/** A cold CLI start can exceed the default bound on a loaded machine. */
		options: { timeoutMs?: number } = {},
	): Promise<{
		pid: number | undefined;
		code: number | null;
		signal: NodeJS.Signals | null;
		output: string;
	}> {
		if (!this.dist) throw new Error("CLI commands require a build");
		const child = spawn(
			process.execPath,
			[
				"--disable-warning=DEP0205",
				"--import",
				pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
				join(this.dist, "src/bin/cli.js"),
				...args,
			],
			{
				cwd: this.projectDir,
				env: this.environment,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let output = "";
		if (child.pid) this.cliPids.push(child.pid);
		for (const stream of [child.stdout, child.stderr])
			stream?.on("data", (data: Buffer) => {
				output = (output + data.toString()).slice(-8000);
			});
		return new Promise((done, fail) => {
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				child.kill("SIGKILL");
			}, options.timeoutMs ?? TIMEOUT_MS);
			child.once("error", (cause) => {
				clearTimeout(timer);
				fail(cause);
			});
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				if (timedOut) {
					fail(
						new Error(`CLI command did not exit: ${args.join(" ")}\n${output}`),
					);
					return;
				}
				done({ pid: child.pid, code, signal, output });
			});
		});
	}

	async shutdown(): Promise<void> {
		this.supervisorStopped = true;
		await this.respawning;
		const child = this.child;
		if (!child) return;
		let rpcFailure: unknown;
		if (child.exitCode === null && child.signalCode === null) {
			try {
				await this.requestRpc({ _tag: "Shutdown" });
			} catch (cause) {
				// A startup failure can remove IPC before its owned child exits.
				rpcFailure = cause;
			}
		}
		for (const connected of this.browsers) await connected.close();
		const force = setTimeout(() => child?.kill("SIGKILL"), 10_000);
		try {
			await this.exit;
			if (rpcFailure && child.signalCode === "SIGKILL") throw rpcFailure;
		} finally {
			clearTimeout(force);
		}
		this.child = undefined;
		for (const connected of this.browsers) await connected.close();
	}

	async waitForExit(
		options: { keepBrowsersOpen?: boolean } = {},
	): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			if (!options.keepBrowsersOpen)
				for (const browser of this.browsers) await browser.close();
			await Promise.race([
				this.exit,
				new Promise<never>((_done, fail) => {
					timer = setTimeout(
						() => fail(new Error("Server did not stop")),
						10_000,
					);
				}),
			]);
			this.child = undefined;
			for (const browser of this.browsers) await browser.close();
		} finally {
			clearTimeout(timer);
		}
	}

	/** The Daemon Generation the foreground CLI's Keeper serves, its one child. */
	servingPid(): number {
		const keeper = this.child?.pid;
		if (!this.foregroundCli || keeper === undefined)
			throw new Error("Only the foreground CLI runs under a Keeper");
		return Number(
			execFileSync("pgrep", ["-P", String(keeper)], {
				encoding: "utf8",
				timeout: 2000,
				maxBuffer: 4096,
			}).trim(),
		);
	}

	/**
	 * Asks for a Replace (RestartWithConfig over the CLI socket by default) and
	 * waits until the next Daemon Generation serves under the same Keeper.
	 */
	async replaceServer(
		ask: () => Promise<unknown> = () =>
			this.requestRpc({ _tag: "RestartWithConfig" }),
	): Promise<{ previous: number; next: number }> {
		const stdout = this.child?.stdout;
		if (!stdout) throw new Error("A Replace needs a running server");
		const previous = this.servingPid();
		let printed = "";
		const record = (data: Buffer) => {
			printed += data.toString();
		};
		stdout.on("data", record);
		const signal = AbortSignal.timeout(
			remainingTimeout(
				this.deadline,
				this.deadline === undefined ? STARTUP_TIMEOUT_MS : undefined,
			),
		);
		try {
			await ask();
			// A generation prints Ready. once it serves, which in a Replace is
			// after the one it replaced has exited.
			while (!printed.includes("Ready."))
				await once(stdout, "data", { signal });
		} catch (cause) {
			throw new Error(`Server was not replaced\n${this.logs}`, { cause });
		} finally {
			stdout.off("data", record);
		}
		return { previous, next: this.servingPid() };
	}

	async disconnectParent(): Promise<void> {
		const child = this.child;
		if (!child) throw new Error("No server child to disconnect");
		for (const browser of this.browsers) await browser.close();
		child.disconnect();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				this.exit,
				new Promise<never>((_done, fail) => {
					timer = setTimeout(
						() => fail(new Error("Child did not exit after parent disconnect")),
						8000,
					);
				}),
			]);
			this.child = undefined;
			for (const browser of this.browsers) await browser.close();
		} finally {
			clearTimeout(timer);
		}
	}

	private async stop(signal: NodeJS.Signals, timeoutMs = 6000): Promise<void> {
		this.supervisorStopped = true;
		await this.respawning;
		const child = this.child;
		if (!child) return;
		// Close clients before graceful disposal: RPC scopes can otherwise hold
		// the server open until the harness deadline kills it before runner cleanup.
		if (signal !== "SIGKILL")
			for (const browser of this.browsers) await browser.close();
		// Under the Keeper, Ctrl-C and a crash reach its whole process group;
		// SIGTERM, as a service manager sends it, reaches the Keeper alone.
		const signalServer = (sent: NodeJS.Signals) => {
			if (!this.foregroundCli || sent === "SIGTERM" || child.pid === undefined)
				return child.kill(sent);
			try {
				return process.kill(-child.pid, sent);
			} catch {
				return false;
			}
		};
		signalServer(signal);
		// Bound server disposal even if an independent runner is unresponsive.
		const force = setTimeout(() => signalServer("SIGKILL"), timeoutMs);
		try {
			await this.exit;
		} finally {
			clearTimeout(force);
			this.child = undefined;
			for (const browser of this.browsers) await browser.close();
		}
	}

	get logTail(): string {
		return this.logs;
	}

	private rpcBuildIdentity(): RpcBuildIdentity {
		const stamp = this.dist ? join(this.dist, "src/lib/build-id.js") : null;
		return {
			client: "source",
			server: this.dist ? "dist" : "source",
			dist: this.dist ?? null,
			buildId:
				this.buildId ??
				(stamp
					? existsSync(stamp)
						? (readFileSync(stamp, "utf8").match(
								/BUILD_ID\s*=\s*["']([^"']+)["']/,
							)?.[1] ?? null)
						: null
					: "dev"),
			builtAt:
				stamp && existsSync(stamp) ? statSync(stamp).mtime.toISOString() : null,
		};
	}

	/** Keep the original IPC error, and retain its undecoded payload for proof. */
	requestRpc<R extends WsRpcRequest>(
		request: R,
	): ReturnType<typeof sendRpcRequest<R>> {
		if (request._tag === "SetPin") this.pin = request.pin ?? undefined;
		const endpoint = join(this.configDir, "relay.sock");
		return sendRpcRequest(
			endpoint,
			request,
			// Teardown must still stop the owned daemon after a test deadline.
			this.deadline === undefined || request._tag === "Shutdown"
				? {}
				: { requestTimeoutMs: remainingTimeout(this.deadline) },
		).catch((error: unknown) => {
			if (Schema.isSchemaError(error)) {
				this.rpcDiagnostics.capture(
					endpoint,
					request._tag,
					JSON.stringify("input" in error.issue ? error.issue.input : null) ??
						"null",
					error,
				);
			}
			throw error;
		});
	}

	proof() {
		return {
			root: this.root,
			configDir: this.configDir,
			disposed: this.disposed,
			runnerCleanup: this.runnerCleanup,
			managedCleanup: this.managedCleanup,
			...(this.cachedLegacyStoreWitness !== undefined
				? { legacyStoreWitness: this.cachedLegacyStoreWitness }
				: {}),
			ownedOpenCodePids: [...this.ownedOpenCodeProcesses.values()].flatMap(
				(pids) => [...pids],
			),
			observedOpenCodePids: [...this.observedOpenCodeProcesses],
			remainingObservedOpenCodePids: [...this.observedOpenCodeProcesses].filter(
				isProcessAlive,
			),
			generations: this.generations,
			buildIdentity: this.rpcDiagnostics.buildIdentity,
			rpcDecodeFailures: this.rpcDiagnostics.failures,
			configReadErrors: [...this.configReadErrors],
			marks: this.marks,
			cliPids: this.cliPids,
			frames: this.browsers.map((browser) =>
				browser.frames.map(({ message, at }) => ({
					message,
					at: at.toString(),
				})),
			),
			logTail: this.logs,
		};
	}

	private rememberManagedOpenCode(): void {
		const loaded = loadDaemonConfigResult(this.configDir);
		// Config-safety scenarios deliberately damage this file. Record the read
		// failure, retain already authenticated ownership, and still read the
		// fixture ledger: its children need termination proof either way.
		if (loaded._tag === "Failure" && loaded.failure._tag !== "NotFound")
			this.configReadErrors.add(loaded.failure.message);
		const instances =
			loaded._tag === "Success" ? (loaded.success.instances ?? []) : [];
		for (const instance of instances) {
			if (
				instance.managed &&
				instance.driver !== "claude" &&
				instance.processIdentity
			) {
				const token = instance.processIdentity.token;
				if (this.ownedOpenCode.has(token)) continue;
				this.ownedOpenCode.set(token, instance);
				const pids = new Set<number>();
				pids.add(instance.processIdentity.supervisorPid);
				if (instance.pid !== undefined) pids.add(instance.pid);
				this.ownedOpenCodeProcesses.set(token, pids);
			}
		}
		const ledger = join(this.configDir, "fake-opencode-pids.jsonl");
		if (!existsSync(ledger)) return;
		for (const line of readAppendedText(ledger).split("\n")) {
			let entry: unknown;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (!isRecord(entry)) continue;
			const pid = entry["pid"];
			const captured =
				typeof pid === "number" &&
				[...this.ownedOpenCode].some(
					([token, record]) =>
						record.processIdentity?.supervisorPid === entry["groupPid"] &&
						this.ownedOpenCodeProcesses.get(token)?.has(pid),
				);
			if (captured || this.ownedOpenCode.size === 0) {
				for (const key of ["pid", "childPid", "groupPid"]) {
					const observed = entry[key];
					if (
						typeof observed === "number" &&
						Number.isSafeInteger(observed) &&
						observed > 0
					)
						// Observations require termination proof without granting authority.
						this.observedOpenCodeProcesses.add(observed);
				}
			}
			if (
				typeof entry["pid"] !== "number" ||
				typeof entry["childPid"] !== "number" ||
				!Number.isSafeInteger(entry["childPid"]) ||
				entry["childPid"] <= 0
			)
				continue;
			for (const [token, record] of this.ownedOpenCode) {
				const pids = this.ownedOpenCodeProcesses.get(token);
				if (
					record.processIdentity?.supervisorPid === entry["groupPid"] &&
					pids?.has(entry["pid"])
				)
					// The isolated ledger adds liveness checks, never signal authority.
					pids.add(entry["childPid"]);
			}
		}
	}

	ownedOpenCodePids(): number[] {
		this.rememberManagedOpenCode();
		return [...this.ownedOpenCodeProcesses.values()].flatMap((pids) => [
			...pids,
		]);
	}

	runnerPids(): number[] {
		const serverPids = new Set(
			this.generations.map((generation) => generation.pid),
		);
		return [
			...new Set([
				...this.marks.flatMap((mark) =>
					(mark.kind === "runner-started" ||
						mark.kind === "runner-spawned" ||
						mark.kind === "query") &&
					Number.isSafeInteger(mark.pid) &&
					mark.pid > 0 &&
					!serverPids.has(mark.pid)
						? [mark.pid]
						: [],
				),
				...(this.runnerCleanup?.runnerPids ?? []),
			]),
		];
	}

	remainingRunnerPids(): number[] {
		return this.runnerPids().filter((pid) => {
			const startTime = this.runnerStartTimes.get(pid);
			return startTime === undefined
				? testRunnerAlive(pid)
				: sameProcess(
						{ pid, startTime },
						cleanupProcesses.identify([pid]).get(pid),
					) !== "gone";
		});
	}

	signalOwnedRunner(pid: number, signal: NodeJS.Signals): boolean {
		const startTime = this.runnerStartTimes.get(pid);
		const current = cleanupProcesses.identify([pid]).get(pid);
		if (
			startTime === undefined ||
			sameProcess({ pid, startTime }, current) !== "same"
		)
			return false;
		try {
			process.kill(pid, signal);
			return true;
		} catch (cause) {
			if (isRecord(cause) && cause["code"] === "ESRCH") return false;
			throw cause;
		}
	}

	assertNoRunners(): void {
		const remaining = this.remainingRunnerPids();
		if (remaining.length > 0)
			throw new Error(
				`Claude runners still alive for ${this.configDir}: ${remaining.join(", ")}`,
			);
	}

	async dispose(): Promise<void> {
		this.supervisorStopped = true;
		await this.respawning;
		if (this.disposed) {
			this.assertNoRunners();
			return;
		}
		const failures: unknown[] = [];
		try {
			const removalSaveGate = join(this.root, "removal-config-rename-gated");
			if (existsSync(removalSaveGate))
				writeFileSync(`${removalSaveGate}-release`, "cleanup");
			const eventGate = join(this.root, "opencode-event-gated");
			if (existsSync(eventGate))
				writeFileSync(`${eventGate}-release`, "cleanup");
			if (this.blockCapabilitiesProbe) {
				writeFileSync(join(this.root, "capabilities-probe-release"), "release");
				writeFileSync(
					join(this.root, "capabilities-probe-gated-release"),
					"release",
				);
			}
			// A deliberately damaged config has no project gates to release;
			// rememberManagedOpenCode records the read failure.
			for (const project of Either.getOrUndefined(
				loadDaemonConfigResult(this.configDir),
			)?.projects ?? []) {
				if (!project.path.startsWith(`${this.root}/`)) continue;
				for (const name of ["recovery-gated", "recovery-fail-after-adoption"]) {
					const gate = join(project.path, ".conduit", name);
					if (existsSync(gate)) writeFileSync(`${gate}-release`, "cleanup");
				}
			}
			this.rememberManagedOpenCode();
		} catch (cause) {
			failures.push(cause);
		}
		try {
			if (this.generations.some(({ pid }) => pid === this.child?.pid))
				await this.shutdown();
			else await this.stop("SIGTERM");
		} catch (cause) {
			failures.push(cause);
		}
		try {
			await this.stop("SIGKILL");
		} catch (cause) {
			failures.push(cause);
		}
		try {
			this.rememberManagedOpenCode();
		} catch (cause) {
			failures.push(cause);
		}
		// Retain authenticated ownership across deliberately corrupted configs.
		// Historical numeric IDs in the fixture ledger can be reused.
		const managedEvidence = new Map<
			string,
			(typeof this.managedCleanup)[number]
		>();
		let unverifiedManagedOwner = false;
		for (const [token, record] of this.ownedOpenCode) {
			const pids = this.ownedOpenCodeProcesses.get(token);
			if (!record.processIdentity || !pids) {
				failures.push(
					new Error(`Managed fixture identity missing at ${this.root}`),
				);
				continue;
			}
			const evidence = {
				supervisorPid: record.processIdentity.supervisorPid,
				controlAuthenticated: false,
				stopAccepted: false,
				pids: [] as number[],
				remainingPids: [] as number[],
			};
			this.managedCleanup.push(evidence);
			managedEvidence.set(token, evidence);
			try {
				const owned = await inspectManagedOpenCodeProcess(
					record.processIdentity,
				);
				if (owned) {
					evidence.controlAuthenticated = true;
					pids.add(owned.pid);
					pids.add(owned.launchPid);
					this.rememberManagedOpenCode();
					evidence.stopAccepted = await stopManagedOpenCode({
						...record,
						pid: owned.pid,
					});
				} else if (isProcessAlive(record.processIdentity.supervisorPid)) {
					unverifiedManagedOwner = true;
					failures.push(
						new Error(
							`Cannot verify managed fixture cleanup; recovery retained at ${this.root}`,
						),
					);
				}
			} catch (cause) {
				failures.push(
					new Error(
						`Cannot verify managed fixture cleanup; recovery retained at ${this.root}`,
						{ cause },
					),
				);
			}
		}
		const managedDeadline = Date.now() + 15_000;
		while (
			!unverifiedManagedOwner &&
			[...this.ownedOpenCodePids(), ...this.observedOpenCodeProcesses].some(
				isProcessAlive,
			) &&
			Date.now() < managedDeadline
		)
			await new Promise<void>((done) => setTimeout(done, 25));
		for (const [token, evidence] of managedEvidence) {
			evidence.pids = [...(this.ownedOpenCodeProcesses.get(token) ?? [])];
			evidence.remainingPids = evidence.pids.filter(isProcessAlive);
			if (!unverifiedManagedOwner && evidence.remainingPids.length > 0)
				failures.push(
					new Error(
						`Managed fixture processes still alive: ${evidence.remainingPids.join(", ")}; recovery retained at ${this.root}`,
					),
				);
		}
		const remainingObserved = [...this.observedOpenCodeProcesses].filter(
			isProcessAlive,
		);
		if (!unverifiedManagedOwner && remainingObserved.length > 0)
			failures.push(
				new Error(
					`Observed fixture processes still alive: ${remainingObserved.join(", ")}; recovery retained at ${this.root}`,
				),
			);
		clearInterval(this.ownershipObserver);
		failures.push(...this.ownershipErrors);
		// These PIDs came from fixture-owned spawn/query marks. Registration files
		// can disappear and suspended runners cannot answer a shutdown handshake.
		for (const pid of this.remainingRunnerPids()) {
			try {
				const startTime = this.runnerStartTimes.get(pid);
				const current = cleanupProcesses.identify([pid]).get(pid);
				if (
					startTime === undefined ||
					sameProcess({ pid, startTime }, current) !== "same"
				)
					continue;
				process.kill(pid, "SIGKILL");
			} catch (cause) {
				if (!(isRecord(cause) && cause["code"] === "ESRCH"))
					failures.push(cause);
			}
		}
		try {
			this.runnerCleanup = await cleanupTestClaudeRunners(
				this.root,
				this.runnerPids(),
				this.configDir,
				this.projectDir,
				this.runnerStartTimes,
			);
		} catch (cause) {
			failures.push(cause);
		}
		try {
			this.assertNoRunners();
		} catch (cause) {
			failures.push(cause);
		}
		try {
			const hostClient = this.dist
				? ((await import(
						pathToFileURL(
							join(this.dist, "src/lib/terminal/pty-host-client.js"),
						).href
					)) as typeof import("../../src/lib/terminal/pty-host-client.js"))
				: { stopPtyHost };
			await hostClient.stopPtyHost({ configDir: this.configDir, force: true });
		} catch (cause) {
			failures.push(cause);
		}
		if (this.defaultOpenCode) {
			const server = this.defaultOpenCode;
			try {
				await new Promise<void>((done, fail) => {
					server.close((error) => (error ? fail(error) : done()));
					server.closeAllConnections();
				});
				this.defaultOpenCode = undefined;
			} catch (cause) {
				failures.push(cause);
			}
		}
		if (this.recordedOpenCode) {
			try {
				await this.recordedOpenCode.stop();
				this.recordedOpenCode = undefined;
			} catch (cause) {
				failures.push(cause);
			}
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1)
			throw new AggregateError(
				failures,
				`Harness cleanup failed; recovery retained at ${this.root}`,
			);
		if (this.legacyStoreWitness) {
			this.cachedLegacyStoreWitness = readFileSync(
				join(this.root, "legacy-store-witness.jsonl"),
				"utf8",
			);
		}
		// Keep registration/socket evidence if cleanup cannot prove termination.
		rmSync(this.root, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 100,
		});
		this.disposed = true;
	}
}

export class ProcessBrowser {
	readonly frames: BrowserFrame[] = [];
	readonly originId: string;
	private readonly waiters = new Set<() => void>();
	private wakePending = false;
	private readonly messageListeners = new Set<
		(message: Record<string, unknown>) => void
	>();
	private closed = false;
	private failure: Error | undefined;
	private ptys: Fiber.Fiber<void, unknown> | undefined;
	private approvals: Fiber.Fiber<void, unknown> | undefined;
	// The terminal feed in use; one moved by `followPtys` is retired, so its
	// end is not a failure and its late envelopes are dropped.
	private ptysFeed = { retired: false };
	private projectSettings: Fiber.Fiber<void, unknown> | undefined;
	private instanceFeed: Fiber.Fiber<void, unknown> | undefined;
	private sessions: Fiber.Fiber<void, unknown> | undefined;
	private sessionsReady: Promise<void> | undefined;
	private readonly shown = shownSessions();
	private readonly details = new Map<string, Promise<void>>();
	private readonly detailFibers = new Set<Fiber.Fiber<void, unknown>>();
	private readonly families = new Map<string, Promise<void>>();
	private readonly familyFibers = new Set<Fiber.Fiber<void, unknown>>();
	private constructor(
		private readonly runtime: ManagedRuntime.ManagedRuntime<BrowserRpc, never>,
		readonly rpc: BrowserRpc["Service"],
		originId: string,
		private projectSlug: string,
		private readonly followRows: boolean,
		private readonly deadline?: number,
	) {
		this.originId = originId;
	}

	static async connect(
		port: number,
		sessionId?: string,
		originId: string = randomUUID(),
		projectSlug = "process-test",
		followRows = true,
		diagnostics?: RpcDecodeDiagnostics,
		deadline?: number,
		pin?: string,
	): Promise<ProcessBrowser> {
		let browser: ProcessBrowser | undefined;
		let connectionFailure: Error | undefined;
		const runtime = browserRpcRuntime(
			port,
			(error) => {
				connectionFailure = error;
				browser?.fail(error);
			},
			diagnostics,
			pin,
		);
		const rpc = await runtime
			.runPromise(BrowserRpc.pipe(Effect.timeout(remainingTimeout(deadline))))
			.catch(async (error: unknown) => {
				await runtime.dispose();
				throw error;
			});
		browser = new ProcessBrowser(
			runtime,
			rpc,
			originId,
			projectSlug,
			followRows,
			deadline,
		);
		if (connectionFailure) browser.fail(connectionFailure);
		try {
			await Promise.all([
				browser.followPtys(),
				browser.watchApprovals(),
				browser.watchProjectSettings(),
				browser.followSessions(),
			]);
			if (sessionId) await browser.view(sessionId);
			return browser;
		} catch (error) {
			await browser.close();
			throw error;
		}
	}

	private fail(error: unknown): void {
		if (this.closed) return;
		this.failure = error instanceof Error ? error : new Error(String(error));
		for (const notify of this.waiters) notify();
	}

	private watch<A, E>(
		stream: Stream.Stream<A, E>,
		record: (envelope: A) => Effect.Effect<void, unknown>,
		feed?: { readonly retired: boolean },
	): Fiber.Fiber<void, unknown> {
		return this.runtime.runFork(
			Stream.runForEach(stream, record).pipe(
				Effect.onExit((exit) =>
					Effect.sync(() => {
						if (feed?.retired) return;
						if (Exit.isFailure(exit)) this.fail(Cause.squash(exit.cause));
						else this.fail(new Error("Browser RPC subscription ended"));
					}),
				),
			),
		);
	}

	private record(message: Record<string, unknown>): void {
		this.frames.push({ message, at: process.hrtime.bigint() });
		for (const notify of this.messageListeners) notify(message);
		// Waiters rescan from their cursor (a predicate may look at later frames),
		// so wake them once per burst: a 5,001-row snapshot woke each one per row,
		// quadratic work that starved the worker on slow CI runners.
		if (this.wakePending) return;
		this.wakePending = true;
		queueMicrotask(() => {
			this.wakePending = false;
			for (const notify of this.waiters) notify();
		});
	}

	/**
	 * Follow the project's terminals as the browser does. Each SubscribePtys
	 * envelope is recorded as a `{ type: "pty", ...envelope }` frame.
	 */
	async followPtys(projectSlug = this.projectSlug): Promise<void> {
		const cursor = this.frames.length;
		// A feed moved to another project is retired, as the browser's is.
		this.ptysFeed.retired = true;
		const previous = this.ptys;
		if (previous) await this.runtime.runPromise(Fiber.interrupt(previous));
		const feed = { retired: false };
		this.ptysFeed = feed;
		this.ptys = this.watch(
			this.rpc.SubscribePtys({ projectSlug }),
			(envelope) =>
				Effect.sync(() => {
					if (!feed.retired) this.record({ type: "pty", ...envelope });
				}),
			feed,
		);
		await this.waitFor(
			(message) =>
				message["type"] === "pty" && message["_tag"] === "synchronized",
			cursor,
			STARTUP_TIMEOUT_MS,
		);
	}

	// The approvals subscription, recorded as frames in the harness's own
	// vocabulary: `permission_pending` / `question_pending` carry the card, and
	// `approval_removed` its resolution.
	private async watchApprovals(): Promise<void> {
		const cursor = this.frames.length;
		// The daemon's wire version, as the page reads it for its version banner.
		const status = await this.runtime.runPromise(
			Stream.runHead(this.rpc.SubscribeServerStatus({})),
		);
		const feed = this.rpc.SubscribeApprovals(
			Option.exists(status, (s) => s.protocolVersion < WS_PROTOCOL_VERSION)
				? { projectSlug: this.projectSlug }
				: {},
		);
		this.approvals = this.watch(feed, (envelope) =>
			Effect.sync(() => {
				this.record({ type: "approvals", ...envelope });
				const items =
					envelope._tag === "snapshot"
						? envelope.rows
						: envelope._tag === "upsert"
							? [envelope.item]
							: [];
				for (const item of items)
					this.record({ ...item, type: `${item._tag}_pending` });
				if (envelope._tag === "remove")
					this.record({ type: "approval_removed", id: envelope.id });
			}),
		);
		await this.waitFor(
			(message) =>
				message["type"] === "approvals" && message["_tag"] === "synchronized",
			cursor,
			STARTUP_TIMEOUT_MS,
		);
	}

	// Project settings and live project facts, each row recorded as a
	// `{ type: "project_setting", ...row }` frame.
	private async watchProjectSettings(): Promise<void> {
		const cursor = this.frames.length;
		this.projectSettings = this.watch(
			this.rpc.SubscribeProjectSettings({ projectSlug: this.projectSlug }),
			(envelope) =>
				Effect.sync(() => {
					this.record({ type: "project_settings", ...envelope });
					const rows =
						envelope._tag === "snapshot"
							? envelope.rows
							: envelope._tag === "upsert"
								? [envelope.item]
								: [];
					for (const row of rows)
						this.record({ ...row, type: "project_setting" });
				}),
		);
		await this.waitFor(
			(message) =>
				message["type"] === "project_settings" &&
				message["_tag"] === "synchronized",
			cursor,
			STARTUP_TIMEOUT_MS,
		);
	}

	/**
	 * Follow the project's session list as the sidebar does. Each row is
	 * recorded as a `session_row` frame and each removal as `session_removed`;
	 * what a row reads with its root's tasks is a `session_shown` frame.
	 */
	followSessions(): Promise<void> {
		if (this.sessionsReady) return this.sessionsReady;
		this.sessionsReady = (async () => {
			const cursor = this.frames.length;
			this.sessions = this.watch(this.rpc.SubscribeShell({}), (envelope) =>
				Effect.gen({ self: this }, function* () {
					this.record({ type: "shell", ...envelope });
					if (envelope._tag === "snapshot")
						this.record({ type: "session_snapshot" });
					const rows =
						envelope._tag === "snapshot"
							? envelope.rows
							: envelope._tag === "upsert"
								? [envelope.item]
								: [];
					for (const row of rows) this.record({ ...row, type: "session_row" });
					for (const session of this.shown(envelope))
						this.record({ ...session, type: "session_shown" });
					// The feed spans every project; following another project's
					// rows would tie this browser to that project's lifetime.
					if (this.followRows)
						yield* Effect.forEach(
							rows.filter((row) => row.projectSlug === this.projectSlug),
							(row) => Effect.promise(() => this.followSession(row.id)),
							{ discard: true },
						);
					if (envelope._tag === "remove")
						this.record({ type: "session_removed", id: envelope.id });
				}),
			);
			await this.waitFor(
				(message) =>
					message["type"] === "shell" && message["_tag"] === "synchronized",
				cursor,
				STARTUP_TIMEOUT_MS,
			);
		})();
		return this.sessionsReady;
	}

	/** Records each in-app alert as `{ type: "alert", ... }`; resolves once live. */
	async followAlerts(): Promise<void> {
		const cursor = this.frames.length;
		this.detailFibers.add(
			this.watch(this.rpc.SubscribeAlerts({}), (envelope) =>
				Effect.sync(() => this.record({ ...envelope, type: "alert" })),
			),
		);
		await this.waitFor(
			(message) =>
				message["type"] === "alert" && message["_tag"] === "synchronized",
			cursor,
		);
	}

	followSession(sessionId: string): Promise<void> {
		const existing = this.details.get(sessionId);
		if (existing) return existing;
		const ready = (async () => {
			const cursor = this.frames.length;
			const assemble = assembleDetailRows();
			this.detailFibers.add(
				this.watch(
					this.rpc
						.SubscribeSessionDetail({
							sessionId,
						})
						.pipe(decodeSessionDetail),
					(envelope) =>
						Effect.sync(() => {
							this.record({ type: "session_detail", sessionId, ...envelope });
							const items =
								envelope._tag === "snapshot"
									? envelope.rows
									: envelope._tag === "upsert"
										? [envelope.item]
										: [];
							for (const item of items) {
								const message = assemble(item);
								if (message)
									this.record({
										...message,
										type: "transcript_message",
										sessionId,
									});
							}
						}),
				),
			);
			await this.waitFor(
				(message) =>
					message["type"] === "session_detail" &&
					message["sessionId"] === sessionId &&
					message["_tag"] === "synchronized",
				cursor,
			);
		})();
		this.details.set(sessionId, ready);
		return ready;
	}

	followFamily(sessionId: string): Promise<void> {
		const existing = this.families.get(sessionId);
		if (existing) return existing;
		const ready = (async () => {
			const cursor = this.frames.length;
			this.familyFibers.add(
				this.watch(
					this.rpc.SubscribeSessionFamily({
						sessionId,
					}),
					(envelope) =>
						Effect.gen({ self: this }, function* () {
							this.record({ type: "family", familyOf: sessionId, ...envelope });
							const rows =
								envelope._tag === "snapshot"
									? envelope.rows
									: envelope._tag === "upsert"
										? [envelope.item]
										: [];
							for (const row of rows)
								this.record({ ...row, type: "session_row" });
							for (const session of this.shown(envelope))
								this.record({ ...session, type: "session_shown" });
							yield* Effect.forEach(
								rows,
								(row) => Effect.promise(() => this.followSession(row.id)),
								{ discard: true },
							);
						}),
				),
			);
			await this.waitFor(
				(message) =>
					message["type"] === "family" &&
					message["familyOf"] === sessionId &&
					message["_tag"] === "synchronized",
				cursor,
			);
		})();
		this.families.set(sessionId, ready);
		return ready;
	}

	private run<A, E>(
		effect: Effect.Effect<A, E>,
		timeoutMs = remainingTimeout(this.deadline),
	): Promise<A> {
		return this.runtime.runPromise(
			effect.pipe(Effect.timeout(remainingTimeout(this.deadline, timeoutMs))),
		);
	}

	async shutdown(): Promise<void> {
		await this.run(this.rpc.Shutdown({}));
	}

	async instances() {
		return this.run(this.rpc.GetInstances({}));
	}

	/** Follow the account list as Settings does; each update is an `instances` frame. */
	followInstances(): void {
		this.instanceFeed ??= this.watch(
			this.rpc.SubscribeInstances({}),
			(update) =>
				Effect.sync(() => this.record({ type: "instances", ...update })),
		);
	}

	async instanceStatus(instanceId: string) {
		return this.run(this.rpc.GetInstanceStatus({ instanceId }));
	}

	async removeInstance(instanceId: string) {
		return this.run(this.rpc.RemoveInstance({ instanceId }));
	}

	async startInstance(instanceId: string) {
		return this.run(this.rpc.StartInstance({ instanceId }));
	}

	async stopInstance(instanceId: string) {
		return this.run(this.rpc.StopInstance({ instanceId }));
	}

	async getModels(instanceId?: string) {
		return this.run(
			this.rpc.GetModels({
				projectSlug: this.projectSlug,
				...(instanceId ? { instanceId } : {}),
			}),
		);
	}

	async borrowDraftModels(instanceId: string): Promise<() => Promise<void>> {
		const cursor = this.frames.length;
		const fiber = this.runtime.runFork(
			Stream.runForEach(
				this.rpc.SubscribeDraftModels({
					projectSlug: this.projectSlug,
					instanceId,
				}),
				(response) =>
					Effect.sync(() =>
						this.record({ type: "draft_models", instanceId, ...response }),
					),
			),
		);
		await this.waitFor(
			(message) =>
				message["type"] === "draft_models" &&
				message["instanceId"] === instanceId,
			cursor,
		);
		return async () => {
			await this.run(Fiber.interrupt(fiber));
		};
	}

	async updateInstance(
		instanceId: string,
		updates: { driver?: "opencode" | "claude"; env?: Record<string, string> },
	) {
		return this.run(this.rpc.UpdateInstance({ instanceId, ...updates }));
	}

	async daemonStatus() {
		return this.run(this.rpc.GetStatus({}));
	}

	onMessage(listener: (message: Record<string, unknown>) => void): () => void {
		for (const { message } of this.frames) listener(message);
		this.messageListeners.add(listener);
		return () => this.messageListeners.delete(listener);
	}

	get connected(): boolean {
		return !this.closed && !this.failure;
	}

	async createSession(
		title?: string,
		instanceId?: string,
		providerId: ProviderDriverKind = "claude",
		draft: {
			draftId?: string;
			modelProviderId?: string;
			modelId?: string;
			variant?: string;
			contextWindow?: string;
			permissionMode?: SessionPermissionMode;
			worktreePath?: string;
			/** False leaves the session unviewed, so its dones reach the alerts feed. */
			view?: boolean;
		} = {},
	): Promise<string> {
		const result = await this.run(
			this.rpc.CreateSession({
				...this.draftSessionPayload(providerId, instanceId, draft),
				...(draft.draftId ? { draftId: draft.draftId } : {}),
				...(title !== undefined ? { title } : {}),
			}),
		);
		if (draft.view !== false) await this.view(result.sessionId);
		return result.sessionId;
	}

	async preWarmDraft(
		draftId: string,
		draft: Parameters<ProcessBrowser["createSession"]>[3] = {},
		instanceId?: string,
		providerId: ProviderDriverKind = "claude",
	): Promise<void> {
		await this.run(
			this.rpc.PreWarmDraft({
				...this.draftSessionPayload(providerId, instanceId, draft),
				draftId,
			}),
		);
	}

	private draftSessionPayload(
		providerId: ProviderDriverKind,
		instanceId: string | undefined,
		draft: NonNullable<Parameters<ProcessBrowser["createSession"]>[3]>,
	) {
		return {
			permissionMode: draft.permissionMode ?? "ask",
			projectSlug: this.projectSlug,
			originId: this.originId,
			providerId,
			model: {
				providerId:
					draft.modelProviderId ??
					(providerId === "opencode" ? "fake" : providerId),
				modelId:
					draft.modelId ??
					(providerId === "opencode" ? "fake-model" : "sonnet"),
				variant: draft.variant ?? "",
				contextWindow:
					draft.contextWindow ?? (providerId === "opencode" ? "" : "200k"),
			},
			...(instanceId ? { instanceId: AccountIdSchema.make(instanceId) } : {}),
			...(draft.worktreePath ? { worktreePath: draft.worktreePath } : {}),
		};
	}

	async createPty(accountId?: string): Promise<PtyInfo> {
		const cursor = this.frames.length;
		await this.run(
			this.rpc.CreatePty({
				projectSlug: this.projectSlug,
				originId: this.originId,
				...(accountId ? { accountId } : {}),
			}),
		);
		const message = await this.waitFor(
			(frame) => frame["type"] === "pty" && frame["_tag"] === "upsert",
			cursor,
		);
		return message["item"] as PtyInfo;
	}

	async listPtys(): Promise<readonly PtyInfo[]> {
		return (
			await this.run(
				this.rpc.ListPtys({
					projectSlug: this.projectSlug,
					originId: this.originId,
				}),
			)
		).ptys;
	}

	async inputPty(ptyId: string, data: string): Promise<void> {
		await this.run(
			this.rpc.PtyInput({ projectSlug: this.projectSlug, ptyId, data }),
		);
	}

	async resizePty(ptyId: string, cols: number, rows: number): Promise<void> {
		await this.run(
			this.rpc.ResizePty({
				projectSlug: this.projectSlug,
				originId: this.originId,
				ptyId,
				cols,
				rows,
			}),
		);
	}

	async closePty(ptyId: string): Promise<void> {
		const cursor = this.frames.length;
		await this.run(this.rpc.ClosePty({ projectSlug: this.projectSlug, ptyId }));
		// The RPC reply can precede the coalesced PTY subscription event.
		await this.waitFor((message) => {
			const envelope = ptyEnvelope(message);
			return envelope?._tag === "remove" && envelope.id === ptyId;
		}, cursor);
	}

	/**
	 * Open a session as the browser's Open does: learn its project from the
	 * session, then view it. The card feed is every project's, so nothing
	 * moves (82tn.13).
	 */
	async open(sessionId: string): Promise<void> {
		const { projectSlug } = await this.run(
			this.rpc.ResolveSession({ sessionId }),
		);
		if (projectSlug !== null) this.projectSlug = projectSlug;
		await this.view(sessionId);
	}

	async view(sessionId: string): Promise<void> {
		await this.followSession(sessionId);
		await this.run(
			this.rpc.ViewSession({
				sessionId,
				originId: this.originId,
			}),
		);
		await this.followFamily(sessionId);
	}

	async preWarmSession(
		sessionId: string,
		timeoutMs = remainingTimeout(this.deadline),
	): Promise<void> {
		await this.followSession(sessionId);
		await this.run(this.rpc.PreWarmSession({ sessionId }), timeoutMs);
	}

	async send(
		sessionId: string,
		prompt: string,
		timeoutMs = remainingTimeout(this.deadline),
		delivery: "queue" | "steer" = "queue",
	): Promise<{ chunks: string[]; done: Record<string, unknown> }> {
		await this.followSession(sessionId);
		await this.followFamily(sessionId);
		// Shell completion can precede detail frames, so read prior IDs from history.
		const knownMessages = new Map<string, Set<string>>([
			[
				sessionId,
				new Set((await this.history(sessionId)).map((message) => message.id)),
			],
		]);
		for (const { message } of this.frames) {
			if (message["type"] !== "transcript_message") continue;
			const owner = String(message["sessionId"]);
			const ids = knownMessages.get(owner) ?? new Set<string>();
			ids.add(String(message["id"]));
			knownMessages.set(owner, ids);
		}
		const cursor = this.frames.length;
		const inputId = randomUUID();
		const result = await this.run(
			this.rpc["input.submit"]({
				sessionId,
				originId: this.originId,
				inputId,
				delivery,
				text: prompt,
			}),
			timeoutMs,
		);
		// A queued submit is never refused; only a steer can be.
		if (!result.ok) throw new Error(`submit refused: ${result.reason}`);
		await this.followSession(result.sessionId);
		const done = await this.waitForTurnEnd(
			result.sessionId,
			cursor,
			timeoutMs,
			// A steered input shares the running turn's original input identity.
			delivery === "queue" ? inputId : undefined,
		);
		// The detail source currently emits projected messages, not StoredEvents.
		// A fresh typed history read fences the final text against shell completion.
		const history = await this.history(result.sessionId);
		const previous = knownMessages.get(result.sessionId);
		const chunks = history
			.filter(
				(message) => message.role === "assistant" && !previous?.has(message.id),
			)
			.flatMap((message) => {
				const texts = (message.parts ?? [])
					.filter(
						(part) => part.type === "text" && typeof part.text === "string",
					)
					.map((part) => String(part.text));
				return texts.length ? texts : message.text ? [message.text] : [];
			});
		return { chunks, done };
	}

	/** Wait for an ended turn and an idle shell, proving the exact input's end
	 * even when the shell coalesces several native completions. */
	waitForTurnEnd(
		sessionId: string,
		cursor = 0,
		timeoutMs = remainingTimeout(this.deadline),
		inputId?: string,
	): Promise<Record<string, unknown>> {
		const endedBefore = Math.max(
			-1,
			...this.frames
				.slice(0, cursor)
				.filter(
					({ message }) =>
						message["type"] === "session_row" && message["id"] === sessionId,
				)
				.map(({ message }) => Number(message["lastTurnEndVersion"] ?? -1)),
		);
		/**
		 * Shell rows coalesce: a fast successor can replace this input's end before its idle row
		 * arrives. Its own durable transcript timing still proves completion, for a row the session
		 * has not left since; an earlier turn's idle row, before this one's busy row, never does.
		 */
		const endedInTranscript = (row: Record<string, unknown>) => {
			const at = this.frames.findIndex(({ message }) => message === row);
			const end = this.frames.findIndex(
				({ message }, index) =>
					index >= cursor &&
					message["type"] === "transcript_message" &&
					message["sessionId"] === sessionId &&
					message["inputId"] === inputId &&
					(message["turnTiming"] as { endedAt?: number } | undefined)
						?.endedAt !== undefined,
			);
			return (
				end !== -1 &&
				!this.frames
					.slice(at, end)
					.some(
						({ message }) =>
							message["type"] === "session_row" &&
							message["id"] === sessionId &&
							message["status"] === "busy",
					)
			);
		};
		return this.waitFor(
			(message) =>
				message["type"] === "session_row" &&
				message["id"] === sessionId &&
				(message["status"] === "idle" || message["status"] === "error") &&
				Number(message["lastTurnEndVersion"] ?? -1) > endedBefore &&
				(inputId === undefined ||
					message["lastTurnEndInputId"] === inputId ||
					endedInTranscript(message)),
			cursor,
			timeoutMs,
		);
	}

	/**
	 * Waits for a turn sent after `cursor` to reply, which shows its start snapshot is taken. The
	 * previous turn's last rows can land after the cursor on a slow machine, so they don't count.
	 */
	waitForReply(
		sessionId: string,
		cursor: number,
	): Promise<Record<string, unknown>> {
		const earlier = new Set(
			this.frames.slice(0, cursor).map(({ message }) => message["turnId"]),
		);
		return this.waitFor(
			(message) =>
				message["type"] === "transcript_message" &&
				message["sessionId"] === sessionId &&
				message["role"] === "assistant" &&
				!earlier.has(message["turnId"]),
			cursor,
		);
	}

	/** An ask's answer names its session; a bare id falls back to this tab's project. */
	private answerRoute(request: Record<string, unknown>) {
		const sessionId = request["sessionId"];
		return typeof sessionId === "string" && sessionId !== ""
			? { sessionId }
			: { projectSlug: this.projectSlug };
	}

	async answerApproval(
		request: Record<string, unknown>,
		decision: "allow" | "allow_always" | "deny",
	): Promise<void> {
		await this.run(
			this.rpc.RespondPermission({
				...this.answerRoute(request),
				originId: this.originId,
				commandId: randomUUID(),
				requestId: String(request["requestId"]),
				decision,
				...(decision === "allow_always"
					? { permissionDestination: "session" as const }
					: {}),
			}),
		);
	}

	async answerQuestion(
		request: Record<string, unknown>,
		answers: Record<string, string>,
	): Promise<void> {
		await this.run(
			this.rpc.AnswerQuestion({
				...this.answerRoute(request),
				originId: this.originId,
				commandId: randomUUID(),
				toolId: String(request["toolId"]),
				answers,
			}),
		);
	}

	async rejectQuestion(request: Record<string, unknown>): Promise<void> {
		await this.run(
			this.rpc.RejectQuestion({
				...this.answerRoute(request),
				originId: this.originId,
				commandId: randomUUID(),
				toolId: String(request["toolId"]),
			}),
		);
	}

	async history(sessionId: string) {
		await this.followSession(sessionId);
		return (await this.run(this.rpc.LoadMoreHistory({ sessionId }))).messages;
	}

	async setAutoSettle(days: number | null): Promise<void> {
		await this.run(
			this.rpc.SetAutoSettleSetting({ autoSettleAfterDays: days }),
		);
	}

	async restartServer(): Promise<void> {
		await this.run(this.rpc.RestartWithConfig({}));
	}

	async deleteSession(sessionId: string): Promise<void> {
		await this.followSession(sessionId);
		await this.run(
			this.rpc.DeleteSession({
				sessionId,
				originId: this.originId,
			}),
		);
	}

	async stopServer(
		sessionId: string,
		server: { pid: number; startedAt: number; port: number },
	): Promise<void> {
		await this.run(this.rpc.StopServer({ sessionId, server }));
	}

	async setSettled(sessionId: string, settled: boolean): Promise<void> {
		await this.run(
			this.rpc.SetSessionSettled({
				sessionId,
				settled,
				originId: this.originId,
			}),
		);
	}

	async switchAgent(sessionId: string, agentId: string): Promise<void> {
		await this.followSession(sessionId);
		await this.run(
			this.rpc.SwitchAgent({
				sessionId,
				agentId,
				originId: this.originId,
			}),
		);
	}

	/** The tray's Send now, and Resume on the oldest queued input; with `interrupt`, its Run now. */
	async sendNow(
		sessionId: string,
		inputId: string,
		interrupt = false,
	): Promise<void> {
		const result = await this.run(
			this.rpc["input.sendNow"]({
				sessionId,
				originId: this.originId,
				inputId,
				...(interrupt ? { interrupt: true } : {}),
			}),
		);
		if (!result.ok) throw new Error(`send now refused: ${result.reason}`);
	}

	async reloadSession(sessionId: string, signal?: AbortSignal): Promise<void> {
		await this.followSession(sessionId);
		await this.runtime.runPromise(
			this.rpc
				.ReloadProviderSession({
					sessionId,
					originId: this.originId,
					commandId: randomUUID(),
				})
				.pipe(Effect.timeout(remainingTimeout(this.deadline))),
			{ signal },
		);
	}

	waitFor(
		predicate: (message: Record<string, unknown>) => boolean,
		cursor = 0,
		timeoutMs = remainingTimeout(this.deadline),
	): Promise<Record<string, unknown>> {
		return new Promise((done, fail) => {
			const timer = setTimeout(
				() => {
					this.waiters.delete(check);
					fail(new Error("Timed out waiting for browser event"));
				},
				remainingTimeout(this.deadline, timeoutMs),
			);
			const check = () => {
				const frame = this.frames
					.slice(cursor)
					.find(({ message }) => predicate(message));
				if (frame || this.failure || this.closed) {
					clearTimeout(timer);
					this.waiters.delete(check);
					if (frame) done(frame.message);
					else fail(this.failure ?? new Error("Browser socket closed"));
				}
			};
			this.waiters.add(check);
			check();
		});
	}

	async close(): Promise<void> {
		this.closed = true;
		for (const notify of this.waiters) notify();
		if (this.ptys) await Effect.runPromise(Fiber.interrupt(this.ptys));
		if (this.approvals)
			await Effect.runPromise(Fiber.interrupt(this.approvals));
		if (this.projectSettings)
			await Effect.runPromise(Fiber.interrupt(this.projectSettings));
		if (this.instanceFeed)
			await Effect.runPromise(Fiber.interrupt(this.instanceFeed));
		if (this.sessions) await Effect.runPromise(Fiber.interrupt(this.sessions));
		for (const fiber of this.detailFibers)
			await Effect.runPromise(Fiber.interrupt(fiber));
		for (const fiber of this.familyFibers)
			await Effect.runPromise(Fiber.interrupt(fiber));
		await this.runtime.dispose();
	}
}
