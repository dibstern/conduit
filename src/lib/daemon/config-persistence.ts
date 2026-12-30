import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, open, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
	Data,
	Effect,
	Record,
	Result,
	Schema,
	SchemaParser,
	SchemaTransformation,
	Struct,
} from "effect";
import {
	type AccountsState,
	accountsStateFromConfig,
	migrateLegacyClaudeAccount,
	NO_OPENCODE_HEALTH,
	normalizeAccountConfig,
	resolve as resolveAccount,
} from "../account-directory.js";
import { CursorUsageBindingSchema } from "../contracts/account.js";
import { AccountColorSlotSchema } from "../contracts/account-color.js";
import { ExternalServe } from "../contracts/environment.js";
import {
	AccountUnroutable,
	UsageLimitsSettingSchema,
} from "../contracts/limit-recovery.js";
import {
	ManagedOpenCodeProcessIdentitySchema,
	ObservedOpenCodeProcessSchema,
} from "../contracts/managed-opencode.js";
import { ProjectColorSchema } from "../contracts/project-color.js";
import { SessionModeSchema } from "../contracts/project-file.js";
import { ProjectShellEnvConfigSchema } from "../contracts/project-shell-env.js";
import {
	AccountIdSchema,
	getProviderDriver,
	KnownProviderDriverKindSchema,
	MANAGED_OPENCODE_ACCOUNT_ID,
	migrateLegacyDefaultOpencodeInstanceId,
	PROVIDER_DRIVERS,
} from "../contracts/provider-instance.js";
import { SnapshotBudgetSchema } from "../contracts/session-diff.js";
import { AvatarChoiceSchema } from "../contracts/user-avatar.js";
import { EnrollFrom } from "../contracts/worker-pool.js";
import {
	DEFAULT_WORKTREE_CLEANUP,
	ProjectWorktreeCleanupSchema,
	type WorktreeCleanup,
	WorktreeCleanupSchema,
} from "../contracts/worktree.js";
import { DEFAULT_CONFIG_DIR } from "../env.js";
import { formatErrorDetail } from "../errors.js";
import {
	type ClaudeConfigDir,
	type ClaudeLaunchConfig,
	captureClaudeLaunchLogin,
	resolveClaudeAccountFolder,
} from "../provider/claude/claude-sdk-env.js";
import { RepositoryIdentitySchema } from "../shared-types.js";
import type { RecentProject } from "../types.js";
import { isRecord } from "../utils.js";
import {
	addRecent,
	deserializeRecent,
	serializeRecent,
} from "./recent-projects.js";

/** Days of inactivity before automatic settlement when no value is persisted. */
export const DEFAULT_AUTO_SETTLE_AFTER_DAYS = 3;
export const DEFAULT_AUTO_ARCHIVE_AFTER_DAYS = 30;
export const DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS = 30;

/** How long a session must sit idle before it settles, or null when it never does. */
export const autoSettleIdleWindowMs = (
	days: number | null | undefined,
): number | null =>
	days === null ? null : (days ?? DEFAULT_AUTO_SETTLE_AFTER_DAYS) * 86_400_000;

export const CURRENT_CONFIG_VERSION = 2;

const LegacyWorktreeCleanupSchema = Schema.Struct({
	onSettle: Schema.Literals(["off", "merged", "any"]).pipe(
		Schema.withDecodingDefaultType(Effect.sync(() => "merged" as const)),
	),
	onDelete: WorktreeCleanupSchema.fields.onDelete,
	afterInactiveDays: Schema.NullOr(
		Schema.Number.pipe(
			Schema.check(Schema.isInt()),
			Schema.check(Schema.isBetween({ minimum: 1, maximum: 3650 })),
		),
	).pipe(Schema.withDecodingDefaultType(Effect.sync(() => null))),
	whenMerged: Schema.Boolean.pipe(
		Schema.withDecodingDefaultType(Effect.sync(() => false)),
	),
	noCommitsBeyondDefault: Schema.Boolean.pipe(
		Schema.withDecodingDefaultType(Effect.sync(() => false)),
	),
	keepWhen: WorktreeCleanupSchema.fields.keepWhen,
});

