import { describe, it } from "@effect/vitest";
import { Effect, Layer, Queue } from "effect";
import { expect } from "vitest";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import { OpenCodeInstancesTag } from "../../../src/lib/domain/daemon/Services/opencode-instances-service.js";
import { ProviderAdapters } from "../../../src/lib/domain/daemon/Services/provider-adapters.js";
import {
	WorktreeCleanupQueueLive,
	WorktreeCleanupQueueTag,
} from "../../../src/lib/domain/daemon/Services/worktree-cleanup-service.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import {
	makeMockAccountDirectory,
	makeOpenCodeInstancesStub,
} from "../../helpers/mock-factories.js";
import { makeTestProviderAdaptersLayer } from "../../helpers/provider-adapters.js";
import {
	commit,
	created,
	end,
	process,
	ROOT,
	start,
} from "../../helpers/root-task-events.js";

describe("a settled session's worktree", () => {
	it.effect(
		"asks for cleanup once the session's last task ends, though its row says nothing of tasks (hyx7k.6)",
		() =>
			Effect.gen(function* () {
				yield* ProviderAdapters;
				const requests = yield* WorktreeCleanupQueueTag;
				yield* commit(created(ROOT), process(ROOT), start("a"), start("b"));
				yield* commit(
					canonicalEvent("session.settled", ROOT, { sessionId: ROOT }),
				);
				yield* commit(end("a"));
				yield* Effect.yieldNow;
				expect(yield* Queue.size(requests)).toBe(0);
				yield* commit(end("b"));
				expect(yield* Queue.take(requests)).toEqual({
					projectSlug: "test-project",
				});
			}).pipe(
				Effect.provide(
					makeTestProviderAdaptersLayer().pipe(
						Layer.provideMerge(
							Layer.mergeAll(
								makePersistenceEffectLayer(":memory:", "test-project"),
								WorktreeCleanupQueueLive,
								Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
								Layer.succeed(OpenCodeInstancesTag)(
									makeOpenCodeInstancesStub(),
								),
							),
						),
					),
				),
			),
	);
});
