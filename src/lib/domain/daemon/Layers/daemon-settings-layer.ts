import { Context, Effect, Layer, Semaphore, SubscriptionRef } from "effect";
import { formatErrorDetail } from "../../../errors.js";
import {
	type ConfigWriteError,
	DaemonConfigFile,
} from "../Services/daemon-config-file.js";
import {
	DaemonSettings,
	daemonSettingsSection,
	type Follow,
	type Prepare,
	SettingsAppliedNotSaved,
	type SettingsRejected,
} from "../Services/daemon-settings.js";

/** Log annotations for a failed update; the write error names the file. */
const failureLog = (
	error: SettingsRejected | ConfigWriteError | SettingsAppliedNotSaved,
) => {
	if (error._tag === "SettingsRejected") return { cause: error.message };
	const write = error._tag === "SettingsAppliedNotSaved" ? error.cause : error;
	return {
		path: write.path,
		cause: formatErrorDetail(write.cause),
		...(error._tag === "SettingsAppliedNotSaved" && {
			prepares: error.prepares,
		}),
	};
};

export const DaemonSettingsLive = (
	initial: DaemonSettings,
	prepares: readonly Prepare[] = [],
	follows: readonly Follow[] = [],
) =>
	Layer.effectContext(
		Effect.gen(function* () {
			const file = yield* DaemonConfigFile;
			const storage = yield* SubscriptionRef.make(initial);
			const lock = yield* Semaphore.make(1);
			// Runtime facts (shutting down, start time) change no saved field, so
			// they must not write the file or fail on a broken one. Guarded by lock.
			let saved: string | undefined;
			const settings = DaemonSettings.of({
				get: SubscriptionRef.get(storage),
				changes: SubscriptionRef.changes(storage),
				update: (f) =>
					lock
						.withPermit(
							Effect.gen(function* () {
								const prev = yield* SubscriptionRef.get(storage);
								let next = f(prev);
								const fields = (
									Object.keys({
										...prev,
										...next,
									}) as (keyof DaemonSettings)[]
								).filter((field) => prev[field] !== next[field]);
								const applied: string[] = [];
								const ran: string[] = [];
								return yield* Effect.gen(function* () {
									for (const prepare of prepares) {
										if (
											!prepare.fields.some(
												(field) => prev[field] !== next[field],
											) ||
											prepare.when?.(next, prev) === false
										)
											continue;
										next = yield* prepare.run(next, prev);
										applied.push(prepare.applied(next));
										ran.push(prepare.name);
									}
									const section = daemonSettingsSection(next);
									const serialized = JSON.stringify(section);
									if (serialized !== saved) {
										yield* file.save(section).pipe(
											Effect.mapError((cause) =>
												applied.length > 0
													? new SettingsAppliedNotSaved({
															applied,
															prepares: ran,
															cause,
														})
													: cause,
											),
										);
										saved = serialized;
									}
									yield* SubscriptionRef.set(storage, next);
									for (const follow of follows)
										if (
											follow.fields.some((field) => prev[field] !== next[field])
										)
											yield* follow.run(next, prev);
									return next;
								}).pipe(
									Effect.tapError((error) =>
										(error._tag === "SettingsRejected"
											? Effect.logWarning(error.message)
											: Effect.logError(error.message)
										).pipe(
											Effect.annotateLogs({ fields, ...failureLog(error) }),
										),
									),
								);
							}),
						)
						.pipe(Effect.uninterruptible),
			});
			return Context.make(DaemonSettings, settings);
		}),
	);