const ProjectSchema = Schema.Struct({
	path: Schema.String,
	folders: Schema.NonEmptyArray(Schema.String),
	repositoryIdentities: Schema.optionalKey(
		Schema.Record(Schema.String, RepositoryIdentitySchema),
	),
	slug: Schema.String,
	title: Schema.optionalKey(Schema.String),
	addedAt: Schema.optionalKey(Schema.Number),
	lastUsed: Schema.optionalKey(Schema.Number),
	shellEnv: Schema.optionalKey(ProjectShellEnvConfigSchema),
	setupScript: Schema.optionalKey(Schema.String),
	sessionMode: Schema.optionalKey(SessionModeSchema),
	color: Schema.optionalKey(ProjectColorSchema),
	worktreeCleanup: Schema.optionalKey(ProjectWorktreeCleanupSchema),
});

/** A project as any daemon version wrote it; older ones have no `folders`, only `directory` or `path`. */
const PersistedProjectSchema = Schema.Struct({
	...ProjectSchema.fields,
	directory: Schema.optionalKey(Schema.String),
	folders: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
});
export type PersistedProject = Omit<
	DaemonConfig["projects"][number],
	"folders"
> & {
	directory?: string;
	folders?: readonly string[];
};

export const DaemonProjectSchema = PersistedProjectSchema.pipe(
	Schema.decodeTo(
		Schema.toType(ProjectSchema),
		SchemaTransformation.transform({
			decode: (project) => migrateProjectFolders(project),
			encode: (project) => project,
		}),
	),
);

/** Resolve a project's folders, reading a legacy `directory` or `path` when `folders` is absent. Drops `directory`. */
export const migrateProjectFolders = <
	T extends {
		readonly path: string;
		readonly directory?: string | undefined;
		readonly folders?: readonly string[] | undefined;
	},
>({
	directory: legacyDirectory,
	...project
}: T) => {
	const main = resolve(project.folders?.[0] ?? legacyDirectory ?? project.path);
	return {
		...project,
		path: main,
		folders: [
			main,
			...(project.folders?.slice(1) ?? []).map((folder) => resolve(folder)),
		] as const,
	};
};

const DaemonInstanceSchema = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	port: Schema.Number,
	managed: Schema.Boolean,
	pid: Schema.optionalKey(
		Schema.Number.pipe(
			Schema.check(Schema.isInt()),
			Schema.check(Schema.isGreaterThan(0)),
		),
	),
	version: Schema.optionalKey(Schema.String),
	processIdentity: Schema.optionalKey(ManagedOpenCodeProcessIdentitySchema),
	processStopped: Schema.optionalKey(Schema.Literal(true)),
	observedProcess: Schema.optionalKey(ObservedOpenCodeProcessSchema),
	env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	url: Schema.optionalKey(Schema.String),
	driver: Schema.optionalKey(KnownProviderDriverKindSchema),
	configDir: Schema.optionalKey(Schema.String),
	colorSlot: Schema.optionalKey(AccountColorSlotSchema),
}).mapFields(Struct.map(Schema.mutableKey));

