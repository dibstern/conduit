import {
	Context,
	Effect,
	Layer,
	PubSub,
	Ref,
	Semaphore,
	SubscriptionRef,
} from "effect";
import { DaemonConfigFile } from "../Services/daemon-config-file.js";
import {
	DaemonConfigRefTag,
	type DaemonRuntimeConfig,
} from "../Services/daemon-config-ref.js";
import {
	DaemonSettings,
	daemonSettingsSection,
	type Prepare,
	SettingsAppliedNotSaved,
} from "../Services/daemon-settings.js";

export const DaemonSettingsLive = (
	initial: DaemonRuntimeConfig,
	prepares: readonly Prepare[] = [],
) =>
	Layer.effectContext(
		Effect.gen(function* () {
			const file = yield* DaemonConfigFile;
			const storage = yield* SubscriptionRef.make(initial);
			const lock = yield* Semaphore.make(1);
			// Runtime facts (shutting down, start time) change no saved field, so
			// they must not write the file or fail on a broken one. Guarded by lock.
			let saved: string | undefined;
			const legacy = Ref.makeUnsafe(initial);
			// Migration bridge, removed by huf4.2.6/.7. Effect 4 Ref operations all
			// access ref.current; SubscriptionRef sets value then publishes it.
			Object.defineProperty(legacy.ref, "current", {
				get: () => storage.value,
				set: (value: DaemonRuntimeConfig) => {
					storage.value = value;
					PubSub.publishUnsafe(storage.pubsub, value);
				},
			});
			const settings = DaemonSettings.of({
				get: SubscriptionRef.get(storage),
				changes: SubscriptionRef.changes(storage),
				update: (f) =>
					lock
						.withPermit(
							Effect.gen(function* () {
								const prev = yield* SubscriptionRef.get(storage);
								let next = f(prev);
								const applied: string[] = [];
								for (const prepare of prepares) {
									if (
										!prepare.fields.some((field) => prev[field] !== next[field])
									)
										continue;
									next = yield* prepare.run(next, prev);
									applied.push(prepare.applied(next));
								}
								const section = daemonSettingsSection(next);
								const serialized = JSON.stringify(section);
								if (serialized !== saved) {
									yield* file
										.save(section)
										.pipe(
											Effect.mapError((cause) =>
												applied.length > 0
													? new SettingsAppliedNotSaved({ applied, cause })
													: cause,
											),
										);
									saved = serialized;
								}
								yield* SubscriptionRef.set(storage, next);
								return next;
							}),
						)
						.pipe(Effect.uninterruptible),
			});
			return Context.make(DaemonSettings, settings).pipe(
				Context.add(DaemonConfigRefTag, legacy),
			);
		}),
	);
