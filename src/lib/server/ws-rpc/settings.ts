import { Effect, Option, Ref } from "effect";
import {
	ClaudeSettingsResolveError,
	ClaudeSettingsTrustBoundaryError,
} from "../../contracts/claude-settings.js";
import {
	AccountUnroutable,
	DEFAULT_USAGE_LIMITS,
} from "../../contracts/limit-recovery.js";
import { DEFAULT_SNAPSHOT_BUDGET } from "../../contracts/session-diff.js";
import { DEFAULT_WORKTREE_CLEANUP } from "../../contracts/worktree.js";
import { WsRpcError } from "../../contracts/ws-rpc.js";
import {
	DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
	DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS,
	DEFAULT_AUTO_SETTLE_AFTER_DAYS,
} from "../../daemon/config-persistence.js";
import { saveGlobalSettings } from "../../daemon/global-settings.js";
import { AccountDirectory } from "../../domain/daemon/Services/account-directory.js";
import { DaemonConfigRefTag } from "../../domain/daemon/Services/daemon-config-ref.js";
import {
	DaemonEventBusTag,
	publishInstanceStatusChanged,
} from "../../domain/daemon/Services/daemon-pubsub.js";
import { DaemonSettings } from "../../domain/daemon/Services/daemon-settings.js";
import { FolderTimelineEviction } from "../../domain/daemon/Services/folder-timeline.js";
import {
	getProject,
	ProjectRegistryTag,
	updateProject,
} from "../../domain/daemon/Services/project-registry-service.js";
import { Usage } from "../../domain/daemon/Services/usage.js";
import { UserAvatar } from "../../domain/daemon/Services/user-avatar.js";
import {
	cleanUpWorktreesNow,
	requestWorktreeCleanup,
} from "../../domain/daemon/Services/worktree-cleanup-service.js";
import { publishGlobalProjectSetting } from "../../domain/project-services/Services/project-settings.js";
import { ConfigTag } from "../../domain/project-services/Services/services.js";
import * as Failure from "../../effect/failure-classification.js";
import {
	getClaudeSettingsOverrides,
	resolveClaudeSettingsForInstance,
	setClaudeSettingsGlobally,
} from "../../handlers/claude-settings.js";
import { setDefaultPermissionModeGlobally } from "../../handlers/permissions.js";
import { setHiddenEntriesGlobally } from "../../handlers/visibility.js";
import { setLogLevel } from "../../logger.js";
import { mapRpcFailure, type WsRpcHandlerMap } from "./shared.js";

/** The module saves and publishes, so a setter never does. */
const updateSettings = (f: (current: DaemonSettings) => DaemonSettings) =>
	Effect.flatMap(DaemonSettings, (settings) => settings.update(f)).pipe(
		Effect.mapError((error) => new WsRpcError({ message: error.message })),
	);