const DaemonConfigFields = {
	// Missing versions are legacy; never decode a newer version and discard its fields.
	configVersion: Schema.optionalKey(
		Schema.Number.pipe(
			Schema.check(Schema.isInt()),
			Schema.check(
				Schema.isBetween({ minimum: 0, maximum: CURRENT_CONFIG_VERSION }),
			),
		),
	),
	port: Schema.Number,
	pinHash: Schema.NullOr(Schema.String),
	tls: Schema.Boolean,
	tailscaleServe: Schema.optionalKey(Schema.Boolean),
	tailscaleServeCleanupPending: Schema.optionalKey(Schema.Boolean),
	externalServe: Schema.optionalKey(ExternalServe),
	enrollFrom: Schema.optionalKey(EnrollFrom),
	debug: Schema.Boolean,
	keepAwake: Schema.Boolean,
	avatar: Schema.optionalKey(AvatarChoiceSchema),
	autoSettleAfterDays: Schema.optionalKey(
		Schema.NullOr(
			Schema.Number.pipe(
				Schema.check(Schema.isInt()),
				Schema.check(Schema.isBetween({ minimum: 1, maximum: 90 })),
			),
		),
	),
	autoArchiveAfterDays: Schema.optionalKey(
		Schema.NullOr(
			Schema.Number.pipe(
				Schema.check(Schema.isInt()),
				Schema.check(Schema.isBetween({ minimum: 1, maximum: 90 })),
			),
		),
	),
	autoDeleteArchivedAfterDays: Schema.optionalKey(
		Schema.NullOr(
			Schema.Number.pipe(
				Schema.check(Schema.isInt()),
				Schema.check(Schema.isBetween({ minimum: 1, maximum: 90 })),
			),
		),
	),
	worktreeCleanup: Schema.optionalKey(WorktreeCleanupSchema),
	usageLimits: Schema.optionalKey(UsageLimitsSettingSchema),
	snapshotBudget: Schema.optionalKey(SnapshotBudgetSchema),
	cursorUsageBinding: Schema.optionalKey(CursorUsageBindingSchema),
	keepAwakeCommand: Schema.optionalKey(Schema.String),
	keepAwakeArgs: Schema.optionalKey(
		Schema.mutable(Schema.Array(Schema.String)),
	),
	newSessionProject: Schema.optionalKey(Schema.String),
	// Page Browser executable that replaces the pinned chrome-headless-shell download.
	pageBrowserPath: Schema.optionalKey(Schema.String),
	// Page tools (html_preview, html_render): on unless this is false.
	pageTools: Schema.optionalKey(Schema.Boolean),
	// Browser Tools (browser_open, browser_snapshot, ...): on unless this is false.
	browserTools: Schema.optionalKey(Schema.Boolean),
	// Session tools (conduit_session_launch, ...): off unless this is true.
	sessionTools: Schema.optionalKey(Schema.Boolean),
	projectOrder: Schema.optionalKey(Schema.Array(Schema.String)),
	projects: Schema.mutable(Schema.Array(DaemonProjectSchema)),
	instances: Schema.optionalKey(
		Schema.mutable(Schema.Array(DaemonInstanceSchema)),
	),
	accountDefaults: Schema.optionalKey(
		Schema.Struct(
			Record.map(PROVIDER_DRIVERS, () => Schema.suspend(() => AccountIdSchema)),
		).mapFields(Struct.map(Schema.optional)),
	),
	deletedAccounts: Schema.optionalKey(
		Schema.mutable(
			Schema.Array(
				Schema.Struct({
					id: Schema.suspend(() => AccountIdSchema),
					driver: KnownProviderDriverKindSchema,
				}),
			),
		),
	),
};

export const DaemonConfigKeys = Struct.keys(DaemonConfigFields);

export const CurrentDaemonConfigSchema = Schema.Struct(DaemonConfigFields)
	.mapFields(Struct.map(Schema.mutableKey))
	.annotate({ identifier: "DaemonConfig" });

export type DaemonConfig = typeof CurrentDaemonConfigSchema.Type;

