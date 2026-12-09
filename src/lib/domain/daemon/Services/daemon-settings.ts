import { Context, Data, type Effect, Stream } from "effect";
import { DEFAULT_WORKTREE_CLEANUP } from "../../../contracts/worktree.js";
import type { PublicDaemonSettings } from "../../../contracts/ws-rpc.js";
import {
	DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
	DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS,
	DEFAULT_AUTO_SETTLE_AFTER_DAYS,
} from "../../../daemon/config-persistence.js";
import type {
	ConfigWriteError,
	DaemonConfigSection,
} from "./daemon-config-file.js";
import type { DaemonRuntimeConfig } from "./daemon-config-ref.js";

export type DaemonSettings = DaemonRuntimeConfig;

export class SettingsRejected extends Data.TaggedError("SettingsRejected")<{
	fields: readonly (keyof DaemonSettings)[];
	message: string;
}> {}

export class SettingsAppliedNotSaved extends Data.TaggedError(
	"SettingsAppliedNotSaved",
)<{
	applied: string[];
	cause: ConfigWriteError;
}> {
	override get message(): string {
		return `${this.applied.join("; ")}. ${this.cause.message}`;
	}
}

export interface Prepare {
	readonly fields: readonly (keyof DaemonSettings)[];
	readonly run: (
		next: DaemonSettings,
		prev: DaemonSettings,
	) => Effect.Effect<DaemonSettings, SettingsRejected>;
	readonly applied: (next: DaemonSettings) => string;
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
	}) satisfies DaemonConfigSection;

/** The browser feed: an allowlist, one frame per public change. */
export const publicDaemonSettingsChanges = (
	changes: Stream.Stream<DaemonSettings>,
): Stream.Stream<PublicDaemonSettings> =>
	changes.pipe(
		Stream.map(
			(settings): PublicDaemonSettings => ({
				pageTools: settings.pageTools !== false,
				pageBrowserPath: settings.pageBrowserPath ?? null,
			}),
		),
		Stream.changesWith(
			(a, b) =>
				a.pageTools === b.pageTools && a.pageBrowserPath === b.pageBrowserPath,
		),
	);
