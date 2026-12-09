import { Clock, Context, Effect, Layer, Stream, SubscriptionRef } from "effect";
import {
	LAUNCH_STEP_DETAIL_MAX_LENGTH,
	LAUNCH_STEP_IDS,
	type LaunchProgress,
	type LaunchStep,
	type LaunchStepId,
} from "../../../contracts/launch-progress.js";
import type { LaunchStepUpdate } from "./worktree-service.js";

/** How long a finished launch stays readable, so a late subscriber still sees the outcome. */
const RETENTION_MS = 30_000;

type Launch = {
	readonly progress: LaunchProgress;
	readonly finishedAt?: number;
};
type Launches = {
	readonly sequence: number;
	readonly byLaunch: ReadonlyMap<string, Launch>;
};

export interface LaunchProgressTrackerShape {
	/** Start a launch with every step pending. */
	readonly begin: (launchId: string) => Effect.Effect<void>;
	/** Ignored unless the launch is running. */
	readonly step: (
		launchId: string,
		step: LaunchStepId,
		update: LaunchStepUpdate,
	) => Effect.Effect<void>;
	/** An error fails the running step, or the next pending one, with the error as its detail. */
	readonly finish: (launchId: string, error?: string) => Effect.Effect<void>;
	/** The launch's current state, if any, then every change. */
	readonly stream: (launchId: string) => Stream.Stream<LaunchProgress>;
}

/** In-memory launch steps by launch attempt, before the session exists. Never persisted. */
export class LaunchProgressTracker extends Context.Service<
	LaunchProgressTracker,
	LaunchProgressTrackerShape
>()("LaunchProgressTracker") {}

const retained = (launch: Launch | undefined, now: number) =>
	launch?.finishedAt === undefined || now - launch.finishedAt < RETENTION_MS
		? launch
		: undefined;

/** Cut to the schema's cap without splitting a surrogate pair. */
const clampDetail = (detail: string) => {
	const text = detail.trim();
	if (text.length <= LAUNCH_STEP_DETAIL_MAX_LENGTH) return text;
	const end = LAUNCH_STEP_DETAIL_MAX_LENGTH - 1;
	const highSurrogate = /[\uD800-\uDBFF]$/.test(text.slice(0, end));
	return `${text.slice(0, highSurrogate ? end - 1 : end)}…`;
};

const isTerminal = (status: LaunchStep["status"]) =>
	status !== "pending" && status !== "running";

const applyUpdate = (
	step: LaunchStep,
	update: LaunchStepUpdate,
	now: number,
): LaunchStep => {
	const startedAt =
		step.startedAt ?? (update.status === "running" ? now : undefined);
	return {
		id: step.id,
		status: update.status,
		...(startedAt === undefined ? {} : { startedAt }),
		...(isTerminal(update.status) ? { endedAt: now } : {}),
		...(update.percent === undefined ? {} : { percent: update.percent }),
		...(update.detail === undefined
			? {}
			: { detail: clampDetail(update.detail) }),
	};
};

const failedSteps = (
	steps: readonly LaunchStep[],
	error: string,
	now: number,
): readonly LaunchStep[] => {
	const failing = steps.some((step) => step.status === "running")
		? "running"
		: "pending";
	const index = steps.findIndex((step) => step.status === failing);
	return steps.map((step, at) =>
		step.status === "running" || (failing === "pending" && at === index)
			? applyUpdate(step, { status: "failed", detail: error }, now)
			: step,
	);
};

export const LaunchProgressTrackerLive = Layer.effect(
	LaunchProgressTracker,
	Effect.gen(function* () {
		const state = yield* SubscriptionRef.make<Launches>({
			sequence: 0,
			byLaunch: new Map(),
		});
		/** One change to one launch; `next` returns undefined to leave everything as it is. */
		const change = (
			launchId: string,
			next: (launch: Launch | undefined, now: number) => Launch | undefined,
		) =>
			Effect.flatMap(Clock.currentTimeMillis, (now) =>
				SubscriptionRef.update(state, (current) => {
					const launch = next(
						retained(current.byLaunch.get(launchId), now),
						now,
					);
					if (launch === undefined) return current;
					const sequence = current.sequence + 1;
					const byLaunch = new Map(
						[...current.byLaunch].filter(
							([, kept]) => retained(kept, now) !== undefined,
						),
					);
					byLaunch.set(launchId, {
						...launch,
						progress: { ...launch.progress, sequence },
					});
					return { sequence, byLaunch };
				}),
			);
		const whileRunning =
			(apply: (progress: LaunchProgress, now: number) => Launch) =>
			(launch: Launch | undefined, now: number) =>
				launch === undefined || launch.finishedAt !== undefined
					? undefined
					: apply(launch.progress, now);

		return LaunchProgressTracker.of({
			begin: (launchId) =>
				change(launchId, () => ({
					progress: {
						launchId,
						phase: "running",
						steps: LAUNCH_STEP_IDS.map((id) => ({ id, status: "pending" })),
						sequence: 0,
					},
				})),
			step: (launchId, id, update) =>
				change(
					launchId,
					whileRunning((progress, now) => ({
						progress: {
							...progress,
							steps: progress.steps.map((step) =>
								step.id === id ? applyUpdate(step, update, now) : step,
							),
						},
					})),
				),
			finish: (launchId, error) =>
				change(
					launchId,
					whileRunning((progress, now) => ({
						finishedAt: now,
						progress: {
							...progress,
							phase: error === undefined ? "done" : "failed",
							steps:
								error === undefined
									? progress.steps
									: failedSteps(progress.steps, error, now),
						},
					})),
				),
			stream: (launchId) =>
				SubscriptionRef.changes(state).pipe(
					Stream.mapEffect(({ byLaunch }) =>
						Effect.map(
							Clock.currentTimeMillis,
							(now) => retained(byLaunch.get(launchId), now)?.progress,
						),
					),
					Stream.filter(
						(progress): progress is LaunchProgress => progress !== undefined,
					),
					Stream.changesWith((a, b) => a.sequence === b.sequence),
				),
		});
	}),
);