export const DaemonConfigSchema = Schema.Struct({
	...DaemonConfigFields,
	worktreeCleanup: Schema.optionalKey(Schema.Unknown),
	claudeConfigDir: Schema.optionalKey(Schema.String),
})
	.mapFields(Struct.map(Schema.mutableKey))
	.annotate({ identifier: "PersistedDaemonConfig" })
	.pipe(
		Schema.decodeTo(
			Schema.toType(CurrentDaemonConfigSchema),
			SchemaTransformation.transformEffect({
				decode: ({ claudeConfigDir, worktreeCleanup, ...config }) =>
					Effect.gen(function* () {
						const persistedCleanup = worktreeCleanup ?? {};
						const cleanup: WorktreeCleanup =
							config.configVersion === CURRENT_CONFIG_VERSION
								? yield* SchemaParser.decodeUnknownEffect(
										WorktreeCleanupSchema,
									)(persistedCleanup)
								: yield* SchemaParser.decodeUnknownEffect(
										LegacyWorktreeCleanupSchema,
									)(persistedCleanup).pipe(
										Effect.map((old) => ({
											onSettle:
												old.onSettle === "merged" ||
												old.onSettle === "any" ||
												old.whenMerged ||
												old.noCommitsBeyondDefault
													? ("nothing-missing" as const)
													: ("keep" as const),
											settledAfterDays:
												old.onSettle === "any" ? 0 : old.afterInactiveDays,
											onDelete: old.onDelete,
											keepWhen: old.keepWhen,
										})),
									);
						return normalizeDaemonConfig(
							migrateLegacyClaudeAccount(
								{ ...config, worktreeCleanup: cleanup },
								claudeConfigDir,
							),
						);
					}),
				encode: (config) => Effect.succeed(config),
			}),
		),
	)
	.annotate({ identifier: "DaemonConfig" });

const withoutDamagedObservation = (
	instance: Record<string, unknown>,
): Record<string, unknown> => {
	if (
		instance["observedProcess"] === undefined ||
		Schema.is(ObservedOpenCodeProcessSchema)(instance["observedProcess"])
	)
		return instance;
	const { observedProcess: _observed, ...settings } = instance;
	return settings;
};

// Process recovery is disposable. A damaged recovery field must not invalidate
// authentication, project registration, or any other daemon setting.
export const sanitizeRestartMetadata = (value: unknown): unknown => {
	if (!isRecord(value) || !Array.isArray(value["instances"])) return value;
	return {
		...value,
		instances: value["instances"].map((entry: unknown) => {
			if (!isRecord(entry)) return entry;
			const instance = withoutDamagedObservation(entry);
			const pid = instance["pid"];
			const version = instance["version"];
			const identity = instance["processIdentity"];
			const env = instance["env"];
			const driver = instance["driver"];
			const invalidAuth =
				instance["managed"] === true &&
				// Legacy sanitization includes missing and unrecognized driver values.
				(getProviderDriver(typeof driver === "string" ? driver : undefined)
					?.runsOpenCodeServer ??
					true) &&
				isRecord(env) &&
				["OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME"].some(
					(key) => Object.hasOwn(env, key) && typeof env[key] !== "string",
				);
			const validIdentity =
				identity === undefined ||
				Schema.is(ManagedOpenCodeProcessIdentitySchema)(identity);
			if (
				(pid === undefined ||
					(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0)) &&
				(version === undefined || typeof version === "string") &&
				(instance["processStopped"] === undefined ||
					instance["processStopped"] === true) &&
				validIdentity &&
				!invalidAuth
			)
				return instance;
			const {
				pid: _pid,
				version: _version,
				processIdentity: _identity,
				processStopped: _stopped,
				...settings
			} = instance;
			return {
				...settings,
				...(invalidAuth && isRecord(env)
					? {
							env: Object.fromEntries(
								Object.entries(env).filter(
									([key, entry]) =>
										(key !== "OPENCODE_SERVER_PASSWORD" &&
											key !== "OPENCODE_SERVER_USERNAME") ||
										typeof entry === "string",
								),
							),
						}
					: {}),
				...(validIdentity && identity !== undefined
					? { processIdentity: identity }
					: {}),
			};
		}),
	};
};

/**
 * Resolve the server base URL for a NAMED opencode-driver instance.
 * Returns undefined for the default "opencode" id (callers fall back to the
 * project-default client), for non-opencode drivers, and for unknown ids.
 * Managed instances are spawned locally by the daemon; unmanaged instances
 * point at a user-provided external URL.
 */