export const settingsHandlers = {
	GetAvatar: (_request) => Effect.flatMap(UserAvatar, (avatar) => avatar.get),
	SetAvatar: ({ choice }) =>
		Effect.flatMap(UserAvatar, (avatar) => avatar.set(choice)).pipe(
			Effect.catch(mapRpcFailure("SetAvatar")),
		),
	GetWorktreeCleanupSetting: ({ projectSlug }) =>
		Effect.gen(function* () {
			const config = yield* Ref.get(yield* DaemonConfigRefTag);
			if (projectSlug === undefined)
				return { global: config.worktreeCleanup ?? DEFAULT_WORKTREE_CLEANUP };
			const registry = yield* Effect.serviceOption(ProjectRegistryTag);
			if (Option.isNone(registry))
				return yield* new WsRpcError({
					message: "Project worktree cleanup settings require the daemon",
				});
			const project = yield* getProject(projectSlug).pipe(
				Effect.provideService(ProjectRegistryTag, registry.value),
			);
			return {
				global: config.worktreeCleanup ?? DEFAULT_WORKTREE_CLEANUP,
				project: project.worktreeCleanup ?? null,
			};
		}).pipe(Effect.catch(mapRpcFailure("GetWorktreeCleanupSetting"))),
	CleanUpWorktreesNow: ({ projectSlug }) => cleanUpWorktreesNow(projectSlug),
	GetAutoSettleSetting: (_request) =>
		Effect.gen(function* () {
			const config = yield* Ref.get(yield* DaemonConfigRefTag);
			return {
				autoSettleAfterDays:
					config.autoSettleAfterDays === undefined
						? DEFAULT_AUTO_SETTLE_AFTER_DAYS
						: config.autoSettleAfterDays,
			};
		}),
	GetAutoArchiveSetting: (_request) =>
		Effect.gen(function* () {
			const config = yield* Ref.get(yield* DaemonConfigRefTag);
			return {
				autoArchiveAfterDays:
					config.autoArchiveAfterDays === undefined
						? DEFAULT_AUTO_ARCHIVE_AFTER_DAYS
						: config.autoArchiveAfterDays,
			};
		}),
	GetAutoDeleteArchivedSetting: (_request) =>
		Effect.gen(function* () {
			const config = yield* Ref.get(yield* DaemonConfigRefTag);
			return {
				autoDeleteArchivedAfterDays:
					config.autoDeleteArchivedAfterDays === undefined
						? DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS
						: config.autoDeleteArchivedAfterDays,
			};
		}),
	GetUsageLimitsSetting: (_request) =>
		Effect.gen(function* () {
			const config = yield* Ref.get(yield* DaemonConfigRefTag);
			return {
				usageLimits: config.usageLimits ?? DEFAULT_USAGE_LIMITS,
			};
		}),
	GetSnapshotBudgetSetting: (_request) =>
		Effect.gen(function* () {
			const config = yield* Ref.get(yield* DaemonConfigRefTag);
			return config.snapshotBudget ?? DEFAULT_SNAPSHOT_BUDGET;
		}),
	SetCursorUsageKeychain: ({ accountId, enabled }) =>
		Effect.gen(function* () {
			const accounts = yield* (yield* AccountDirectory).list;
			const account = accounts.find((account) => account.id === accountId);
			if (account?.driver === "cursor") {
				const usage = yield* Usage;
				if (!usage.setCursorKeychain)
					return {
						enabled: false,
						reason: "Cursor usage settings are unavailable",
					};
				const result = yield* usage.setCursorKeychain(accountId, enabled);
				yield* publishInstanceStatusChanged(accountId);
				return result;
			}
			return { enabled: false, reason: "Cursor account is not configured" };
		}),
	SetDefaultPermissionMode: (request) =>
		setDefaultPermissionModeGlobally({
			clientId: request.originId ?? "rpc",
			mode: request.mode,
		}).pipe(
			Effect.map((mode) => ({
				projectSlug: request.projectSlug,
				mode,
			})),
			Effect.catch((error) =>
				Effect.fail(
					new WsRpcError({
						message: `SetDefaultPermissionMode failed: ${String(error)}`,
					}),
				),
			),
		),
	SetDefaultSessionMode: ({ mode }) =>
		Effect.gen(function* () {
			const config = yield* ConfigTag;
			yield* Effect.try({
				try: () =>
					saveGlobalSettings({ defaultSessionMode: mode }, config.configDir),
				catch: (cause) =>
					new WsRpcError({
						message: `SetDefaultSessionMode failed: ${String(cause)}`,
					}),
			});
			yield* publishGlobalProjectSetting("defaultSessionMode");
			return { mode };
		}),
	SetHiddenEntries: (request) =>
		setHiddenEntriesGlobally({
			clientId: request.originId ?? "rpc",
			hiddenModels: request.hiddenModels,
			hiddenAgents: request.hiddenAgents,
		}).pipe(
			Effect.map((entries) => ({
				projectSlug: request.projectSlug,
				hiddenModels: entries.hiddenModels,
				hiddenAgents: entries.hiddenAgents,
			})),
			Effect.catch((error) =>
				Effect.fail(
					new WsRpcError({
						message: `SetHiddenEntries failed: ${String(error)}`,
					}),
				),
			),
		),
	GetClaudeSettings: (request) =>
		Effect.gen(function* () {
			const config = yield* ConfigTag;
			return {
				projectSlug: request.projectSlug,
				overrides: getClaudeSettingsOverrides(config.configDir),
			};
		}),
	SetClaudeSettings: (request) =>
		setClaudeSettingsGlobally({
			clientId: request.originId ?? "rpc",
			overrides: request.overrides,
		}).pipe(
			Effect.map((overrides) => ({
				projectSlug: request.projectSlug,
				overrides,
			})),
			Failure.mapEffectFailures((error) =>
				error instanceof ClaudeSettingsTrustBoundaryError
					? error
					: new WsRpcError({
							message: `SetClaudeSettings failed: ${String(error)}`,
						}),
			),
		),
	ResolveClaudeSettings: (request) =>
		Effect.flatMap(ConfigTag, (config) =>
			resolveClaudeSettingsForInstance(request).pipe(
				Effect.map((resolved) => ({
					projectSlug: config.slug,
					instanceId: request.instanceId,
					resolved,
				})),
				Failure.mapEffectFailures((error) =>
					error instanceof ClaudeSettingsResolveError ||
					error instanceof AccountUnroutable
						? error
						: new WsRpcError({
								message: `ResolveClaudeSettings failed: ${String(error)}`,
							}),
				),
			),
		),
	SetLogLevel: (request) =>
		Effect.sync(() => {
			setLogLevel(request.level);
			return { ok: true as const };
		}),
} satisfies Pick<
	WsRpcHandlerMap,
	| "GetAvatar"
	| "SetAvatar"
	| "GetAutoSettleSetting"
	| "GetAutoArchiveSetting"
	| "GetAutoDeleteArchivedSetting"
	| "GetWorktreeCleanupSetting"
	| "CleanUpWorktreesNow"
	| "GetUsageLimitsSetting"
	| "GetSnapshotBudgetSetting"
	| "SetCursorUsageKeychain"
	| "SetDefaultPermissionMode"
	| "SetDefaultSessionMode"
	| "SetHiddenEntries"
	| "GetClaudeSettings"
	| "SetClaudeSettings"
	| "ResolveClaudeSettings"
	| "SetLogLevel"
