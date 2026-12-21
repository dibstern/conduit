// A viewer's slots can fail by: delivering a stale frame after a newer one,
// losing another tag's message when frames replace each other, sending frames
// faster than the viewer's kind allows, holding back the last frame of a burst,
// losing what arrived before the viewer started reading, or miscounting the
// frames it could have taken and took, which say whether it keeps up, or
// counting a burst it rightly coalesced as falling behind. On the link they can
// fail by: sending a second frame on a slow link before the first is acked, so
// frames queue on the way; never sending more than one on a fast link, so each
// waits a round trip; switching on one odd crossing; never timing a frame
// because no probe leads it; counting a probe against the frames on the way;
// sending anything but the newest waiting frame; holding other tags back while
// a frame waits; stalling for good on an ack that never comes, or still trusting
// the link after one; or letting a late ack release a frame it never acked.
// Stream stats can fail by: reporting to a viewer that never asked, or after it
// stopped asking; putting a frame's time in the wrong stage, as when a frame
// that waited for room on the link shows the wait as link time, or the whole
// round trip counts as the crossing rather than half; counting a frame with no
// paint time, such as the latest replayed to a new viewer, or a drawn report for
// a frame never sent; repeating a report's frames in the next; or holding a
// frame that is never drawn for good.

import { describe, it } from "@effect/vitest";
import { Clock, Effect, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import type {
	BrowserFrame,
	BrowserStreamDown,
	BrowserStreamStats,
	BrowserViewerKind,
} from "../../../../src/lib/contracts/browser.js";
import {
	makeViewerSlots,
	type ViewerSlots,
} from "../../../../src/lib/domain/daemon/Layers/browser-tab-viewer.js";

const frame = (n: number): BrowserFrame => ({
	_tag: "frame",
	seq: n,
	width: 800,
	height: 600,
	zoom: 1,
	scrollX: 0,
	scrollY: 0,
	epoch: 0,
	tier: "sharp",
	data: new Uint8Array([n]),
});

const navigation = (url: string): BrowserStreamDown => ({
	_tag: "navigation",
	url,
	title: "",
	loading: false,
	canGoBack: false,
	canGoForward: false,
});

/** How long the test's link takes to ack a probe and a frame after they go; a stalled link acks nothing. */
interface Link {
	probeMs: number;
	frameMs: number;
	stalled: boolean;
}

/** A link whose frames cross well within a frame interval. */
const quickLink = (): Link => ({ probeMs: 10, frameMs: 20, stalled: false });

/** Starts reading, then returns the viewer and what arrived. By default the link acks everything at once. */
const reading = (
	kind: BrowserViewerKind,
	link: Link = { probeMs: 0, frameMs: 0, stalled: false },
) =>
	Effect.gen(function* () {
		const viewer = yield* makeViewerSlots(kind);
		const seen: Array<BrowserStreamDown & { readonly at: number }> = [];
		yield* viewer.down.pipe(
			Stream.runForEach((message) =>
				Effect.gen(function* () {
					seen.push({ ...message, at: yield* Clock.currentTimeMillis });
					if (link.stalled) return;
					if (message._tag !== "frame" && message._tag !== "probe") return;
					const ms = message._tag === "probe" ? link.probeMs : link.frameMs;
					const ack = Effect.sync(() => viewer.ack(message.seq));
					yield* ms === 0
						? ack
						: Effect.forkChild(Effect.andThen(Effect.sleep(ms), ack));
				}),
			),
			Effect.forkChild,
		);
		yield* TestClock.adjust("1 millis");
		return { viewer, seen, link };
	});

const settle = TestClock.adjust("1 millis");

const framesIn = <M extends BrowserStreamDown>(seen: ReadonlyArray<M>) =>
	seen.filter(
		(message): message is Extract<M, { _tag: "frame" }> =>
			message._tag === "frame",
	);

/** Frames far enough apart that each crosses the link alone, so each is timed. */
const crossings = (viewer: ViewerSlots, seqs: readonly number[]) =>
	Effect.forEach(
		seqs,
		(n) =>
			Effect.andThen(
				Effect.sync(() => viewer.deliver(frame(n))),
				TestClock.adjust("300 millis"),
			),
		{ discard: true },
	);

/** Delivers frames at the full rate and returns how many the viewer sent meanwhile. */
const onTheWay = (
	{ viewer, seen }: { viewer: ViewerSlots; seen: readonly BrowserStreamDown[] },
	seqs: readonly number[],
) =>
	Effect.gen(function* () {
		const before = framesIn(seen).length;
		for (const n of seqs) {
			viewer.deliver(frame(n));
			yield* TestClock.adjust("40 millis");
		}
		return framesIn(seen).length - before;
	});

describe("viewer slots", () => {
	it.effect("hands over what arrived before reading began", () =>
		Effect.gen(function* () {
			const viewer = yield* makeViewerSlots("full");
			viewer.deliver(navigation("http://localhost:1/"));
			viewer.deliver(frame(1));
			const first = yield* viewer.down.pipe(Stream.take(3), Stream.runCollect);
			expect(first.map((message) => message._tag)).toEqual([
				"navigation",
				"probe",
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
			const taken = yield* viewer.down.pipe(Stream.take(3), Stream.runCollect);
			expect(taken).toEqual([
				{ _tag: "probe", seq: 2 },
				frame(2),
				navigation("http://localhost:1/b"),
			]);
		}),
	);

	it.effect(
		"spaces a thumbnail's frames by its rate and still sends the last",
		() =>
			Effect.gen(function* () {
				const { viewer, seen } = yield* reading("thumbnail");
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
					"probe",
					"frame",
					"navigation",
				]);
				yield* TestClock.adjust("500 millis");
				expect(framesIn(seen)).toMatchObject([frame(1), frame(5)]);
				const [first, last] = framesIn(seen);
				expect((last?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(500);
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
				const { viewer } = yield* reading("full");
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
		"holds the next frame until the last is acked, then sends the newest",
		() =>
			Effect.gen(function* () {
				const { viewer, seen } = yield* reading("full", {
					...quickLink(),
					stalled: true,
				});
				viewer.deliver(frame(1));
				for (let n = 2; n <= 4; n++) {
					yield* TestClock.adjust("40 millis");
					viewer.deliver(frame(n));
				}
				viewer.deliver(navigation("http://localhost:1/"));
				yield* settle;
				expect(seen.map((message) => message._tag)).toEqual([
					"probe",
					"frame",
					"navigation",
				]);
				// The probe's ack, then the frame's.
				viewer.ack(1);
				yield* settle;
				expect(framesIn(seen)).toHaveLength(1);
				viewer.ack(1);
				yield* settle;
				expect(seen.slice(3)).toMatchObject([
					{ _tag: "probe", seq: 4 },
					frame(4),
				]);
				expect(viewer.tally()).toMatchObject({ offered: 4, taken: 2 });
			}),
	);

	it.effect(
		"sends six frames on the way once two crossed quickly in a row, probing one at a time",
		() =>
			Effect.gen(function* () {
				const once = yield* reading("full", quickLink());
				yield* crossings(once.viewer, [1]);
				once.link.stalled = true;
				expect(yield* onTheWay(once, [2, 3, 4])).toBe(1);

				const twice = yield* reading("full", quickLink());
				yield* crossings(twice.viewer, [1, 2]);
				twice.link.stalled = true;
				expect(yield* onTheWay(twice, [3, 4, 5, 6, 7, 8, 9, 10])).toBe(6);
				expect(
					twice.seen.flatMap((message) =>
						message._tag === "probe" ? [message.seq] : [],
					),
				).toEqual([1, 2, 3]);
			}),
	);

	it.effect("sends one again once two frames crossed slowly in a row", () =>
		Effect.gen(function* () {
			const once = yield* reading("full", quickLink());
			yield* crossings(once.viewer, [1, 2]);
			once.link.frameMs = 110;
			yield* crossings(once.viewer, [3]);
			once.link.stalled = true;
			expect(yield* onTheWay(once, [4, 5, 6, 7, 8, 9, 10, 11])).toBe(6);

			const twice = yield* reading("full", quickLink());
			yield* crossings(twice.viewer, [1, 2]);
			twice.link.frameMs = 110;
			yield* crossings(twice.viewer, [3, 4]);
			twice.link.stalled = true;
			expect(yield* onTheWay(twice, [5, 6, 7])).toBe(1);
		}),
	);

	it.effect(
		"gives up on frames a second unacked, then sends the newest alone",
		() =>
			Effect.gen(function* () {
				const reader = yield* reading("full", quickLink());
				yield* crossings(reader.viewer, [1, 2]);
				reader.link.stalled = true;
				expect(yield* onTheWay(reader, [3, 4, 5, 6, 7, 8, 9, 10])).toBe(6);
				yield* TestClock.adjust("1000 millis");
				expect(framesIn(reader.seen).map(({ seq }) => seq)).toEqual([
					1, 2, 3, 4, 5, 6, 7, 8, 10,
				]);
				// A late ack for a frame given up on releases nothing, and the link
				// is trusted with one frame again.
				reader.viewer.ack(3);
				expect(yield* onTheWay(reader, [11, 12, 13])).toBe(0);
			}),
	);

	it.effect("lets a full viewer's frames through at its higher rate", () =>
		Effect.gen(function* () {
			const { viewer, seen } = yield* reading("full");
			for (let n = 1; n <= 4; n++) {
				viewer.deliver(frame(n));
				yield* TestClock.adjust("40 millis");
			}
			expect(framesIn(seen)).toMatchObject([
				frame(1),
				frame(2),
				frame(3),
				frame(4),
			]);
		}),
	);
});

describe("stream stats", () => {
	const SLOW_LINK = { probeMs: 40, frameMs: 100, stalled: false };

	const statsIn = (seen: readonly BrowserStreamDown[]) =>
		seen.filter(
			(message): message is BrowserStreamStats => message._tag === "stats",
		);

	/** Delivers frame `n` as Chromium painted it `ago` ms before now. */
	const painted = (viewer: ViewerSlots, n: number, ago: number) =>
		Effect.map(Clock.currentTimeMillis, (now) =>
			viewer.deliver(frame(n), now - ago),
		);

	it.effect("reports only while the viewer asks", () =>
		Effect.gen(function* () {
			const { viewer, seen } = yield* reading("full");
			yield* painted(viewer, 1, 0);
			yield* TestClock.adjust("2 seconds");
			expect(statsIn(seen)).toEqual([]);
			viewer.wantStats(true);
			yield* TestClock.adjust("2 seconds");
			expect(statsIn(seen)).toHaveLength(2);
			viewer.wantStats(false);
			yield* TestClock.adjust("2 seconds");
			expect(statsIn(seen)).toHaveLength(2);
		}),
	);

	it.effect(
		"splits a drawn frame's time into the page, the wait, the link and the phone",
		() =>
			Effect.gen(function* () {
				const { viewer, seen } = yield* reading("full", SLOW_LINK);
				viewer.wantStats(true);
				yield* painted(viewer, 1, 30);
				yield* TestClock.adjust("10 millis");
				// The slow link has room for one frame, so this one waits for the first's ack.
				yield* painted(viewer, 2, 30);
				yield* TestClock.adjust("200 millis");
				viewer.drawn(1, 5);
				viewer.drawn(2, 7);
				yield* TestClock.adjust("2 seconds");
				const [report, next] = statsIn(seen);
				expect(report).toMatchObject({
					drawn: [
						{ bytes: 1, page: 30, wait: 0, link: 80, phone: 5 },
						{ bytes: 1, page: 30, wait: 90, link: 80, phone: 7 },
					],
					paints: [-29, -19],
					onTheWay: 0,
					roundTripMs: 40,
				});
				expect(next).toMatchObject({ drawn: [], paints: [] });
			}),
	);

	it.effect(
		"skips frames with no paint time and reports for frames never sent",
		() =>
			Effect.gen(function* () {
				const { viewer, seen } = yield* reading("full");
				viewer.wantStats(true);
				viewer.deliver(frame(1));
				yield* TestClock.adjust("10 millis");
				viewer.drawn(1, 5);
				viewer.drawn(99, 5);
				yield* TestClock.adjust("1 second");
				expect(statsIn(seen)[0]).toMatchObject({ drawn: [], onTheWay: 0 });
			}),
	);

	it.effect("counts unacked frames on the way, and forgets them in time", () =>
		Effect.gen(function* () {
			const { viewer, seen } = yield* reading("full", {
				...SLOW_LINK,
				stalled: true,
			});
			viewer.wantStats(true);
			yield* painted(viewer, 1, 0);
			yield* TestClock.adjust("1 second");
			expect(statsIn(seen).at(-1)).toMatchObject({ onTheWay: 1 });
			yield* TestClock.adjust("6 seconds");
			expect(statsIn(seen).at(-1)).toMatchObject({ onTheWay: 0 });
		}),
	);
});