export function resolveOpenCodeInstanceUrl(
	config: DaemonConfig | null,
	instanceId: string,
): string | undefined {
	if (instanceId === MANAGED_OPENCODE_ACCOUNT_ID) {
		return undefined;
	}
	const configuredInstance = config
		? config.instances?.find(({ id }) => id === instanceId)
		: undefined;
	if (
		configuredInstance === undefined ||
		!getProviderDriver(configuredInstance.driver ?? "opencode")
			?.runsOpenCodeServer
	) {
		return undefined;
	}
	if (configuredInstance.managed === true) {
		return `http://localhost:${configuredInstance.port}`;
	}
	return configuredInstance.url;
}

/** Legacy runner/probe boundary; all account rules belong to the directory. */
export function resolveClaudeLaunchConfig(
	config: DaemonConfig | null,
	instanceId?: string,
	baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeLaunchConfig {
	return resolveClaudeLaunchConfigFromAccounts(
		accountsStateFromConfig(
			config ?? defaultDaemonConfig(),
			captureClaudeLaunchLogin(baseEnv),
		),
		instanceId,
	);
}

/** Without an account owner (tests), resolves the SDK default login. */
export function resolveClaudeLaunchConfigFromAccounts(
	accounts: AccountsState | undefined,
	instanceId?: string,
): ClaudeLaunchConfig {
	const account = resolveAccount(
		accounts ??
			accountsStateFromConfig(
				defaultDaemonConfig(),
				captureClaudeLaunchLogin(process.env),
			),
		instanceId === undefined
			? { _tag: "DriverDefault", driver: "claude" }
			: { _tag: "Id", id: instanceId },
		NO_OPENCODE_HEALTH,
	);
	if (Result.isFailure(account)) throw account.failure;
	if (account.success.driver === "claude")
		return {
			folderSource:
				account.success.configuredFolder === undefined
					? "implicitDefault"
					: "account",
			configDir: resolveClaudeAccountFolder(account.success.folder),
		};
	throw new AccountUnroutable({ ref: { _tag: "Id", id: account.success.id } });
}

/** Default config for first-startup when no daemon.json exists. */
export function defaultDaemonConfig(): DaemonConfig {
	return normalizeAccountConfig({
		configVersion: CURRENT_CONFIG_VERSION,
		port: 2633,
		pinHash: null,
		tls: false,
		debug: false,
		keepAwake: false,
		autoSettleAfterDays: DEFAULT_AUTO_SETTLE_AFTER_DAYS,
		autoArchiveAfterDays: DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
		autoDeleteArchivedAfterDays: DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS,
		worktreeCleanup: DEFAULT_WORKTREE_CLEANUP,
		projects: [],
		instances: [
			{
				id: "claude",
				name: "Claude",
				driver: "claude",
				port: 0,
				managed: false,
			},
		],
	});
}

function resolveDir(configDir?: string): string {
	return configDir ?? DEFAULT_CONFIG_DIR;
}

function ensureDir(dir: string): void {
	mkdirSync(dir, { recursive: true });
}

function safeUnlink(filePath: string): void {
	try {
		unlinkSync(filePath);
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			throw err;
		}
	}
}

/** Return the config dir (DEFAULT_CONFIG_DIR). */
export function getConfigDir(): string {
	return DEFAULT_CONFIG_DIR;
}

/**
 * Normalize the legacy default OpenCode instance id to the canonical one.
 *
 * Pre-driver-model installs stored the sole OpenCode server as instance id
 * `"default"`; the driver+instance model canonicalizes the default OpenCode
 * instance as `MANAGED_OPENCODE_ACCOUNT_ID === "opencode"`. A
 * lingering `"default"` id desyncs the config from
 * the composer rail, which keys OpenCode providers to `"opencode"` — leaving
 * the OpenCode harness unpickable and duplicated. Rewriting the id to the
 * canonical value on load makes the existing code correct end-to-end. URL
 * resolution is preserved: the canonical `"opencode"` instance falls back to
 * the project-default client (`config.opencodeUrl`, which defaults to probing
 * localhost:4096 — the same server the legacy `"default"` instance pointed at).
 *
 * Idempotent; a no-op when there is no legacy OpenCode `"default"` instance or
 * an `"opencode"` instance already exists (never creates a duplicate id).
 */
