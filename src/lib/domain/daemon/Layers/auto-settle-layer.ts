import { existsSync } from "node:fs";
import { type Cause, Clock, Effect, Layer, Option, Ref, Stream } from "effect";
import {
	autoSettleIdleWindowMs,
	DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
	DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS,
} from "../../../daemon/config-persistence.js";
import * as Failure from "../../../effect/failure-classification.js";
import { ENV } from "../../../env.js";
import type { StoredProject } from "../../../types.js";
import { PortWatcher } from "../../persistence/Services/port-watcher.js";
import {
	type SessionManagerService,
	SessionManagerServiceTag,
} from "../../project-services/Services/session-manager-service.js";
import {
	DaemonConfigRefTag,
	type DaemonRuntimeConfig,
} from "../Services/daemon-config-ref.js";
import {
	hasColdAutoArchiveCandidate,
	hasColdAutoDeleteCandidate,
	hasColdAutoSettleCandidate,
} from "../Services/daemon-session-reader.js";
import {
	allProjects,
	ProjectRegistryTag,
} from "../Services/project-registry-service.js";
import { ProjectServices } from "../Services/project-services.js";

/** Each sweep's window in ms, or null while that sweep is off. */
const sweepWindows = (config: DaemonRuntimeConfig) => ({
	idle: autoSettleIdleWindowMs(config.autoSettleAfterDays),
	archive:
		config.autoArchiveAfterDays === null
			? null
			: (config.autoArchiveAfterDays ?? DEFAULT_AUTO_ARCHIVE_AFTER_DAYS) *
				86_400_000,
	delete:
		config.autoDeleteArchivedAfterDays === null
			? null
			: (config.autoDeleteArchivedAfterDays ??
					DEFAULT_AUTO_DELETE_ARCHIVED_AFTER_DAYS) * 86_400_000,
});
type SweepWindows = ReturnType<typeof sweepWindows>;

const anySweepOn = (windows: SweepWindows) =>
	windows.idle !== null || windows.archive !== null || windows.delete !== null;

/** Logs a failure and carries on; an interruption still interrupts. */
const warnUnlessInterrupted =
	(warn: (cause: Cause.Cause<unknown>) => Effect.Effect<void>) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>) =>
		Effect.catchCause(effect, (cause) =>
			Failure.isInterruptedOnly(cause) ? Effect.failCause(cause) : warn(cause),
		);

/** Whether the project's main folder is gone; a gone project's start ends, logged once. */
const closeIfMissing = (
	project: StoredProject,
	missingDirectories: Set<string>,
) =>
	Effect.gen(function* () {
		const mainFolder = project.folders[0];
		if (existsSync(mainFolder)) {
			missingDirectories.delete(mainFolder);
			return false;
		}
		if (!missingDirectories.has(mainFolder)) {
			missingDirectories.add(mainFolder);
			yield* Effect.logDebug(
				"Skipping background work for missing project directory",
				{ projectSlug: project.slug, mainFolder },
			);
		}
		// End the project's start (its pollers), even when settlement is disabled.
		yield* (yield* ProjectServices).close(project.slug);
		return true;
	});

// An unopened project opens only when a persisted session is due.
const isDue = (project: StoredProject, now: number, windows: SweepWindows) =>
	Effect.gen(function* () {
		return (
			Option.isSome(yield* (yield* ProjectServices).opened(project.slug)) ||
			(windows.idle !== null &&
				(yield* hasColdAutoSettleCandidate(project, now, windows.idle))) ||
			(windows.archive !== null &&
				(yield* hasColdAutoArchiveCandidate(project, now, windows.archive))) ||
			(windows.delete !== null &&
				(yield* hasColdAutoDeleteCandidate(project, now, windows.delete)))
		);
	});

const runSweeps = (
	manager: SessionManagerService,
	windows: SweepWindows,
	now: number,
	serversKnown: boolean,
) =>
	Effect.gen(function* () {
		// 8.7: until the first scan and one hold have passed, servers are unknown and
		// auto-settle waits.
		if (windows.idle !== null && serversKnown)
			yield* manager.settleIdleSessions(windows.idle, now);
		if (windows.archive !== null)
			yield* manager.archiveIdleSessions(windows.archive, now);
		if (windows.delete !== null)
			yield* manager.deleteArchivedSessions(windows.delete, now);
	});

const sweepProject = (
	project: StoredProject,
	now: number,
	windows: SweepWindows,
	missingDirectories: Set<string>,
) =>
	Effect.gen(function* () {
		if (yield* closeIfMissing(project, missingDirectories)) return;
		if (!anySweepOn(windows) || !(yield* isDue(project, now, windows))) return;
		yield* (yield* ProjectServices).open(project.slug);
		yield* runSweeps(
			(yield* SessionManagerServiceTag).forProject(project.slug),
			windows,
			now,
			(yield* PortWatcher).known(),
		);
	}).pipe(
		warnUnlessInterrupted((cause) =>
			Effect.logWarning("automatic settlement failed for project", {
				projectSlug: project.slug,
				cause: Failure.renderCause(cause),
			}),
		),
	);

export const AutoSettleLive = () =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const configRef = yield* DaemonConfigRefTag;
			const registry = yield* ProjectRegistryTag;
			const context =
				yield* Effect.context<
					Effect.Services<ReturnType<typeof sweepProject>>
				>();
			const missingDirectories = new Set<string>();

			const sweep = Effect.gen(function* () {
				const windows = sweepWindows(yield* Ref.get(configRef));
				const now = yield* Clock.currentTimeMillis;
				const projects = yield* allProjects.pipe(
					Effect.provideService(ProjectRegistryTag, registry),
				);
				for (const project of projects)
					yield* sweepProject(project, now, windows, missingDirectories).pipe(
						Effect.provide(context),
					);
			}).pipe(
				warnUnlessInterrupted((cause) =>
					Effect.logWarning(
						"automatic settlement sweep failed",
						Failure.renderCause(cause),
					),
				),
			);

			yield* Stream.tick(ENV.autoSettleSweepIntervalMs).pipe(
				Stream.runForEach(() => sweep),
				Effect.forkScoped,
			);
		}),
	);
