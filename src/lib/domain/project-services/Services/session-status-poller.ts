// Effect-idiomatic session status reconciliation poller.
//
// Full replacement for the imperative SessionStatusPoller class.
// Uses:
// - Ref<PollerState> for all mutable state
// - PubSub for "changed" event broadcasting
// - Schedule.spaced for polling interval
// - Effect.forkScoped for background fiber lifecycle
// - HashMap for immutable-friendly maps

import {
	Context,
	Data,
	Duration,
	Effect,
	Layer,
	PubSub,
	Ref,
	Schedule,
	type Scope,
} from "effect";
import { ENV } from "../../../env.js";
import type { SessionStatus } from "../../../instance/sdk-types.js";
import { busySessionIds } from "../../../session-busy.js";

export const DEFAULT_RECONCILIATION_INTERVAL_MS =
	ENV.statusReconciliationIntervalMs;

const POLLER_EVENT_BUFFER_CAPACITY = 64;
const STATUS_RECONCILIATION_MAX_RETRIES = 5;

/** Payload published on the changed PubSub. */
export interface PollerChangedEvent {
	readonly statuses: Record<string, SessionStatus>;
	readonly statusesChanged: boolean;
}

export interface PollerState {
	/** Last known source statuses — the primary read value. */
	previousStatuses: Record<string, SessionStatus>;
	/** Last known raw statuses — used for change detection. */
	previousRaw: Record<string, SessionStatus>;
	/** Whether the first poll has completed (baseline established). */
	initialized: boolean;
	/** Guard against overlapping polls. */
	polling: boolean;
}

export const PollerState = {
	empty: (): PollerState => ({
		previousStatuses: {},
		previousRaw: {},
		initialized: false,
		polling: false,
	}),
};

export class PollerStateTag extends Context.Service<
	PollerStateTag,
	Ref.Ref<PollerState>
>()("PollerState") {}

export class PollerPubSubTag extends Context.Service<
	PollerPubSubTag,
	PubSub.PubSub<PollerChangedEvent>
>()("PollerPubSub") {}

/**
 * The daemon's one status poller (82tn.16). On each poll every project's view re-reads its own
 * rows.
 */
export class StatusPollerCoreTag extends Context.Service<
	StatusPollerCoreTag,
	{
		readonly poll: Effect.Effect<void>;
		/** Published after each poll. */
		readonly polled: PubSub.PubSub<void>;
		/** 8.1: a project is processing while any session's activity has a turn or work running. */
		readonly isProcessing: (projectId: string) => Effect.Effect<boolean>;
	}
>()("StatusPollerCore") {}

export const makePollerStateLive = (
	initial?: Partial<PollerState>,
): Layer.Layer<PollerStateTag> =>
	Layer.effect(
		PollerStateTag,
		Ref.make({ ...PollerState.empty(), ...initial }),
	);

export const makePollerPubSubLive = (): Layer.Layer<PollerPubSubTag> =>
	Layer.effect(
		PollerPubSubTag,
		PubSub.sliding<PollerChangedEvent>({
			capacity: POLLER_EVENT_BUFFER_CAPACITY,
		}),
	);

export class PollerError extends Data.TaggedError("PollerError")<{
	readonly cause: string;
}> {}

/** Get the most recently polled source statuses. */
export const getCurrentStatuses = Effect.gen(function* () {
	const ref = yield* PollerStateTag;
	const state = yield* Ref.get(ref);
	return { ...state.previousStatuses };
}).pipe(Effect.withSpan("statusPoller.getCurrentStatuses"));

/** Busy itself, or an ancestor of a busy session. */
export const isBusyIn = (
	statuses: Readonly<Record<string, SessionStatus>>,
	sessionId: string,
	parents: ReadonlyMap<string, string> = new Map(),
	sideThreadIds: ReadonlySet<string> = new Set(),
): boolean =>
	busySessionIds(
		new Map(
			Object.entries(statuses).map(([id, status]) => [
				id,
				{
					status: status.type,
					parentID: parents.get(id),
					sideThread: sideThreadIds.has(id),
				},
			]),
		),
	).has(sessionId);

/** Completion/history guard; source statuses themselves remain unaugmented. */
export const isProcessing = (
	sessionId: string,
	parents: ReadonlyMap<string, string> = new Map(),
	sideThreadIds: ReadonlySet<string> = new Set(),
) =>
	Effect.gen(function* () {
		const ref = yield* PollerStateTag;
		const state = yield* Ref.get(ref);
		return isBusyIn(state.previousStatuses, sessionId, parents, sideThreadIds);
	}).pipe(Effect.withSpan("statusPoller.isProcessing"));

/** Check if any session's status type changed or sessions were added/removed. */
const hasChanged = (
	prev: Record<string, SessionStatus>,
	next: Record<string, SessionStatus>,
): boolean => {
	const prevKeys = Object.keys(prev);
	const nextKeys = Object.keys(next);
	if (prevKeys.length !== nextKeys.length) return true;
	for (const key of nextKeys) {
		const prevStatus = prev[key];
		const nextStatus = next[key];
		if (!nextStatus) continue;
		if (!prevStatus) return true;
		if (prevStatus.type !== nextStatus.type) return true;
	}
	for (const key of prevKeys) {
		if (!(key in next)) return true;
	}
	return false;
};