>;

/** Daemon settings writes: each one is a shape check plus one module update. */
export const daemonSettingsSetters = {
	SetWorktreeCleanupSetting: (request) =>
		Effect.gen(function* () {
			if (request.scope === "global") {
				yield* updateSettings((config) => ({
					...config,
					worktreeCleanup: request.rules,
				}));
			} else {
				const registry = yield* Effect.serviceOption(ProjectRegistryTag);
				const bus = yield* Effect.serviceOption(DaemonEventBusTag);
				if (Option.isNone(registry) || Option.isNone(bus))
					return yield* new WsRpcError({
						message: "Project worktree cleanup settings require the daemon",
					});
				yield* updateProject(request.projectSlug, {
					worktreeCleanup: request.override ?? undefined,
				}).pipe(
					Effect.provideService(ProjectRegistryTag, registry.value),
					Effect.provideService(DaemonEventBusTag, bus.value),
				);
			}
			yield* requestWorktreeCleanup(
				request.scope === "project" ? request.projectSlug : undefined,
			);
			const config = yield* Ref.get(yield* DaemonConfigRefTag);
			return {
				global: config.worktreeCleanup ?? DEFAULT_WORKTREE_CLEANUP,
				...(request.scope === "project" ? { project: request.override } : {}),
			};
		}).pipe(Effect.catch(mapRpcFailure("SetWorktreeCleanupSetting"))),
	SetAutoArchiveSetting: ({ autoArchiveAfterDays: days }) =>
		Effect.gen(function* () {
			if (days !== null && (!Number.isInteger(days) || days < 1 || days > 90))
				return yield* new WsRpcError({
					message:
						"Auto-archive days must be an integer from 1 to 90, or Never",
				});
			yield* updateSettings((config) => ({
				...config,
				autoArchiveAfterDays: days,
			}));
			return { autoArchiveAfterDays: days };
		}).pipe(Effect.catch(mapRpcFailure("SetAutoArchiveSetting"))),
	SetAutoDeleteArchivedSetting: ({ autoDeleteArchivedAfterDays: days }) =>
		Effect.gen(function* () {
			if (days !== null && (!Number.isInteger(days) || days < 1 || days > 90))
				return yield* new WsRpcError({
					message:
						"Archived retention days must be an integer from 1 to 90, or Never",
				});
			yield* updateSettings((config) => ({
				...config,
				autoDeleteArchivedAfterDays: days,
			}));
			return { autoDeleteArchivedAfterDays: days };
		}).pipe(Effect.catch(mapRpcFailure("SetAutoDeleteArchivedSetting"))),
	SetAutoSettleSetting: (request) =>
		Effect.gen(function* () {
			const days = request.autoSettleAfterDays;
			if (days !== null && (!Number.isInteger(days) || days < 1 || days > 90)) {
				return yield* new WsRpcError({
					message: "Auto-settle days must be an integer from 1 to 90, or Never",
				});
			}
			yield* updateSettings((config) => ({
				...config,
				autoSettleAfterDays: days,
			}));
			return { autoSettleAfterDays: days };
		}).pipe(Effect.catch(mapRpcFailure("SetAutoSettleSetting"))),
	SetUsageLimitsSetting: ({ usageLimits }) =>
		Effect.gen(function* () {
			yield* updateSettings((config) => ({
				...config,
				usageLimits,
			}));
			return { usageLimits };
		}).pipe(Effect.catch(mapRpcFailure("SetUsageLimitsSetting"))),
	SetSnapshotBudgetSetting: ({ budgetBytes, alertBytes }) =>
		Effect.gen(function* () {
			const snapshotBudget = { budgetBytes, alertBytes };
			yield* updateSettings((config) => ({
				...config,
				snapshotBudget,
			}));
			const eviction = yield* Effect.serviceOption(FolderTimelineEviction);
			// The reply follows the pass, so a lowered budget has taken effect.
			if (Option.isSome(eviction)) yield* eviction.value.pass;
			return snapshotBudget;
		}).pipe(Effect.catch(mapRpcFailure("SetSnapshotBudgetSetting"))),
} satisfies Pick<
	WsRpcHandlerMap,
	| "SetWorktreeCleanupSetting"
	| "SetAutoArchiveSetting"
	| "SetAutoDeleteArchivedSetting"
	| "SetAutoSettleSetting"
	| "SetUsageLimitsSetting"
	| "SetSnapshotBudgetSetting"
>;
