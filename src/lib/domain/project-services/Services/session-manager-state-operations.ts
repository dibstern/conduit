import { Effect, HashMap, Ref } from "effect";
import { SessionManagerStateTag } from "./session-manager-state.js";

/**
 * Record message activity for a session (updates lastMessageAt timestamp).
 */
export const recordMessageActivity = (sessionId: string, timestamp?: number) =>
	Effect.gen(function* () {
		const ref = yield* SessionManagerStateTag;
		const ts = timestamp ?? Date.now();
		yield* Ref.update(ref, (s) => {
			const existing = HashMap.get(s.lastMessageAt, sessionId);
			if (existing._tag === "Some" && existing.value >= ts) return s;
			return {
				...s,
				lastMessageAt: HashMap.set(s.lastMessageAt, sessionId, ts),
			};
		});
	}).pipe(
		Effect.annotateLogs("sessionId", sessionId),
		Effect.withSpan("session.recordMessageActivity"),
	);

/** Record an eager child-to-parent session mapping. */
export const addToParentMap = (childId: string, parentId: string) =>
	Effect.gen(function* () {
		const ref = yield* SessionManagerStateTag;
		yield* Ref.update(ref, (s) => ({
			...s,
			cachedParentMap: HashMap.set(s.cachedParentMap, childId, parentId),
		}));
	}).pipe(
		Effect.annotateLogs("sessionId", childId),
		Effect.withSpan("session.addToParentMap"),
	);

/** Keep full lineage for families; activity and completion alerts stop at Side Threads. */
export const getSessionParentMap = (options?: {
	readonly activityOnly?: boolean;
}) =>
	Effect.gen(function* () {
		const ref = yield* SessionManagerStateTag;
		const state = yield* Ref.get(ref);
		return new Map(
			HashMap.toEntries(state.cachedParentMap).filter(
				([child]) =>
					!options?.activityOnly || !state.cachedSideThreadIds.has(child),
			),
		);
	}).pipe(Effect.withSpan("session.getSessionParentMap"));
