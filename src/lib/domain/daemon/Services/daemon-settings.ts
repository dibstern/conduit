import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Context, Data, type Effect, Stream } from "effect";
import type { CursorUsageBinding } from "../../../contracts/account.js";
import type { ExternalServe } from "../../../contracts/environment.js";
import type { UsageLimitsSetting } from "../../../contracts/limit-recovery.js";
import { DEFAULT_USAGE_LIMITS } from "../../../contracts/limit-recovery.js";
import type { SnapshotBudget } from "../../../contracts/session-diff.js";
import type { AvatarChoice } from "../../../contracts/user-avatar.js";
import type { EnrollFrom } from "../../../contracts/worker-pool.js";
import type { WorktreeCleanup } from "../../../contracts/worktree.js";
import { DEFAULT_WORKTREE_CLEANUP } from "../../../contracts/worktree.js";
import type { PublicDaemonSettings } from "../../../contracts/ws-rpc.js";
import {
	DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
	DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS,
	DEFAULT_AUTO_SETTLE_AFTER_DAYS,
} from "../../../daemon/config-persistence.js";
import type { DaemonStatus } from "../../../daemon/daemon-types.js";
import { formatErrorDetail } from "../../../errors.js";
import type {
	ConfigWriteError,
	DaemonConfigSection,
} from "./daemon-config-file.js";

export interface DaemonSettings {
	readonly port: number;
	readonly host: string;
	readonly pinHash: string | null;
	readonly tlsEnabled: boolean;
	readonly debug: boolean;
	readonly tailscaleServeEnabled?: boolean;
	readonly tailscaleServeCleanupPending?: boolean;
	readonly tailscaleServe?: DaemonStatus["tailscaleServe"];
	/** Set only at startup. While set, Conduit never runs the Tailscale CLI. */
	readonly externalServe?: ExternalServe;
	/** Set only at startup. */
	readonly enrollFrom?: EnrollFrom;
	readonly keepAwake: boolean;
	readonly avatar?: AvatarChoice;
	readonly autoSettleAfterDays?: number | null;
	readonly autoArchiveAfterDays?: number | null;
	readonly autoDeleteArchivedAfterDays?: number | null;
	readonly worktreeCleanup?: WorktreeCleanup;
	readonly usageLimits?: UsageLimitsSetting;
	readonly snapshotBudget?: SnapshotBudget;
	readonly cursorUsageBinding?: CursorUsageBinding;
	readonly keepAwakeCommand: string | undefined;
	readonly keepAwakeArgs: string[] | undefined;
	readonly newSessionProject?: string;
	readonly pageBrowserPath?: string;
	/** Page tools are on unless this is false. */
	readonly pageTools?: boolean | undefined;
	/** Browser Tools are on unless this is false. */
	readonly browserTools?: boolean | undefined;
	/** Session tools are off unless this is true. */
	readonly sessionTools?: boolean | undefined;
	readonly shuttingDown: boolean;
	readonly startTime: number;
	readonly hostExplicit: boolean;
}

/** Build initial config from DaemonOptions + disk state. */
export const makeDaemonConfigFromOptions = (options: {
	port?: number;
	host?: string;
	hostExplicit?: boolean;
	pinHash?: string;
	tlsEnabled?: boolean;
	debug?: boolean;
	tailscaleServeEnabled?: boolean;
	tailscaleServeCleanupPending?: boolean;
	externalServe?: ExternalServe;
	enrollFrom?: EnrollFrom;
	keepAwake?: boolean;
	avatar?: AvatarChoice;
	autoSettleAfterDays?: number | null;
	autoArchiveAfterDays?: number | null;
	autoDeleteArchivedAfterDays?: number | null;
	worktreeCleanup?: WorktreeCleanup;
	usageLimits?: UsageLimitsSetting;
	snapshotBudget?: SnapshotBudget;
	cursorUsageBinding?: CursorUsageBinding;
	keepAwakeCommand?: string;
	keepAwakeArgs?: string[];
	newSessionProject?: string;
	pageBrowserPath?: string;
	pageTools?: boolean | undefined;
	browserTools?: boolean | undefined;
	sessionTools?: boolean | undefined;
	startTime?: number;
}): DaemonSettings => {
	// Omitted options take the defaults below; null is a real value (never).
	const given = Object.fromEntries(
		Object.entries(options).filter(([, value]) => value !== undefined),
	) as typeof options;
	return {
		port: 2633,
		host: "127.0.0.1",
		tailscaleServeEnabled: false,
		tailscaleServeCleanupPending: false,
		keepAwake: false,
		autoSettleAfterDays: DEFAULT_AUTO_SETTLE_AFTER_DAYS,
		autoArchiveAfterDays: DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
		autoDeleteArchivedAfterDays: DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS,
		worktreeCleanup: DEFAULT_WORKTREE_CLEANUP,
		keepAwakeCommand: undefined,
		keepAwakeArgs: undefined,
		pageTools: undefined,
		browserTools: undefined,
		sessionTools: undefined,
		startTime: Date.now(),
		hostExplicit: false,
		...given,
		pinHash: options.pinHash ?? null,
		...(options.externalServe && {
			tailscaleServeEnabled: false,
			tailscaleServeCleanupPending: false,
		}),
		tlsEnabled:
			!options.tailscaleServeEnabled &&
			!options.externalServe &&
			options.tlsEnabled === true,
		debug: options.debug === true,
		shuttingDown: false,
	};
};

