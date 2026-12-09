// Failure modes: setters bypass runtime state, acknowledge an unfinished or
// failed save, a later snapshot erases settings, or getters read stale disk.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Result as Either, Layer, Ref } from "effect";

import {
	defaultDaemonConfig,
	loadDaemonConfigResult,
	saveDaemonConfig,
} from "../../../src/lib/daemon/config-persistence.js";
import {
	ConfigPersistenceLive,
	ConfigSnapshotFromEffectStateLive,
} from "../../../src/lib/domain/daemon/Layers/config-persistence-layer.js";
import { DaemonConfigFileLive } from "../../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { ConfigPersistenceTag } from "../../../src/lib/domain/daemon/Services/config-persistence-service.js";
import {
	DaemonConfigFile,
	type DaemonConfigSection,
} from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import {
	DaemonConfigRefTag,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { makeInstanceManagerStateLive } from "../../../src/lib/domain/daemon/Services/instance-manager-service.js";
import { makeProjectRegistryLive } from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import { ConfigTag } from "../../../src/lib/domain/project-services/Services/services.js";
import { sdkDefaultClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import {
	daemonSettingsSetters,
	settingsHandlers,
} from "../../../src/lib/server/ws-rpc/settings.js";

describe("settings RPC config persistence", () => {
	it.effect("updates memory and flushes settings before returning", () =>
		Effect.gen(function* () {
			const configDir = yield* Effect.acquireRelease(
				Effect.sync(() => mkdtempSync("/tmp/rpc-settings-")),
				(directory) =>
					Effect.sync(() =>
						rmSync(directory, { recursive: true, force: true }),
					),
			);
			const writes: DaemonConfigSection[] = [];
			const writerLayer = Layer.effect(
				DaemonConfigFile,
				Effect.gen(function* () {
					const file = yield* DaemonConfigFile;
					return {
						save: (section: DaemonConfigSection) =>
							file
								.save(section)
								.pipe(
									Effect.tap(() => Effect.sync(() => writes.push(section))),
								),
					};
				}),
			).pipe(Layer.provide(DaemonConfigFileLive(configDir)));
			const state = Layer.mergeAll(
				DaemonSettingsLive(makeDaemonConfigFromOptions({})).pipe(
					Layer.provideMerge(writerLayer),
				),
				makeProjectRegistryLive(),
				makeInstanceManagerStateLive(undefined, [], {
					launchLogin: sdkDefaultClaudeConfigDir("/isolated-test-home/.claude"),
				}),
				Layer.succeed(ConfigTag)({
					projectDir: configDir,
					slug: "settings",
					configDir,
					persistenceDbPath: join(configDir, "events.db"),
					publishGlobalSetting: () => Effect.void,
				}),
			);
			const context = yield* Layer.build(
				ConfigPersistenceLive.pipe(
					Layer.provideMerge(
						ConfigSnapshotFromEffectStateLive.pipe(Layer.provideMerge(state)),
					),
				),
			);
			const configRef = Context.get(context, DaemonConfigRefTag);
			const usageLimits = {
				autoResume: true,
				autoSwitch: true,
				warnAt: 90 as const,
				order: ["second", "first"],
			};
			yield* daemonSettingsSetters
				.SetUsageLimitsSetting({ _tag: "SetUsageLimitsSetting", usageLimits })
				.pipe(Effect.provide(context));
			expect((yield* Ref.get(configRef)).usageLimits).toEqual(usageLimits);
			expect(writes).toHaveLength(1);
			expect(
				Either.getOrThrowWith(
					loadDaemonConfigResult(configDir),
					(error) => error,
				)?.usageLimits,
			).toEqual(usageLimits);
			yield* daemonSettingsSetters
				.SetAutoSettleSetting({
					_tag: "SetAutoSettleSetting",
					autoSettleAfterDays: null,
				})
				.pipe(Effect.provide(context));
			expect((yield* Ref.get(configRef)).autoSettleAfterDays).toBeNull();
			expect(writes).toHaveLength(2);
			expect(
				Either.getOrThrowWith(
					loadDaemonConfigResult(configDir),
					(error) => error,
				)?.autoSettleAfterDays,
			).toBeNull();

			expect(
				yield* settingsHandlers
					.GetAutoDeleteArchivedSetting({
						_tag: "GetAutoDeleteArchivedSetting",
					})
					.pipe(Effect.provide(context)),
			).toEqual({ autoDeleteArchivedAfterDays: 30 });
			for (const days of [7, null]) {
				expect(
					yield* daemonSettingsSetters
						.SetAutoDeleteArchivedSetting({
							_tag: "SetAutoDeleteArchivedSetting",
							autoDeleteArchivedAfterDays: days,
						})
						.pipe(Effect.provide(context)),
				).toEqual({ autoDeleteArchivedAfterDays: days });
				expect((yield* Ref.get(configRef)).autoDeleteArchivedAfterDays).toBe(
					days,
				);
				expect(
					Either.getOrThrowWith(
						loadDaemonConfigResult(configDir),
						(error) => error,
					).autoDeleteArchivedAfterDays,
				).toBe(days);
			}
			for (const days of [0, 1.5, 91]) {
				const result = yield* Effect.result(
					daemonSettingsSetters
						.SetAutoDeleteArchivedSetting({
							_tag: "SetAutoDeleteArchivedSetting",
							autoDeleteArchivedAfterDays: days,
						})
						.pipe(Effect.provide(context)),
				);
				expect(result._tag).toBe("Failure");
			}
			const persistence = Context.get(context, ConfigPersistenceTag);
			yield* persistence.requestSave;
			yield* persistence.flush;
			expect(
				Either.getOrThrowWith(
					loadDaemonConfigResult(configDir),
					(error) => error,
				),
			).toMatchObject({
				usageLimits,
				autoSettleAfterDays: null,
				autoDeleteArchivedAfterDays: null,
			});
			// A stale disk value must not change what runtime readers observe.
			yield* Effect.tryPromise(() =>
				saveDaemonConfig(defaultDaemonConfig(), configDir),
			);
			expect(
				yield* settingsHandlers
					.GetUsageLimitsSetting({ _tag: "GetUsageLimitsSetting" })
					.pipe(Effect.provide(context)),
			).toEqual({ usageLimits });
			expect(
				yield* settingsHandlers
					.GetAutoSettleSetting({ _tag: "GetAutoSettleSetting" })
					.pipe(Effect.provide(context)),
			).toEqual({ autoSettleAfterDays: null });
			expect(
				yield* settingsHandlers
					.GetAutoDeleteArchivedSetting({
						_tag: "GetAutoDeleteArchivedSetting",
					})
					.pipe(Effect.provide(context)),
			).toEqual({ autoDeleteArchivedAfterDays: null });
		}),
	);
});