// Poll (full cycle)

/** Dependencies for a poll cycle. */
export interface PollDeps<E = unknown, R = never> {
	/** Read source statuses (SQLite or REST), without UI augmentation. */
	readonly getRawStatuses: () => Effect.Effect<
		Record<string, SessionStatus>,
		E,
		R
	>;
}

/** Single poll cycle: fetch statuses, detect changes, publish. */
export const poll = <E, R>(deps: PollDeps<E, R>) =>
	Effect.gen(function* () {
		const ref = yield* PollerStateTag;
		const pubsub = yield* PollerPubSubTag;
		const state = yield* Ref.get(ref);

		// Guard against overlapping polls
		if (state.polling) return;
		yield* Ref.update(ref, (s) => ({ ...s, polling: true }));

		const pollBody = Effect.gen(function* () {
			const raw = yield* deps.getRawStatuses();

			const current = raw;
			const currentState = yield* Ref.get(ref);

			if (!currentState.initialized) {
				// First poll — establish baseline, no event emitted
				yield* Ref.update(ref, (s) => ({
					...s,
					previousStatuses: current,
					previousRaw: raw,
					initialized: true,
				}));

				const busySessions = Object.entries(current)
					.filter(([, s]) => s.type === "busy" || s.type === "retry")
					.map(([id, s]) => `${id.slice(0, 12)}:${s.type}`);
				if (busySessions.length > 0) {
					yield* Effect.log(`INIT busy=[${busySessions.join(", ")}]`);
				}
				return;
			}

			// Compare RAW statuses for the statusesChanged flag
			const statusesChanged = hasChanged(currentState.previousRaw, raw);

			if (statusesChanged) {
				const busySessions = Object.entries(current)
					.filter(([, s]) => s.type === "busy" || s.type === "retry")
					.map(([id, s]) => `${id.slice(0, 12)}:${s.type}`);
				yield* Effect.log(
					`CHANGED busy=[${busySessions.join(", ")}] total=${Object.keys(current).length}`,
				);
			}

			// Update state
			yield* Ref.update(ref, (s) => ({
				...s,
				previousStatuses: current,
				previousRaw: raw,
			}));

			// Publish to PubSub — always notify so monitoring reducer gets periodic evaluation
			yield* PubSub.publish(pubsub, { statuses: current, statusesChanged });
		});

		yield* pollBody.pipe(
			Effect.ensuring(Ref.update(ref, (s) => ({ ...s, polling: false }))),
		);
	}).pipe(
		Effect.annotateLogs("component", "status-poller"),
		Effect.withSpan("statusPoller.poll"),
	);

/**
 * Start a long-running reconciliation loop as a scoped fiber.
 *
 * - Polls at `interval` (default 7s)
 * - Retries transient failures with exponential backoff (max 5 retries)
 * - Logs a warning if all retries are exhausted
 * - Returns a Fiber handle via forkScoped for lifecycle management
 */
export const startReconciliationLoop = <E, R>(
	pollDeps: PollDeps<E, R>,
	interval: Duration.Input = Duration.millis(
		DEFAULT_RECONCILIATION_INTERVAL_MS,
	),
) =>
	poll(pollDeps).pipe(
		Effect.repeat(Schedule.spaced(interval)),
		Effect.retry(
			Schedule.max([
				Schedule.exponential("2 seconds"),
				Schedule.recurs(STATUS_RECONCILIATION_MAX_RETRIES),
			]),
		),
		Effect.catch((e) =>
			Effect.logWarning("Reconciliation loop failed after retries", e),
		),
		Effect.forkScoped({ uninterruptible: "inherit" }),
	);

// The production status poller exposes Effect programs. Synchronous reads at
// process boundaries should use an explicit project read model/snapshot, not a
// runtime bridge into the poller Ref.

export interface SessionStatusPollerService {
	/** Register a callback for the "changed" broadcast event until the caller's scope closes. */
	on(
		event: "changed",
		callback: (
			statuses: Record<string, SessionStatus>,
			statusesChanged: boolean,
		) => void | Promise<void>,
	): Effect.Effect<void, never, Scope.Scope>;
	/** Start polling. Safe to call multiple times (idempotent). */
	start(): Effect.Effect<void>;
	/** Stop polling and clear the timer. */
	stop(): Effect.Effect<void>;
	/** Cancel all work and wait for in-flight operations to settle. */
	drain(): Effect.Effect<void>;
	/** Get the most recently polled statuses. */
	getCurrentStatuses(): Effect.Effect<Record<string, SessionStatus>>;
	/** Ownership from the last SQLite status read, separate from status values. */
	getSessionProviders(): Effect.Effect<ReadonlyMap<string, string>>;
	/** Check if a specific session is currently processing (busy or retry). */
	isProcessing(sessionId: string): Effect.Effect<boolean>;
	/** Notify that SSE delivered a session.status:idle event. */
	notifySSEIdle(sessionId: string): Effect.Effect<void>;
}
