// A viewer's slots can fail by: delivering a stale frame after a newer one,
// losing another tag's message when frames replace each other, sending frames
// faster than the viewer's kind allows, holding back the last frame of a burst,
// losing what arrived before the viewer started reading, or miscounting the
// frames it could have taken and took, which say whether it keeps up, or
// counting a burst it rightly coalesced as falling behind, or sending a frame
// before the viewer has shown the last, so frames queue on a slow link, or
// holding other tags back while it waits, or missing the word that the viewer
// has shown its frame, so the newest never goes.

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
	zoom: 1,
});

const navigation = (url: string): BrowserStreamDown => ({
	_tag: "navigation",
	url,
	title: "",
	loading: false,
	canGoBack: false,
	canGoForward: false,
});

/** Starts reading, then returns what arrived and a way to read it. A viewer that keeps up shows each frame it gets. */
const reading = (kind: BrowserViewerKind, keepsUp = true) =>
	Effect.gen(function* () {
		const viewer = yield* makeViewerSlots(kind);
		const seen: Array<BrowserStreamDown & { readonly at: number }> = [];
		const fiber = yield* viewer.down.pipe(
			Stream.runForEach((message) =>
				Effect.map(Clock.currentTimeMillis, (at) => {
					seen.push({ ...message, at });
					if (keepsUp && message._tag === "frame") viewer.shown();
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

	it.effect("tallies a burst as one frame it could have taken", () =>
		Effect.gen(function* () {
			const viewer = yield* makeViewerSlots("full");
			for (let n = 1; n <= 10; n++) viewer.deliver(frame(n));
			viewer.deliver(navigation("http://localhost:1/"));
			expect(viewer.tally()).toEqual({ kind: "full", offered: 1, taken: 0 });
			expect(viewer.tally()).toEqual({ kind: "full", offered: 0, taken: 0 });
		}),
	);

	it.effect(
		"tallies frames spaced at its rate as offered, and those it read as taken",
		() =>
			Effect.gen(function* () {
				const { viewer, fiber } = yield* reading("full");
				const idle = yield* makeViewerSlots("full");
				for (let n = 1; n <= 10; n++) {
					viewer.deliver(frame(n));
					idle.deliver(frame(n));
					yield* TestClock.adjust("40 millis");
				}
				expect(viewer.tally()).toEqual({
					kind: "full",
					offered: 10,
					taken: 10,
				});
				expect(idle.tally()).toEqual({ kind: "full", offered: 10, taken: 0 });
				yield* Fiber.interrupt(fiber);
			}),
	);

	it.effect(
		"tallies its full rate of chances from frames arriving faster, off its beat",
		() =>
			Effect.gen(function* () {
				const viewer = yield* makeViewerSlots("full");
				for (let n = 1; n <= 60; n++) {
					yield* TestClock.setTime(Math.floor((n * 1000) / 60));
					viewer.deliver(frame(n));
				}
				expect(viewer.tally()).toEqual({ kind: "full", offered: 30, taken: 0 });
			}),
	);

	it.effect(
		"holds the next frame until the viewer has shown the last, then sends the newest",
		() =>
			Effect.gen(function* () {
				const { viewer, seen, fiber } = yield* reading("full", false);
				viewer.deliver(frame(1));
				for (let n = 2; n <= 4; n++) {
					yield* TestClock.adjust("40 millis");
					viewer.deliver(frame(n));
				}
				viewer.deliver(navigation("http://localhost:1/"));
				yield* settle;
				expect(seen.map((message) => message._tag)).toEqual([
					"frame",
					"navigation",
				]);
				viewer.shown();
				yield* settle;
				expect(
					seen.filter((message) => message._tag === "frame"),
				).toMatchObject([frame(1), frame(4)]);
				expect(viewer.tally()).toMatchObject({ offered: 4, taken: 2 });
				yield* Fiber.interrupt(fiber);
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
