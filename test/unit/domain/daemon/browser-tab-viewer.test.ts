// A viewer's slots can fail by: delivering a stale frame after a newer one,
// losing another tag's message when frames replace each other, sending frames
// faster than the viewer's kind allows, holding back the last frame of a burst,
// losing what arrived before the viewer started reading, or miscounting the
// frames it could have taken and took, which say whether it keeps up, or
// counting a burst it rightly coalesced as falling behind. On the link they can
// fail by: sending a second frame before the link's rate and round trip are
// timed, so frames queue on a link it knows nothing of; counting frames, or a
// probe's bytes, against the window rather than frame bytes; holding a slow link
// with a short round trip to one frame when its budget carries more; capping a
// fast link with a long round trip below its budget, so each frame waits a round
// trip; taking one odd crossing as the link's rate, or a crossing inside a ms
// as infinitely fast; keeping a fast rate after a crossing slows; taking a probe
// that queued behind frames as the round trip, or never letting a short round
// trip go; never timing a frame because no probe leads it; sending anything but
// the newest waiting frame; holding other tags back while a frame waits;
// stalling for good on an ack that never comes, or still trusting the link's
// measure after one; or letting a late ack release a frame it never acked. The
// 8 MB disconnect is the socket's (browser-stream-socket.test.ts).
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
	BrowserCodec,
	BrowserFrame,
	BrowserStreamDown,
	BrowserStreamStats,
	BrowserViewerKind,
} from "../../../../src/lib/contracts/browser.js";
import type { FrameEncoder } from "../../../../src/lib/domain/daemon/Layers/browser-tab-video.js";
import {
	makeViewerSlots,
	type ViewerSlots,
} from "../../../../src/lib/domain/daemon/Layers/browser-tab-viewer.js";

const frame = (n: number, bytes = 1): BrowserFrame => ({
	_tag: "frame",
	seq: n,
	width: 800,
	height: 600,
	zoom: 1,
	scrollX: 0,
	scrollY: 0,
	epoch: 0,
	tier: "sharp",
	codec: "jpeg",
	key: true,
	data: new Uint8Array(bytes).fill(n),
});

const moving = (n: number, bytes = 1): BrowserFrame => ({
	...frame(n, bytes),
	tier: "moving",
});

const navigation = (url: string): BrowserStreamDown => ({
	_tag: "navigation",
	url,
	title: "",
	loading: false,
	canGoBack: false,
	canGoForward: false,
});

/** The test's link: it carries `bytesPerMs` one message after another and takes `roundTripMs` there and back, and the viewer acks each probe and frame as it lands, `overheadMs` after the one before when busy; a stalled link acks nothing. */
interface Link {
	bytesPerMs: number;
	roundTripMs: number;
	overheadMs: number;
	stalled: boolean;
	freeAt: number;
}

const linkOf = (bytesPerMs: number, roundTripMs: number): Link => ({
	bytesPerMs,
	roundTripMs,
	overheadMs: 0,
	stalled: false,
	freeAt: 0,
});