export function migrateLegacyInstanceIds(config: DaemonConfig): DaemonConfig {
	if (config.instances === undefined) return config;
	const migrated = migrateLegacyDefaultOpencodeInstanceId(config.instances);
	return migrated === null ? config : { ...config, instances: migrated };
}

export class DaemonConfigNotFound extends Data.TaggedError("NotFound")<{
	readonly path: string;
	readonly cause: unknown;
}> {
	override get message(): string {
		return `Daemon config not found at ${this.path}: ${formatErrorDetail(this.cause)}`;
	}
}

export class DaemonConfigUnreadable extends Data.TaggedError("Unreadable")<{
	readonly path: string;
	readonly cause: unknown;
}> {
	override get message(): string {
		return `Unreadable daemon config at ${this.path}: ${formatErrorDetail(this.cause)}`;
	}
}

export class DaemonConfigInvalid extends Data.TaggedError("Invalid")<{
	readonly path: string;
	readonly cause: unknown;
}> {
	override get message(): string {
		return `Invalid daemon config at ${this.path}: ${formatErrorDetail(this.cause)}`;
	}
}

export type DaemonConfigLoadError =
	| DaemonConfigNotFound
	| DaemonConfigUnreadable
	| DaemonConfigInvalid;

/** Capture the migration decision from the same read that seeds startup. */
function readDaemonConfigResult(
	configDir?: string,
): Result.Result<
	{ config: DaemonConfig; needsMigration: boolean },
	DaemonConfigLoadError
> {
	const path = join(resolveDir(configDir), "daemon.json");
	const data = Result.try({
		try: () => readFileSync(path, "utf-8"),
		catch: (cause) =>
			cause instanceof Error && "code" in cause && cause.code === "ENOENT"
				? new DaemonConfigNotFound({ path, cause })
				: new DaemonConfigUnreadable({ path, cause }),
	});
	if (Result.isFailure(data)) return Result.fail(data.failure);
	return Result.try({
		try: () => {
			const raw: unknown = sanitizeRestartMetadata(JSON.parse(data.success));
			const config = Schema.decodeUnknownSync(DaemonConfigSchema)(raw);
			return {
				config,
				needsMigration:
					isRecord(raw) &&
					(raw["configVersion"] !== CURRENT_CONFIG_VERSION ||
						raw["claudeConfigDir"] !== undefined ||
						raw["autoSettleAfterDays"] !== config.autoSettleAfterDays ||
						raw["autoArchiveAfterDays"] !== config.autoArchiveAfterDays ||
						raw["autoDeleteArchivedAfterDays"] !==
							config.autoDeleteArchivedAfterDays ||
						!isDeepStrictEqual(raw["instances"], config.instances) ||
						!isDeepStrictEqual(
							raw["accountDefaults"],
							config.accountDefaults,
						) ||
						!isDeepStrictEqual(
							raw["deletedAccounts"],
							config.deletedAccounts,
						) ||
						!isDeepStrictEqual(raw["projects"], config.projects)),
			};
		},
		catch: (cause) => new DaemonConfigInvalid({ path, cause }),
	});
}

function normalizeDaemonConfig(decoded: DaemonConfig): DaemonConfig {
	return {
		...normalizeAccountConfig(migrateLegacyInstanceIds(decoded)),
		configVersion: CURRENT_CONFIG_VERSION,
		worktreeCleanup: decoded.worktreeCleanup ?? DEFAULT_WORKTREE_CLEANUP,
		autoSettleAfterDays:
			decoded.autoSettleAfterDays === undefined
				? DEFAULT_AUTO_SETTLE_AFTER_DAYS
				: decoded.autoSettleAfterDays,
		autoArchiveAfterDays:
			decoded.autoArchiveAfterDays === undefined
				? DEFAULT_AUTO_ARCHIVE_AFTER_DAYS
				: decoded.autoArchiveAfterDays,
		autoDeleteArchivedAfterDays:
			decoded.autoDeleteArchivedAfterDays === undefined
				? DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS
				: decoded.autoDeleteArchivedAfterDays,
	};
}