export class SettingsRejected extends Data.TaggedError("SettingsRejected")<{
	fields: readonly (keyof DaemonSettings)[];
	message: string;
}> {}

export class SettingsAppliedNotSaved extends Data.TaggedError(
	"SettingsAppliedNotSaved",
)<{
	applied: string[];
	prepares: string[];
	cause: ConfigWriteError;
}> {
	override get message(): string {
		const { path, cause } = this.cause;
		return `${this.applied.join(". ")}, but conduit couldn't save the change to ${path}: ${formatErrorDetail(cause)}. Settings still shows the previous value, and conduit goes back to it when it restarts. Check that ${dirname(path)} is writable and that the file is valid daemon settings, then make the change again.`;
	}
}

export interface Prepare {
	readonly name: string;
	readonly fields: readonly (keyof DaemonSettings)[];
	/** Narrows `fields`: when this is false the prepare neither runs nor counts as applied. */
	readonly when?: (next: DaemonSettings, prev: DaemonSettings) => boolean;
	readonly run: (
		next: DaemonSettings,
		prev: DaemonSettings,
	) => Effect.Effect<DaemonSettings, SettingsRejected>;
	readonly applied: (next: DaemonSettings) => string;
}

/** Runs under the update lock once a change to `fields` is saved, so what follows settings acts in save order. */
export interface Follow {
	readonly fields: readonly (keyof DaemonSettings)[];
	readonly run: (
		next: DaemonSettings,
		prev: DaemonSettings,
	) => Effect.Effect<void>;
}

export interface DaemonSettingsShape {
	readonly get: Effect.Effect<DaemonSettings>;
	readonly changes: Stream.Stream<DaemonSettings>;
	readonly update: (
		f: (current: DaemonSettings) => DaemonSettings,
	) => Effect.Effect<
		DaemonSettings,
		SettingsRejected | ConfigWriteError | SettingsAppliedNotSaved
	>;
}

export const DaemonSettings = Context.Service<
	DaemonSettings,
	DaemonSettingsShape
>("DaemonSettings");

/** Explicit settings ownership; undefined removes an unset optional key. */
export const daemonSettingsSection = (settings: DaemonSettings) =>
	({
		port: settings.port,
		pinHash: settings.pinHash,
		tls: settings.tlsEnabled,
		debug: settings.debug,
		tailscaleServe: settings.tailscaleServeEnabled ?? false,
		tailscaleServeCleanupPending:
			settings.tailscaleServeCleanupPending || undefined,
		externalServe: settings.externalServe,
		enrollFrom: settings.enrollFrom,
		keepAwake: settings.keepAwake,
		avatar: settings.avatar,
		autoSettleAfterDays:
			settings.autoSettleAfterDays === undefined
				? DEFAULT_AUTO_SETTLE_AFTER_DAYS
				: settings.autoSettleAfterDays,
		autoArchiveAfterDays:
			settings.autoArchiveAfterDays === undefined
				? DEFAULT_AUTO_ARCHIVE_AFTER_DAYS
				: settings.autoArchiveAfterDays,
		autoDeleteArchivedAfterDays:
			settings.autoDeleteArchivedAfterDays === undefined
				? DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS
				: settings.autoDeleteArchivedAfterDays,
		worktreeCleanup: settings.worktreeCleanup ?? DEFAULT_WORKTREE_CLEANUP,
		usageLimits: settings.usageLimits,
		snapshotBudget: settings.snapshotBudget,
		cursorUsageBinding: settings.cursorUsageBinding,
		keepAwakeCommand: settings.keepAwakeCommand,
		keepAwakeArgs: settings.keepAwakeArgs,
		newSessionProject: settings.newSessionProject,
		pageBrowserPath: settings.pageBrowserPath,
		pageTools: settings.pageTools,
		browserTools: settings.browserTools,
		sessionTools: settings.sessionTools,
	}) satisfies DaemonConfigSection;

/** The browser feed: an allowlist, one frame per public change. */
export const publicDaemonSettingsChanges = (
	changes: Stream.Stream<DaemonSettings>,
): Stream.Stream<PublicDaemonSettings> =>
	changes.pipe(
		Stream.map(
			(settings): PublicDaemonSettings => ({
				pageTools: settings.pageTools !== false,
				browserTools: settings.browserTools !== false,
				sessionTools: settings.sessionTools === true,
				pageBrowserPath: settings.pageBrowserPath ?? null,
				pinEnabled: settings.pinHash !== null,
				avatar: settings.avatar ?? null,
				autoSettleAfterDays:
					settings.autoSettleAfterDays === undefined
						? DEFAULT_AUTO_SETTLE_AFTER_DAYS
						: settings.autoSettleAfterDays,
				autoArchiveAfterDays:
					settings.autoArchiveAfterDays === undefined
						? DEFAULT_AUTO_ARCHIVE_AFTER_DAYS
						: settings.autoArchiveAfterDays,
				autoDeleteArchivedAfterDays:
					settings.autoDeleteArchivedAfterDays === undefined
						? DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS
						: settings.autoDeleteArchivedAfterDays,
				worktreeCleanup: settings.worktreeCleanup ?? DEFAULT_WORKTREE_CLEANUP,
				usageLimits: settings.usageLimits ?? DEFAULT_USAGE_LIMITS,
			}),
		),
		Stream.changesWith((a, b) => isDeepStrictEqual(a, b)),
	);
