import { describe, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Layer, Logger, Scope, Stream } from "effect";
import { expect, vi } from "vitest";
import { SessionGit } from "../../../src/lib/domain/daemon/Services/session-git.js";
import { SessionStateProjectionNotifierLive } from "../../../src/lib/domain/project-services/Layers/session-state-projection-notifier-layer.js";
import { SessionStateProjectionNotifierTag } from "../../../src/lib/persistence/effect/session-state-projection-notifier.js";

const notifierWithGit = (invalidate: SessionGit["Service"]["invalidate"]) =>
	SessionStateProjectionNotifierLive.pipe(
		Layer.provide(
			Layer.succeed(SessionGit, {
				read: () => Effect.succeed(undefined),
				changes: Stream.empty,
				runReads: Effect.void,
				invalidate,
			}),
		),
	);

describe("SessionStateProjectionNotifier", () => {
	it.effect("requests a git refresh for every tool result", () =>
		Effect.gen(function* () {
			const invalidate = vi.fn(() => Effect.void);
			yield* Effect.gen(function* () {
				const notifier = yield* SessionStateProjectionNotifierTag;
				for (let index = 0; index < 30; index++)
					yield* notifier.sessionStateProjected("session-1", "tool.completed");
				expect(invalidate).toHaveBeenCalledTimes(30);
				expect(invalidate).toHaveBeenCalledWith({ sessionId: "session-1" });
			}).pipe(Effect.provide(notifierWithGit(invalidate), { local: true }));
		}),
	);

	it.effect(
		"requests a git refresh when a turn ends, and none for deltas",
		() =>
			Effect.gen(function* () {
				const invalidate = vi.fn(() => Effect.void);
				yield* Effect.gen(function* () {
					const notifier = yield* SessionStateProjectionNotifierTag;
					yield* notifier.sessionStateProjected("session-1", "text.delta");
					yield* notifier.sessionStateProjected("session-1", "turn.completed");
					yield* Effect.yieldNow;
					expect(invalidate).toHaveBeenCalledTimes(1);
					expect(invalidate).toHaveBeenCalledWith({ sessionId: "session-1" });
				}).pipe(Effect.provide(notifierWithGit(invalidate), { local: true }));
			}),
	);

	it.effect("logs a crashed git refresh, and the next one still runs", () =>
		Effect.gen(function* () {
			const errors: string[] = [];
			const logger = Logger.make<unknown, void>((entry) => {
				if (entry.logLevel === "Error") errors.push(String(entry.message));
			});
			const invalidate = vi
				.fn<SessionGit["Service"]["invalidate"]>()
				.mockReturnValueOnce(Effect.die(new Error("index.lock exists")))
				.mockReturnValue(Effect.void);
			yield* Effect.gen(function* () {
				const notifier = yield* SessionStateProjectionNotifierTag;
				yield* notifier.sessionStateProjected("session-1", "tool.completed");
				yield* notifier.sessionStateProjected("session-1", "tool.completed");
			}).pipe(
				Effect.provide(notifierWithGit(invalidate), { local: true }),
				Effect.provide(Logger.layer([logger])),
			);
			expect(errors).toEqual([
				"Failed to refresh session git state: index.lock exists",
			]);
			expect(invalidate).toHaveBeenCalledTimes(2);
		}),
	);

	it.effect(
		"interrupts an in-flight turn-end git refresh when its scope closes",
		() =>
			Effect.gen(function* () {
				const started = yield* Deferred.make<void>();
				const finished = yield* Deferred.make<void>();
				const errors: string[] = [];
				const logger = Logger.make<unknown, void>((entry) => {
					if (entry.logLevel === "Error") errors.push(String(entry.message));
				});
				const layer = notifierWithGit(() =>
					Deferred.succeed(started, undefined).pipe(
						Effect.andThen(Effect.never),
						Effect.ensuring(Deferred.succeed(finished, undefined)),
					),
				);

				yield* Effect.gen(function* () {
					const scope = yield* Scope.make();
					const context = yield* Layer.buildWithScope(layer, scope);
					const notifier = yield* Effect.provide(
						SessionStateProjectionNotifierTag,
						context,
					);
					yield* Effect.uninterruptible(
						notifier.sessionStateProjected("session-1", "turn.completed"),
					);
					yield* Deferred.await(started);
					yield* Scope.close(scope, Exit.void);
					yield* Deferred.await(finished);
					expect(errors).toEqual([]);
				}).pipe(Effect.provide(Logger.layer([logger, Logger.tracerLogger])));
			}),
	);
});