/** Capture the migration decision from the same read that seeds startup. */
export function loadDaemonConfigStartupResult(configDir?: string) {
	return readDaemonConfigResult(configDir);
}

/** Distinguish first startup from a file that must be preserved. */
export function loadDaemonConfigResult(
	configDir?: string,
): Result.Result<DaemonConfig, DaemonConfigLoadError> {
	return Result.map(
		loadDaemonConfigStartupResult(configDir),
		({ config }) => config,
	);
}

/** Daemonless callers use this once; only absence permits install defaults. */
export function loadAccountsState(
	configDir: string,
	launchLogin: ClaudeConfigDir,
): Result.Result<AccountsState, DaemonConfigLoadError> {
	const loaded = loadDaemonConfigResult(configDir);
	if (Result.isFailure(loaded))
		return loaded.failure._tag === "NotFound"
			? Result.succeed(
					accountsStateFromConfig(defaultDaemonConfig(), launchLogin),
				)
			: Result.fail(loaded.failure);
	return Result.succeed(accountsStateFromConfig(loaded.success, launchLogin));
}

/** Flush the new contents, atomically replace daemon.json, then flush the rename. */
export async function saveDaemonConfig(
	config: DaemonConfig,
	configDir?: string,
): Promise<void> {
	const dir = resolveDir(configDir);
	ensureDir(dir);
	const tmpPath = join(dir, `.daemon.json.tmp.${process.pid}.${Date.now()}`);
	const finalPath = join(dir, "daemon.json");
	const normalized = normalizeAccountConfig(config);
	const persisted = {
		...normalized,
		configVersion: CURRENT_CONFIG_VERSION,
		projects: normalized.projects.map(migrateProjectFolders),
	};
	try {
		await writeFile(tmpPath, JSON.stringify(persisted, null, 2), {
			encoding: "utf-8",
			mode: 0o600,
			flush: true,
		});
		await chmod(tmpPath, 0o600);
		await rename(tmpPath, finalPath);
	} catch (cause) {
		await rm(tmpPath, { force: true });
		throw cause;
	}
	const directory = await open(dir, "r");
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}

/** Persist decode migrations once, using the same snapshot that seeds startup. */
export const migrateDaemonConfig = (
	config: DaemonConfig,
	configDir: string,
	needsMigration: boolean,
) =>
	Effect.gen(function* () {
		if (!needsMigration) return;
		yield* Effect.tryPromise(() => saveDaemonConfig(config, configDir));
		yield* Effect.logInfo("Migrated daemon config", {
			configVersion: CURRENT_CONFIG_VERSION,
		});
	});

/** Remove daemon.json and relay.sock. Ignores ENOENT. */
export function clearDaemonConfig(configDir?: string): void {
	const dir = resolveDir(configDir);
	safeUnlink(join(dir, "daemon.json"));
	safeUnlink(join(dir, "relay.sock"));
}

/**
 * Sync projects into recent.json by merging with existing entries.
 * - Updates existing entries (matched by directory/path) with new title
 * - Adds new entries
 * - Deduplicates by path
 * - Keeps max 20 entries sorted by lastUsed descending
 * - Integrates with the existing recent-projects module
 */
export function syncRecentProjects(
	projects: Array<{ path: string; slug: string; title?: string }>,
	configDir?: string,
): void {
	const dir = resolveDir(configDir);
	ensureDir(dir);

	// Merge new projects into existing list using the addRecent function
	let merged = loadRecentProjects(dir);
	const now = Date.now();
	for (const project of projects) {
		merged = addRecent(merged, project.path, project.slug, project.title, now);
	}

	// Write back
	writeFileSync(join(dir, "recent.json"), serializeRecent(merged), "utf-8");
}

/** Read recent.json; a missing or corrupt file is an empty list. */
export function loadRecentProjects(configDir?: string): RecentProject[] {
	try {
		return deserializeRecent(
			readFileSync(join(resolveDir(configDir), "recent.json"), "utf-8"),
		);
	} catch {
		return [];
	}
}
