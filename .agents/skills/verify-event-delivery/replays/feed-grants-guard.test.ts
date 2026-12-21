// Guard replay for SelectedFeedSettles (FeedGrants.cfg): a feed for the
// session you just opened subscribes before ViewSession lands, the server
// refuses it, and supervise restarts it into a live feed once the view lands.
import { describe, it } from "@effect/vitest";
import { Duration, Effect, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { makeSessionActivity } from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { SessionDirectory } from "../../../src/lib/domain/daemon/Services/session-directory.js";
import { supervise } from "../../../src/lib/frontend/transport/supervise.js";
import { EventDelivery } from "../../../src/lib/server/event-audiences.js";
import {
	CurrentEventDelivery,
	deliverEventStream,
} from "../../../src/lib/server/event-delivery.js";

const directory = {
	projectOf: () => Effect.succeed(Option.some("project-a")),
};
const settle = Effect.repeat(Effect.yieldNow, { times: 50 });

beforeEach(() => {
	vi.stubGlobal("location", { protocol: "http:", host: "localhost:2633" });
	vi.stubGlobal("window", new EventTarget());
	vi.stubGlobal(
		"document",
		Object.assign(new EventTarget(), { visibilityState: "hidden" }),
	);
});

afterEach(() => vi.unstubAllGlobals());

describe("FeedGrants guard", () => {
	it.effect(
		"a feed that beats its ViewSession goes live after one back-off",
		() =>
			Effect.gen(function* () {
				const control = new EventDelivery();
				const activity = yield* makeSessionActivity;
				activity.selectSession("project-a", "tab", "S1", control);
				let attempts = 0;
				const feed = Stream.suspend(() => {
					attempts++;
					return deliverEventStream(
						"SubscribeSessionTodos",
						{ sessionId: "S2" },
						Stream.make({ _tag: "synchronized" as const }),
						{ projectId: "project-a" },
					).pipe(
						Stream.provideService(CurrentEventDelivery, control),
						Stream.provideService(SessionDirectory, directory),
					);
				});
				const received: object[] = [];
				yield* Stream.runForEach(
					supervise(feed, () => {}),
					(envelope) => Effect.sync(() => received.push(envelope)),
				).pipe(Effect.forkScoped);
				yield* settle;
				expect(received).toEqual([]);
				expect(attempts).toBe(1);
				// ViewSession(S2) lands; supervise retries 100ms after the refusal.
				activity.selectSession("project-a", "tab", "S2", control);
				yield* TestClock.adjust(Duration.millis(100));
				yield* settle;
				expect(attempts).toBe(2);
				expect(received).toEqual([{ _tag: "synchronized" }]);
			}),
	);
});
