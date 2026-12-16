import { Effect, Layer, Option, Scope } from "effect";
import { formatErrorDetail } from "../../../errors.js";
import {
	type SessionStateProjectionNotifier,
	SessionStateProjectionNotifierTag,
} from "../../../persistence/effect/session-state-projection-notifier.js";
import { SessionGit } from "../../daemon/Services/session-git.js";

export const SessionStateProjectionNotifierLive: Layer.Layer<SessionStateProjectionNotifierTag> =
	Layer.effect(
		SessionStateProjectionNotifierTag,
		Effect.gen(function* () {
			const scope = yield* Scope.Scope;
			const sessionGit = yield* Effect.serviceOption(SessionGit);
			if (Option.isNone(sessionGit))
				return {
					sessionStateProjected: () => Effect.void,
				} satisfies SessionStateProjectionNotifier;
			const invalidate = (sessionId: string) =>
				sessionGit.value
					.invalidate({ sessionId })
					.pipe(
						Effect.catchDefect((defect) =>
							Effect.logError(
								`Failed to refresh session git state: ${formatErrorDetail(defect)}`,
							),
						),
					);

			return {
				sessionStateProjected: (sessionId, eventType) => {
					// Tool results only flag git work; the daemon scheduler coalesces
					// these hints before reading git.
					if (eventType === "tool.completed") return invalidate(sessionId);
					if (
						eventType === "turn.completed" ||
						eventType === "turn.error" ||
						eventType === "turn.interrupted"
					)
						// Notified inside the uninterruptible commit, and a fork inherits
						// that. Without this the scope-close interrupt waits out the read.
						return Effect.asVoid(
							Effect.forkIn(
								Effect.interruptible(invalidate(sessionId)),
								scope,
								{
									uninterruptible: "inherit",
								},
							),
						);
					return Effect.void;
				},
			} satisfies SessionStateProjectionNotifier;
		}),
	);
