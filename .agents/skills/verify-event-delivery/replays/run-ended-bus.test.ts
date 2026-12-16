// Finding replay for RunEndedBus (NoRunEndLost). It passes while the finding reproduces. Copied into test/unit/project-services by check.sh.
import { describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Stream } from "effect";
import { expect } from "vitest";
import {
	makeSessionEventBusLive,
	SESSION_EVENT_BUS_CAPACITY,
	SessionEventBusTag,
} from "../../../src/lib/domain/project-services/Services/session-event-bus.js";

const event = (eventId: string, sessionId: string) =>
	({
		eventId,
		sessionId,
		type: "turn.completed",
		data: {},
		metadata: {},
	}) as never;

describe("RunEndedBus replay", () => {
	it.live("a receipt writer busy on run A never sees run B's end", () =>
		Effect.gen(function* () {
			const bus = yield* SessionEventBusTag;
			const seen: string[] = [];
			const busy = yield* Deferred.make<void>();
			const release = yield* Deferred.make<void>();
			const events = yield* bus.subscribe();
			// HandoffReceiptsLive: runForEach awaits SQL + persistHandoffDelivered per runEnded.
			const writer = yield* events.pipe(
				Stream.runForEach((e) =>
					e.runEnded
						? Effect.gen(function* () {
								seen.push(e.sessionId);
								yield* Deferred.succeed(busy, undefined);
								if (e.sessionId === "A") yield* Deferred.await(release);
							})
						: Effect.void,
				),
				Effect.forkChild,
			);
			yield* bus.publish([event("a-end", "A")], new Set(["a-end"]));
			yield* Deferred.await(busy);
			// While the writer waits on its commit: B ends, then more traffic commits.
			yield* bus.publish([event("b-end", "B")], new Set(["b-end"]));
			yield* bus.publish([event("x1", "C"), event("x2", "C")]);
			yield* Deferred.succeed(release, undefined);
			yield* Effect.sleep("20 millis");
			yield* Fiber.interrupt(writer);
			expect(seen).toEqual(["A"]);
		}).pipe(
			Effect.scoped,
			Effect.provide(Layer.fresh(makeSessionEventBusLive({ capacity: 2 }))),
		),
	);

	it.live(
		"at the real capacity, one burst of 256 later events drops a run end",
		() =>
			Effect.gen(function* () {
				const bus = yield* SessionEventBusTag;
				const seen: string[] = [];
				const events = yield* bus.subscribe();
				const later = Array.from(
					{ length: SESSION_EVENT_BUS_CAPACITY },
					(_, i) => event(`x${i}`, "C"),
				);
				// Publishes run before the subscriber fiber is scheduled.
				yield* bus.publish([event("a-end", "A")], new Set(["a-end"]));
				yield* bus.publish(later);
				const writer = yield* events.pipe(
					Stream.runForEach((e) =>
						Effect.sync(() => {
							if (e.runEnded) seen.push(e.sessionId);
						}),
					),
					Effect.forkChild,
				);
				yield* Effect.sleep("20 millis");
				yield* Fiber.interrupt(writer);
				expect(seen).toEqual([]);
			}).pipe(
				Effect.scoped,
				Effect.provide(Layer.fresh(makeSessionEventBusLive())),
			),
	);
});
