import { join } from "node:path";
import { Effect, Layer, Schema, Semaphore } from "effect";
import {
	CurrentDaemonConfigSchema,
	defaultDaemonConfig,
	loadDaemonConfigResult,
	saveDaemonConfig,
} from "../../../daemon/config-persistence.js";
import {
	ConfigWriteError,
	DaemonConfigFile,
	type DaemonConfigSection,
} from "../Services/daemon-config-file.js";

export const DaemonConfigFileLive = (configDir: string) =>
	Layer.effect(
		DaemonConfigFile,
		Effect.gen(function* () {
			const permits = yield* Semaphore.make(1);
			return {
				save: (section: DaemonConfigSection) =>
					permits
						.withPermit(
							Effect.tryPromise({
								try: async () => {
									const loaded = loadDaemonConfigResult(configDir);
									if (
										loaded._tag === "Failure" &&
										loaded.failure._tag !== "NotFound"
									) {
										throw loaded.failure;
									}
									const base =
										loaded._tag === "Success"
											? loaded.success
											: defaultDaemonConfig();
									const merged = Object.fromEntries(
										Object.entries({ ...base, ...section }).filter(
											([, value]) => value !== undefined,
										),
									);
									const config = Schema.encodeUnknownSync(
										// Keep the decoded representation consumed by saveDaemonConfig.
										Schema.toType(CurrentDaemonConfigSchema),
									)(merged);
									await saveDaemonConfig(config, configDir);
								},
								catch: (cause) =>
									new ConfigWriteError({
										path: join(configDir, "daemon.json"),
										fields: Object.keys(section),
										cause,
									}),
							}),
						)
						.pipe(Effect.uninterruptible),
			};
		}),
	);
