import { describe, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { expect } from "vitest";
import {
	PendingInteractionServiceLive,
	PendingInteractionServiceTag,
} from "../../../src/lib/domain/project-services/Services/pending-interaction-service.js";

describe("PendingInteractionService", () => {
	it.effect("delivers one answer to each waiter and refuses the second", () =>
		Effect.gen(function* () {
			const service = yield* PendingInteractionServiceTag;
			const permission = yield* service.beginPermissionRequest({
				requestId: "perm-1",
				sessionId: "session-1",
			});
			const question = yield* service.beginQuestionRequest({
				requestId: "question-1",
				sessionId: "session-1",
			});
			const permissionWaiter = yield* Effect.forkChild(
				permission.awaitResponse,
			);
			const questionWaiter = yield* Effect.forkChild(question.awaitAnswers);

			// A handle answers only its own kind.
			expect(yield* service.resolveQuestionRequest("perm-1", {})).toBe(false);
			expect(
				yield* service.resolvePermissionRequest("perm-1", { decision: "once" }),
			).toBe(true);
			expect(
				yield* service.resolveQuestionRequest("question-1", { "0": "Yes" }),
			).toBe(true);
			expect(yield* Fiber.join(permissionWaiter)).toEqual({ decision: "once" });
			expect(yield* Fiber.join(questionWaiter)).toEqual({ "0": "Yes" });

			expect(
				yield* service.resolvePermissionRequest("perm-1", {
					decision: "reject",
				}),
			).toBe(false);
			expect(yield* service.resolveQuestionRequest("question-1", {})).toBe(
				false,
			);
			expect(yield* service.liveRequestIds()).toEqual(new Set());
		}).pipe(Effect.provide(PendingInteractionServiceLive, { local: true })),
	);

	it.effect("lists live handles by session", () =>
		Effect.gen(function* () {
			const service = yield* PendingInteractionServiceTag;
			yield* service.beginPermissionRequest({
				requestId: "perm-1",
				sessionId: "session-1",
			});
			yield* service.beginQuestionRequest({
				requestId: "question-2",
				sessionId: "session-2",
			});
			expect(yield* service.liveRequestIds("session-1")).toEqual(
				new Set(["perm-1"]),
			);
			expect(yield* service.liveRequestIds()).toEqual(
				new Set(["perm-1", "question-2"]),
			);
		}).pipe(Effect.provide(PendingInteractionServiceLive, { local: true })),
	);

	it.effect(
		"cancels a session's waiters, marking questions recovered when asked",
		() =>
			Effect.gen(function* () {
				const service = yield* PendingInteractionServiceTag;
				const permission = yield* service.beginPermissionRequest({
					requestId: "perm-1",
					sessionId: "session-1",
				});
				const question = yield* service.beginQuestionRequest({
					requestId: "question-1",
					sessionId: "session-1",
				});
				const other = yield* service.beginQuestionRequest({
					requestId: "question-2",
					sessionId: "session-2",
				});
				const permissionWaiter = yield* Effect.forkChild(
					permission.awaitResponse,
				);
				const questionWaiter = yield* Effect.forkChild(question.awaitAnswers);

				yield* service.cancelSessionInteractions("session-1", "disposed", {
					recoverQuestions: true,
				});

				const permissionFailure = yield* Effect.flip(
					Fiber.join(permissionWaiter),
				);
				expect(permissionFailure.recovered).toBeUndefined();
				expect(yield* Effect.flip(Fiber.join(questionWaiter))).toMatchObject({
					requestId: "question-1",
					reason: "disposed",
					recovered: true,
				});
				expect(yield* service.liveRequestIds()).toEqual(
					new Set(["question-2"]),
				);
				yield* service.resolveQuestionRequest("question-2", { "0": "ok" });
				expect(yield* other.awaitAnswers).toEqual({ "0": "ok" });
			}).pipe(Effect.provide(PendingInteractionServiceLive, { local: true })),
	);

	it.effect("cancels only the named requests", () =>
		Effect.gen(function* () {
			const service = yield* PendingInteractionServiceTag;
			yield* service.beginPermissionRequest({
				requestId: "perm-1",
				sessionId: "session-1",
			});
			const kept = yield* service.beginPermissionRequest({
				requestId: "perm-2",
				sessionId: "session-1",
			});
			yield* service.cancelSessionInteractions("session-1", "withdrawn", {
				requestIds: new Set(["perm-1"]),
			});
			expect(yield* service.liveRequestIds("session-1")).toEqual(
				new Set(["perm-2"]),
			);
			yield* service.resolvePermissionRequest("perm-2", { decision: "once" });
			expect(yield* kept.awaitResponse).toEqual({ decision: "once" });
		}).pipe(Effect.provide(PendingInteractionServiceLive, { local: true })),
	);
});