/** Starts reading, then returns the viewer and what arrived. By default the link acks everything at once. */
const reading = (
	kind: BrowserViewerKind,
	link: Link = linkOf(Number.POSITIVE_INFINITY, 0),
	encoder?: FrameEncoder,
) =>
	Effect.gen(function* () {
		const viewer = yield* makeViewerSlots(kind, encoder);
		const seen: Array<BrowserStreamDown & { readonly at: number }> = [];
		yield* viewer.down.pipe(
			Stream.runForEach((message) =>
				Effect.gen(function* () {
					seen.push({ ...message, at: yield* Clock.currentTimeMillis });
					if (link.stalled) return;
					if (message._tag !== "frame" && message._tag !== "probe") return;
					const now = yield* Clock.currentTimeMillis;
					const bytes = message._tag === "frame" ? message.data.length : 0;
					link.freeAt =
						Math.max(link.freeAt, now) +
						bytes / link.bytesPerMs +
						link.overheadMs;
					const ms = link.freeAt - now + link.roundTripMs;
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

const range = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) => from + i);

const framesIn = <M extends BrowserStreamDown>(seen: ReadonlyArray<M>) =>
	seen.filter(
		(message): message is Extract<M, { _tag: "frame" }> =>
			message._tag === "frame",
	);

/** Frames of `bytes` far enough apart that each crosses the link alone, so each is timed. */
const crossings = (viewer: ViewerSlots, seqs: readonly number[], bytes = 1) =>
	Effect.forEach(
		seqs,
		(n) =>
			Effect.andThen(
				Effect.sync(() => viewer.deliver(frame(n, bytes))),
				TestClock.adjust("300 millis"),
			),
		{ discard: true },
	);

/** Delivers frames of `bytes` at the full rate and returns how many the viewer sent meanwhile. */
const onTheWay = (
	{ viewer, seen }: { viewer: ViewerSlots; seen: readonly BrowserStreamDown[] },
	seqs: readonly number[],
	bytes = 1,
) =>
	Effect.gen(function* () {
		const before = framesIn(seen).length;
		for (const n of seqs) {
			viewer.deliver(frame(n, bytes));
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
					...linkOf(100, 50),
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
		"fills the link's byte budget once two crossings timed it, probing one at a time",
		() =>
			Effect.gen(function* () {
				const once = yield* reading("full", linkOf(100, 50));
				yield* crossings(once.viewer, [1], 1000);
				once.link.stalled = true;
				expect(yield* onTheWay(once, [2, 3, 4], 1000)).toBe(1);

				const twice = yield* reading("full", linkOf(100, 50));
				yield* crossings(twice.viewer, [1, 2], 1000);
				twice.link.stalled = true;
				// 100 bytes a ms over a 50 ms round trip and a 33 ms frame interval
				// is 8.3 kB: eight 1 kB frames under it, and a ninth.
				expect(yield* onTheWay(twice, range(3, 20), 1000)).toBe(9);
				expect(
					twice.seen.flatMap((message) =>
						message._tag === "probe" ? [message.seq] : [],
					),
				).toEqual([1, 2, 3]);
			}),
	);

	it.effect(
		"carries several small frames on a slow link with a short round trip, and fewer big ones",
		() =>
			Effect.gen(function* () {
				// 250 bytes a ms over 43 ms and a frame interval: a 19 kB budget.
				const small = yield* reading("full", linkOf(250, 43));
				yield* crossings(small.viewer, [1, 2], 4000);
				small.link.stalled = true;
				expect(yield* onTheWay(small, range(3, 12), 4000)).toBe(5);

				const big = yield* reading("full", linkOf(250, 43));
				yield* crossings(big.viewer, [1, 2], 12_000);
				big.link.stalled = true;
				expect(yield* onTheWay(big, range(3, 12), 12_000)).toBe(2);
			}),
	);

	it.effect(
		"shrinks the window on one slow crossing, and grows it only after two fast",
		() =>
			Effect.gen(function* () {
				const slowed = yield* reading("full", linkOf(100, 50));
				yield* crossings(slowed.viewer, [1, 2], 1000);
				slowed.link.bytesPerMs = 25;
				yield* crossings(slowed.viewer, [3], 1000);
				slowed.link.bytesPerMs = 100;
				yield* crossings(slowed.viewer, [4], 1000);
				slowed.link.stalled = true;
				// 25 bytes a ms over 83 ms is 2.1 kB: two 1 kB frames under it, and a third.
				expect(yield* onTheWay(slowed, range(5, 12), 1000)).toBe(3);
			}),
	);

	it.effect(
		"gives up on frames a second unacked, then sends the newest alone",
		() =>
			Effect.gen(function* () {
				const reader = yield* reading("full", linkOf(100, 50));
				yield* crossings(reader.viewer, [1, 2], 1000);
				reader.link.stalled = true;
				expect(yield* onTheWay(reader, range(3, 12), 1000)).toBe(9);
				yield* TestClock.adjust("1000 millis");
				expect(framesIn(reader.seen).map(({ seq }) => seq)).toEqual(
					range(1, 12),
				);
				// A late ack for a frame given up on releases nothing, and the link
				// is trusted with one frame again.
				reader.viewer.ack(3);
				expect(yield* onTheWay(reader, [13, 14, 15], 1000)).toBe(0);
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
	// A 600 byte frame takes 60 ms to cross, and acks come 40 ms after landing.
	const slowLink = () => linkOf(10, 40);

	const statsIn = (seen: readonly BrowserStreamDown[]) =>
		seen.filter(
			(message): message is BrowserStreamStats => message._tag === "stats",
		);

	/** Delivers a 600 byte frame `n` as Chromium painted it `ago` ms before now. */
	const painted = (viewer: ViewerSlots, n: number, ago: number) =>
		Effect.map(Clock.currentTimeMillis, (now) =>
			viewer.deliver(frame(n, 600), now - ago),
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
				const { viewer, seen } = yield* reading("full", slowLink());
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
						{ bytes: 600, page: 30, wait: 0, link: 80, phone: 5 },
						{ bytes: 600, page: 30, wait: 90, link: 80, phone: 7 },
					],
					paints: [-29, -19],
					onTheWay: 0,
					roundTripMs: 40,
					bytesPerMs: 10,
					budgetBytes: 10 * (40 + 1000 / 30),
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
				...slowLink(),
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

	it.effect(
		"shows the shortest round trip, until a longer one has stood ten seconds",
		() =>
			Effect.gen(function* () {
				const { viewer, seen, link } = yield* reading("full", slowLink());
				viewer.wantStats(true);
				yield* crossings(viewer, [1], 600);
				link.roundTripMs = 100;
				yield* crossings(viewer, [2], 600);
				yield* TestClock.adjust("1 second");
				expect(statsIn(seen).at(-1)).toMatchObject({ roundTripMs: 40 });
				yield* TestClock.adjust("10 seconds");
				yield* crossings(viewer, [3], 600);
				yield* TestClock.adjust("1 second");
				expect(statsIn(seen).at(-1)).toMatchObject({ roundTripMs: 100 });
			}),
	);

	it.effect(
		"reads a crossing inside a ms as one, so the rate stays finite",
		() =>
			Effect.gen(function* () {
				const { viewer, seen } = yield* reading("full");
				viewer.wantStats(true);
				yield* crossings(viewer, [1, 2], 500);
				yield* TestClock.adjust("1 second");
				expect(statsIn(seen).at(-1)).toMatchObject({
					roundTripMs: 0,
					bytesPerMs: 500,
				});
			}),
	);
});

// Video can fail by: encoding before the viewer says it decodes H.264, or for
// a thumbnail or mini player; encoding a sharp frame, which must stay a crisp
// JPEG; or, on a machine that can't encode, sending video anyway or not saying
// why it sends none. Its recovery and rate can fail by: going on with deltas
// after the link lost a frame, so the viewer's decoder has nothing to build on;
// restarting the video for every keyframe ask in a burst; capping a link that
// has room, or not capping one that holds frames back; or not reporting the
// cap and keyframes the viewer's stats show.
describe("video", () => {
	/** An encoder that marks each frame it encodes, on a machine that can't encode when `reason` says why. */
	const encoder = (reason?: string): FrameEncoder => ({
		unavailable: () => Promise.resolve(reason),
		encode: (sent) => Effect.succeed({ ...sent, codec: "h264", key: false }),
		keyframe: () => undefined,
		kbps: () => undefined,
	});

	/** An encoder that records the cap of each frame it encodes and each keyframe asked for; the first frame, and the next after an ask, are keyframes. */
	const recording = () => {
		const record = { caps: [] as Array<number | undefined>, keyframes: 0 };
		let key = true;
		const recorder: FrameEncoder = {
			unavailable: () => Promise.resolve(undefined),
			keyframe: () => {
				record.keyframes += 1;
				key = true;
			},
			kbps: () => record.caps.at(-1),
			encode: (sent, kbps) =>
				Effect.sync(() => {
					record.caps.push(kbps);
					const wasKey = key;
					key = false;
					return { ...sent, codec: "h264", key: wasKey };
				}),
		};
		return { record, recorder };
	};

	/** A full view on `link` with video on, encoding with `recorder`. */
	const watching = (link: Link, recorder: FrameEncoder) =>
		Effect.gen(function* () {
			const read = yield* reading("full", link, recorder);
			read.viewer.decodes(["jpeg", "h264"]);
			yield* Effect.promise(() => Promise.resolve());
			return read;
		});

	it.effect("starts a keyframe once the link loses what was on the way", () =>
		Effect.gen(function* () {
			const { record, recorder } = recording();
			const { viewer } = yield* watching(
				{ ...linkOf(1, 0), stalled: true },
				recorder,
			);
			viewer.deliver(moving(1));
			yield* TestClock.adjust("40 millis");
			viewer.deliver(moving(2));
			expect(record.keyframes).toBe(0);
			yield* TestClock.adjust("1 second");
			expect(record.keyframes).toBe(1);
			expect(record.caps).toHaveLength(2);
		}),
	);

	it.effect("honours one keyframe ask each half second", () =>
		Effect.gen(function* () {
			const { record, recorder } = recording();
			const { viewer } = yield* watching(linkOf(1, 0), recorder);
			viewer.keyframe();
			yield* TestClock.adjust("100 millis");
			viewer.keyframe();
			expect(record.keyframes).toBe(1);
			yield* TestClock.adjust("500 millis");
			viewer.keyframe();
			expect(record.keyframes).toBe(2);
		}),
	);

	it.effect(
		"caps the video to what a link that holds frames back carries, and reports it",
		() =>
			Effect.gen(function* () {
				const { record, recorder } = recording();
				const { viewer, seen } = yield* watching(linkOf(50, 40), recorder);
				viewer.wantStats(true);
				for (const n of range(1, 40)) {
					viewer.deliver(moving(n, 10_000));
					yield* TestClock.adjust("40 millis");
				}
				yield* TestClock.adjust("1 second");
				// 50 bytes a ms is 400 kbps, of which video takes 80%.
				expect(record.caps[0]).toBeUndefined();
				expect(record.caps.at(-1)).toBe(320);
				expect(
					seen.filter((message) => message._tag === "stats").at(-1),
				).toMatchObject({ videoKbps: 320, keyframes: 1 });
			}),
	);

	it.effect(
		"caps the video to the fastest crossing lately, not to small frames' crossings that are mostly the viewer's overhead",
		() =>
			Effect.gen(function* () {
				const { record, recorder } = recording();
				const { viewer } = yield* watching(
					{ ...linkOf(12_500, 4), overheadMs: 60 },
					recorder,
				);
				for (const n of range(1, 30)) {
					viewer.deliver(moving(n, n === 1 ? 26_000 : 2000));
					yield* TestClock.adjust("40 millis");
				}
				// 26 kB crossed in about 62ms, about 420 bytes a ms; a 2 kB frame's 60ms reads as 33.
				expect(record.caps.at(-1)).toBeGreaterThan(2000);
			}),
	);

	it.effect(
		"caps the video after a frame too big to cross before its ack times out, so keyframes don't time out forever",
		() =>
			Effect.gen(function* () {
				const { record, recorder } = recording();
				const { viewer } = yield* watching(linkOf(32, 40), recorder);
				for (const n of range(1, 100)) {
					viewer.deliver(moving(n, 40_000));
					yield* TestClock.adjust("40 millis");
				}
				// 40 kB not across in a second is under 40 bytes a ms, 320 kbps of which video gets 256: the floor.
				expect(record.caps.at(-1)).toBe(300);
			}),
	);

	it.effect("leaves the video uncapped on a link with room", () =>
		Effect.gen(function* () {
			const { record, recorder } = recording();
			const { viewer } = yield* watching(
				linkOf(Number.POSITIVE_INFINITY, 0),
				recorder,
			);
			for (const n of range(1, 10)) {
				viewer.deliver(moving(n, 10_000));
				yield* TestClock.adjust("40 millis");
			}
			expect(record.caps).toEqual(Array(10).fill(undefined));
		}),
	);

	/** The codecs of `frames` sent to a `kind` viewer that decodes `codecs`. */
	const sent = (
		kind: BrowserViewerKind,
		codecs: readonly BrowserCodec[],
		frames: readonly BrowserFrame[],
		reason?: string,
	) =>
		Effect.gen(function* () {
			const viewer = yield* makeViewerSlots(kind, encoder(reason));
			viewer.wantStats(true);
			viewer.decodes(codecs);
			yield* Effect.promise(() => Promise.resolve());
			const seen: BrowserStreamDown[] = [];
			yield* viewer.down.pipe(
				Stream.runForEach((message) =>
					Effect.sync(() => {
						seen.push(message);
						if (message._tag === "frame" || message._tag === "probe")
							viewer.ack(message.seq);
					}),
				),
				Effect.forkChild,
			);
			for (const next of frames) {
				viewer.deliver(next);
				yield* TestClock.adjust("300 millis");
			}
			yield* TestClock.adjust("2 seconds");
			const report = seen.find(
				(message): message is BrowserStreamStats =>
					message._tag === "stats" && message.decodes !== undefined,
			);
			return {
				codecs: framesIn(seen).map((message) => message.codec),
				videoOff: report?.videoOff,
			};
		});

	it.effect(
		"sends a full view that decodes H.264 its moving frames as video",
		() =>
			Effect.gen(function* () {
				expect(
					yield* sent(
						"full",
						["jpeg", "h264"],
						[moving(1), frame(2), moving(3)],
					),
				).toEqual({ codecs: ["h264", "jpeg", "h264"], videoOff: undefined });
			}),
	);

	it.effect(
		"keeps JPEG for a viewer that decodes only JPEG, and for a thumbnail",
		() =>
			Effect.gen(function* () {
				expect(yield* sent("full", ["jpeg"], [moving(1)])).toEqual({
					codecs: ["jpeg"],
					videoOff: undefined,
				});
				expect(yield* sent("thumbnail", ["jpeg", "h264"], [moving(1)])).toEqual(
					{
						codecs: ["jpeg"],
						videoOff: undefined,
					},
				);
			}),
	);

	it.effect("sends a message that replaced one while a frame encoded", () =>
		Effect.gen(function* () {
			const viewer = yield* makeViewerSlots("full", {
				...encoder(),
				encode: (sent) => Effect.as(Effect.sleep("50 millis"), sent),
			});
			viewer.decodes(["jpeg", "h264"]);
			yield* Effect.promise(() => Promise.resolve());
			const focused: boolean[] = [];
			yield* viewer.down.pipe(
				Stream.runForEach((message) =>
					Effect.sync(() => {
						if (message._tag === "editableFocus") focused.push(message.focused);
					}),
				),
				Effect.forkChild,
			);
			viewer.deliver(moving(1));
			viewer.deliver({ _tag: "editableFocus", focused: true });
			yield* TestClock.adjust("10 millis");
			viewer.deliver({ _tag: "editableFocus", focused: false });
			yield* TestClock.adjust("100 millis");
			expect(focused).toEqual([true, false]);
		}),
	);

	it.effect("keeps JPEG and says why on a machine that can't encode", () =>
		Effect.gen(function* () {
			expect(
				yield* sent(
					"full",
					["jpeg", "h264"],
					[moving(1)],
					"ffmpeg has no libx264",
				),
			).toEqual({ codecs: ["jpeg"], videoOff: "ffmpeg has no libx264" });
		}),
	);
});
