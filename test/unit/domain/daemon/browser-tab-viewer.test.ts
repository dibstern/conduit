// A viewer's slots can fail by: delivering a stale frame after a newer one,
// losing another tag's message when frames replace each other, sending frames
// faster than the viewer's kind allows, holding back the last frame of a burst,
// losing what arrived before the viewer started reading, or miscounting the
// frames it could have taken and took, which say whether it keeps up.

import { describe, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import type {
	BrowserStreamDown,
	BrowserViewerKind,
} from "../../../../src/lib/contracts/browser.js";
import { makeViewerSlots } from "../../../../src/lib/domain/daemon/Layers/browser-tab-viewer.js";

const frame = (n: number): BrowserStreamDown => ({
	_tag: "frame",
	data: `frame-${n}`,
	width: 800,
	height: 600,
});

const navigation = (url: string): BrowserStreamDown => ({
	_tag: "navigation",
	url,
	title: "",
	loading: false,
	canGoBack: false,
	canGoForward: false,
});

/** Starts reading, then returns what arrived and a way to read it. */
const reading = (kind: BrowserViewerKind) =>
	Effect.gen(function* () {
		const viewer = yield* makeViewerSlots(kind);
		const seen: Array<BrowserStreamDown & { readonly at: number }> = [];
		const fiber = yield* viewer.down.pipe(
			Stream.runForEach((message) =>
				Effect.map(Clock.currentTimeMillis, (at) => {
					seen.push({ ...message, at });
				}),
			),
			Effect.forkChild,
		);
		yield* TestClock.adjust("1 millis");
		return { viewer, seen, fiber };
	});

const settle = TestClock.adjust("1 millis");

describe("viewer slots", () => {
	it.effect("hands over what arrived before reading began", () =>
		Effect.gen(function* () {
			const viewer = yield* makeViewerSlots("full");
			viewer.deliver(navigation("http://localhost:1/"));
			viewer.deliver(frame(1));
			const first = yield* viewer.down.pipe(Stream.take(2), Stream.runCollect);
			expect(first.map((message) => message._tag)).toEqual([
				"navigation",
				"frame",
			]);
		}),
	);

	it.effect("keeps only each tag's newest untaken message", () =>
		Effect.gen(function* () {
			const viewer = yield* makeViewerSlots("full");
			viewer.deliver(frame(1));
			viewer.deliver(navigation("http://localhost:1/a"));
			viewer.deliver(frame(2));
			viewer.deliver(navigation("http://localhost:1/b"));
			const taken = yield* viewer.down.pipe(Stream.take(2), Stream.runCollect);
			expect(taken).toEqual([frame(2), navigation("http://localhost:1/b")]);
		}),
	);

	it.effect(
		"spaces a thumbnail's frames by its rate and still sends the last",
		() =>
			Effect.gen(function* () {
				const { viewer, seen, fiber } = yield* reading("thumbnail");
				viewer.deliver(frame(1));
				yield* settle;
				// A burst inside the interval: only its newest frame goes, once it ends.
				for (let n = 2; n <= 5; n++) {
					viewer.deliver(frame(n));
					yield* TestClock.adjust("50 millis");
				}
				viewer.deliver(navigation("http://localhost:1/"));
				yield* settle;
				expect(seen.map((message) => message._tag)).toEqual([
					"frame",
					"navigation",
				]);
				yield* TestClock.adjust("500 millis");
				expect(
					seen.filter((message) => message._tag === "frame"),
				).toMatchObject([frame(1), frame(5)]);
				const [first, last] = seen.filter(
					(message) => message._tag === "frame",
				);
				expect((last?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(500);
				yield* Fiber.interrupt(fiber);
			}),
	);

	it.effect(
		"tallies the frames it could have taken since the last tally, and took",
		() =>
			Effect.gen(function* () {
				const viewer = yield* makeViewerSlots("full");
				viewer.deliver(frame(1));
				viewer.deliver(navigation("http://localhost:1/"));
				viewer.deliver(frame(2));
				// Two frames came, but no time passed for it to take any.
				expect(viewer.tally()).toEqual({ kind: "full", offered: 0, taken: 0 });
				yield* TestClock.adjust("1 second");
				for (let n = 3; n < 63; n++) viewer.deliver(frame(n));
				yield* viewer.down.pipe(Stream.take(1), Stream.runDrain);
				// Sixty came in a second that allowed thirty, and it took one.
				expect(viewer.tally()).toEqual({ kind: "full", offered: 30, taken: 1 });
				expect(viewer.tally()).toEqual({ kind: "full", offered: 0, taken: 0 });
			}),
	);

	it.effect("lets a full viewer's frames through at its higher rate", () =>
		Effect.gen(function* () {
			const { viewer, seen, fiber } = yield* reading("full");
			for (let n = 1; n <= 4; n++) {
				viewer.deliver(frame(n));
				yield* TestClock.adjust("40 millis");
			}
			expect(seen).toMatchObject([frame(1), frame(2), frame(3), frame(4)]);
			yield* Fiber.interrupt(fiber);
		}),
	);
});
