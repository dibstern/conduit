// Finding replays for FeedGrants (drawer and reorder). They pass while the findings reproduce. Copied into test/unit/server by check.sh.
import { describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Option, Stream } from "effect";
import { expect } from "vitest";
import { makeSessionActivity } from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { SessionDirectory } from "../../../src/lib/domain/daemon/Services/session-directory.js";
import { EventDelivery } from "../../../src/lib/server/event-audiences.js";
import {
	CurrentEventDelivery,
	deliverEventStream,
} from "../../../src/lib/server/event-delivery.js";

const directory = {
	projectOf: () => Effect.succeed(Option.some("project-a")),
};

describe("FeedGrants replay", () => {
	it.effect(
		"drawer child Recaps feed on the control socket ends empty, every retry",
		() =>
			Effect.gen(function* () {
				const control = new EventDelivery();
				const activity = yield* makeSessionActivity;
				// ViewSession(parent) lands; the Task Drawer then shows the child.
				activity.selectSession("project-a", "tab", "parent", control);
				for (let attempt = 0; attempt < 3; attempt++) {
					const events = yield* deliverEventStream(
						"SubscribeRecaps",
						{ sessionId: "child", turnId: "turn-1" },
						Stream.make("recap"),
						{ projectId: "project-a" },
					).pipe(
						Stream.runCollect,
						Effect.provideService(CurrentEventDelivery, control),
						Effect.provideService(SessionDirectory, directory),
					);
					expect(events).toEqual([]);
				}
			}),
	);

	it.effect(
		"a stale ViewSession landing last cuts the open session's feed for good",
		() =>
			Effect.gen(function* () {
				const control = new EventDelivery();
				const activity = yield* makeSessionActivity;
				// Sent ViewSession(S1) then ViewSession(S2); S2 lands first.
				activity.selectSession("project-a", "tab", "S2", control);
				const ready = yield* Deferred.make<void>();
				const next = yield* Deferred.make<string>();
				const events: string[] = [];
				const fiber = yield* deliverEventStream(
					"SubscribeSessionTodos",
					{ sessionId: "S2" },
					Stream.concat(
						Stream.make("first"),
						Stream.fromEffect(Deferred.await(next)),
					),
					{ projectId: "project-a" },
				).pipe(
					Stream.runForEach((event) =>
						Effect.sync(() => events.push(event)).pipe(
							Effect.andThen(Deferred.succeed(ready, undefined)),
						),
					),
					Effect.provideService(CurrentEventDelivery, control),
					Effect.provideService(SessionDirectory, directory),
					Effect.forkChild,
				);
				yield* Deferred.await(ready);
				// The older ViewSession(S1) lands last.
				activity.selectSession("project-a", "tab", "S1", control);
				yield* Deferred.succeed(next, "second");
				yield* Fiber.join(fiber);
				expect(events).toEqual(["first"]);
				// supervise restarts the feed: refused again, forever.
				const retry = yield* deliverEventStream(
					"SubscribeSessionTodos",
					{ sessionId: "S2" },
					Stream.make("todos"),
					{ projectId: "project-a" },
				).pipe(
					Stream.runCollect,
					Effect.provideService(CurrentEventDelivery, control),
					Effect.provideService(SessionDirectory, directory),
				);
				expect(retry).toEqual([]);
				expect(activity.selectedSession("project-a", "tab")).toBe("S1");
			}),
	);
});
