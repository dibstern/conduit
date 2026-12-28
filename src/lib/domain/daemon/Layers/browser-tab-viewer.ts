// One viewer's side of a tab's stream: a slot per message tag, so whatever the
// viewer has not taken yet is replaced by the newest of its tag. A viewer that
// stops reading holds one frame, never a backlog, and never slows the others.
// The bytes on the way are capped by what the link carries in a round trip and
// one frame interval, since a socket takes frames faster than a slow link does
// and they would queue on the way. The viewer acks each probe and frame it
// gets; a probe sent just ahead of a frame times the link's round trip by its
// own ack, and the link's rate by the gap to the frame's ack, which is how long
// the frame's bytes took to cross.

import { Clock, Effect, Queue, Stream } from "effect";
import type {
	BrowserCodec,
	BrowserFrame,
	BrowserStreamDown,
	BrowserViewerKind,
} from "../../../contracts/browser.js";
import {
	BROWSER_STREAM_MAX_FPS,
	BROWSER_THUMBNAIL_FPS,
} from "../../../contracts/page-constants.js";
import { StreamStats } from "./browser-tab-stats.js";
import type { FrameEncoder } from "./browser-tab-video.js";

/** Since a viewer's last tally: the frames it could have taken, and took. */
export interface ViewerTally {
	readonly kind: BrowserViewerKind;
	// Frames handed to it at least a frame interval apart, so a burst is one.
	readonly offered: number;
	readonly taken: number;
}

export interface ViewerSlots {
	readonly kind: BrowserViewerKind;
	/** Replaces the viewer's untaken message of the same tag. A frame's `paintedAt` times it for stream stats. */
	readonly deliver: (message: BrowserStreamDown, paintedAt?: number) => void;
	/** The untaken messages in tag order, frames no faster than the kind and the link allow (a moving page's every paint where the link carries it at once), and stream stats once a second while asked for. */
	readonly down: Stream.Stream<BrowserStreamDown>;
	/** Reads and resets the viewer's tally. */
	readonly tally: () => ViewerTally;
	/** The viewer got the probe or frame numbered `seq`, and everything sent before it. */
	readonly ack: (seq: number) => void;
	/** The viewer drew frame `seq` `heldMs` after it arrived. */
	readonly drawn: (seq: number, heldMs: number) => void;
	readonly wantStats: (on: boolean) => void;
	/** The picture codecs the viewer said it decodes. */
	readonly decodes: (codecs: readonly BrowserCodec[]) => void;
	/** The viewer's video decoder lost its place, so the next moving frame starts a keyframe. */
	readonly keyframe: () => void;
}

const STATS_EVERY = "1 second";

// One odd crossing is noise, so the link's rate is the slower of its last this many.
const CROSSINGS_TO_TRUST = 2;
// The shortest round trip stands this long unless a shorter one comes, so a route that lengthens shows.
const ROUND_TRIP_KEEP_MS = 10_000;
// An ack this late means the link lost what is on the way.
const ACK_TIMEOUT_MS = 1000;
// Timers and a busy phone make acks this late, so a frame that seems to cross sooner tells no more than this.
const ACK_JITTER_MS = 5;
// A moving JPEG that crosses this soon goes as it is: a phone draws it sooner than video, which only saves bytes.
const JPEG_CROSS_MS = 10;
// Video takes this share of a link that holds frames back, so a moving picture keeps its frame rate.
const VIDEO_SHARE = 0.8;
// Below this a moving picture is mush, however slow the link.
const MIN_VIDEO_KBPS = 300;
// A link that held frames back this recently still caps the video, so a cap isn't lost and remade at every keyframe.
const CAP_KEEP_MS = 10_000;
// A viewer's keyframe asks closer together than this are one.
const KEYFRAME_EVERY_MS = 500;

// How often a page paints.
const PAINT_MS = 1000 / 60;
// Half a paint: a frame that lands this close to its turn goes at once, and an older one
// gives a fresher this long past the turn to replace it.
const TURN_SLACK_MS = PAINT_MS / 2;

const framesPerSecond = (kind: BrowserViewerKind) =>
	kind === "thumbnail" ? BROWSER_THUMBNAIL_FPS : BROWSER_STREAM_MAX_FPS;

/** What a viewer's link has on the way, and what it was measured to carry. */
interface Link {
	// Probes and frames sent and not yet acked, oldest first; a probe's bytes don't count.
	readonly unacked: ReadonlyArray<{
		readonly seq: number;
		readonly probe: boolean;
		readonly sentAt: number;
		readonly bytes: number;
		readonly jpeg: boolean;
	}>;
	// The last crossings' rates in bytes per ms, newest first.
	readonly rates: readonly number[];
	// The shortest round trip lately, and when it came.
	readonly roundTrip: { readonly ms: number; readonly at: number } | undefined;
	// The fastest crossing lately, and when it came. A small frame's crossing is mostly the
	// viewer's own delay, so only the fastest says what the link carries.
	readonly fastest:
		| { readonly bytesPerMs: number; readonly at: number }
		| undefined;
	// When a JPEG was last timed, and whether one may be tried now: video is often too small to
	// time a fast link, which would then look too slow for JPEG for as long as video goes.
	readonly jpegTimedAt: number;
	readonly tryJpeg: boolean;
	// The frame being timed, when its probe's ack came, and whether an earlier probe took as short a round trip.
	readonly timing:
		| {
				readonly seq: number;
				readonly probeAckedAt: number | undefined;
				readonly confirmed: boolean;
		  }
		| undefined;
}

const UNTRIED: Link = {
	unacked: [],
	rates: [],
	roundTrip: undefined,
	fastest: undefined,
	jpegTimedAt: Number.NEGATIVE_INFINITY,
	tryJpeg: false,
	timing: undefined,
};

/**
 * An ack ACK_TIMEOUT_MS late means the link lost what is on the way, so it starts over and says so to `lost`.
 * It keeps what the loss says the link carries at most, so the next keyframe is capped to cross in time.
 */
const expire = (link: Link, now: number, lost: () => void): Link => {
	const oldest = link.unacked[0];
	if (oldest === undefined || now < oldest.sentAt + ACK_TIMEOUT_MS) return link;
	lost();
	const bytes = link.unacked.reduce((sum, sent) => sum + sent.bytes, 0);
	return {
		...UNTRIED,
		jpegTimedAt: now,
		fastest:
			bytes > 0
				? { bytesPerMs: bytes / (now - oldest.sentAt), at: now }
				: link.fastest,
	};
};

/** The link's shortest recent round trip and, once enough crossings timed it, its rate and the bytes it may have on the way: what it carries in a round trip and one frame `interval`. */
const measure = (link: Link, interval: number) => {
	if (link.roundTrip === undefined) return {};
	const roundTripMs = link.roundTrip.ms;
	if (link.rates.length < CROSSINGS_TO_TRUST) return { roundTripMs };
	const bytesPerMs = Math.min(...link.rates);
	return {
		roundTripMs,
		bytesPerMs,
		budgetBytes: bytesPerMs * (roundTripMs + interval),
	};
};

/** A frame may go while the bytes on the way are under the link's budget, and always when none are. */
const hasRoom = (link: Link, interval: number) => {
	const bytes = link.unacked.reduce((sum, sent) => sum + sent.bytes, 0);
	return bytes === 0 || bytes < (measure(link, interval).budgetBytes ?? 0);
};

/** When a frame that landed at `landedAt` has its turn, the kind's next being `nextFrameAt`. */
const turnAt = (landedAt: number, nextFrameAt: number) =>
	landedAt >= nextFrameAt - TURN_SLACK_MS
		? landedAt
		: nextFrameAt + TURN_SLACK_MS;

/** When a waiting frame may go: at its `turn`, once there is room or the oldest on the way is given up on. */
const wakeAt = (link: Link, turn: number, interval: number) =>
	Math.max(
		turn,
		hasRoom(link, interval)
			? 0
			: (link.unacked[0]?.sentAt ?? 0) + ACK_TIMEOUT_MS,
	);

/** Sends `frame`, led by a probe that times it when no other frame is being timed. */
const send = (link: Link, frame: BrowserFrame, now: number) => {
	const sent = {
		seq: frame.seq,
		probe: false,
		sentAt: now,
		bytes: frame.data.length,
		jpeg: frame.codec !== "h264",
	};
	if (link.timing !== undefined)
		return {
			link: { ...link, unacked: [...link.unacked, sent] },
			messages: [frame],
		};
	return {
		link: {
			...link,
			unacked: [...link.unacked, { ...sent, probe: true, bytes: 0 }, sent],
			timing: { seq: frame.seq, probeAckedAt: undefined, confirmed: false },
		},
		messages: [{ _tag: "probe", seq: frame.seq } as const, frame],
	};
};

/** A round trip of `ms` at `now` is the link's shortest unless a shorter one came in the last ROUND_TRIP_KEEP_MS. */
const shortest = (kept: Link["roundTrip"], ms: number, now: number) =>
	kept !== undefined && kept.ms < ms && now - kept.at < ROUND_TRIP_KEEP_MS
		? kept
		: { ms, at: now };

/**
 * The link once the probe leading frame `seq` came back in `ms`. A viewer that stalls acks a probe
 * with its frame, so a round trip can hold a crossing too. One well under the shortest so far shows
 * that one did, so the speed it gave is dropped.
 */
const probed = (link: Link, seq: number, ms: number, now: number): Link => {
	const confirmed =
		link.roundTrip !== undefined && ms >= link.roundTrip.ms - ACK_JITTER_MS;
	return {
		...link,
		roundTrip: shortest(link.roundTrip, ms, now),
		fastest: confirmed ? link.fastest : undefined,
		jpegTimedAt: confirmed ? link.jpegTimedAt : Number.NEGATIVE_INFINITY,
		timing: { seq, probeAckedAt: now, confirmed },
	};
};

/** The fastest crossing lately, once `bytes` took `crossedMs`: at most that, so the link carries at least this. */
const fastestOf = (
	fastest: Link["fastest"],
	bytes: number,
	crossedMs: number,
	now: number,
): Link["fastest"] => {
	const bytesPerMs = bytes / Math.max(ACK_JITTER_MS, crossedMs);
	if (fastest === undefined || fastest.bytesPerMs <= bytesPerMs)
		return { bytesPerMs, at: now };
	// Too quick to time, as a small frame is, says nothing against a faster one.
	if (crossedMs <= ACK_JITTER_MS) return { ...fastest, at: now };
	return now - fastest.at < ROUND_TRIP_KEEP_MS
		? fastest
		: { bytesPerMs, at: now };
};

/** The link once the timed frame `sent` was acked, its probe having come back at `probeAckedAt`. */
const crossed = (
	link: Link,
	sent: Link["unacked"][number],
	{ probeAckedAt = sent.sentAt, confirmed }: NonNullable<Link["timing"]>,
	now: number,
): Link => {
	// The frame's bytes crossed between its probe's ack and its own; a gap under a ms reads as one.
	const gapMs = now - probeAckedAt;
	const rate = sent.bytes / Math.max(1, gapMs);
	// Acks that came together leave a round trip only this probe took unproven, so none is taken off.
	const roundTripMs =
		confirmed || gapMs > ACK_JITTER_MS ? (link.roundTrip?.ms ?? 0) : 0;
	const crossedMs = now - sent.sentAt - roundTripMs;
	const jpegTimedAt = sent.jpeg ? now : link.jpegTimedAt;
	return {
		...link,
		rates: [rate, ...link.rates].slice(0, CROSSINGS_TO_TRUST),
		fastest: fastestOf(link.fastest, sent.bytes, crossedMs, now),
		jpegTimedAt,
		tryJpeg:
			crossedMs <= ACK_JITTER_MS && now - jpegTimedAt >= ROUND_TRIP_KEEP_MS,
		timing: undefined,
	};
};

/** The viewer got `seq` at `now`, and everything sent before it. */
const acked = (link: Link, seq: number, now: number): Link => {
	const index = link.unacked.findIndex((sent) => sent.seq === seq);
	const sent = link.unacked[index];
	if (sent === undefined) return link;
	const rest = { ...link, unacked: link.unacked.slice(index + 1) };
	if (link.timing?.seq !== seq) return rest;
	return sent.probe
		? probed(rest, seq, now - sent.sentAt, now)
		: crossed(rest, sent, link.timing, now);
};

/** The frames a viewer could have taken: one per beat of its interval. */
interface Offers {
	readonly nextAt: number;
	readonly count: number;
}

/** Counts a frame handed over at `now` if it falls on a new beat. Beats keep their spacing, so frames off the beat still count at the viewer's rate; a gap starts a new beat and banks none. */
const offer = (offers: Offers, now: number, interval: number): Offers =>
	now < offers.nextAt
		? offers
		: {
				nextAt:
					(now < offers.nextAt + interval ? offers.nextAt : now) + interval,
				count: offers.count + 1,
			};

interface VideoCap {
	readonly kbps: number;
	readonly at: number;
}

/** The video's cap at `now`: a new one from the fastest crossing lately when the `link` has no room for a frame, else the `kept` one. */
const capFor = (
	kept: VideoCap | undefined,
	link: Link,
	interval: number,
	now: number,
): VideoCap | undefined =>
	hasRoom(link, interval) || link.fastest === undefined
		? kept
		: {
				kbps: Math.max(
					MIN_VIDEO_KBPS,
					Math.floor(link.fastest.bytesPerMs * 8 * VIDEO_SHARE),
				),
				at: now,
			};

/** The `cap`'s rate while it is under CAP_KEEP_MS old at `now`. */
const liveKbps = (cap: VideoCap | undefined, now: number) =>
	cap !== undefined && now - cap.at < CAP_KEEP_MS ? cap.kbps : undefined;

/** What the stats say of a viewer's `video`: nothing until it has some. */
const videoStats = (video: FrameEncoder | undefined, keyframes: number) => {
	const videoKbps = video?.kbps();
	return {
		...(video !== undefined && { keyframes }),
		...(videoKbps !== undefined && { videoKbps }),
	};
};

/** Whether `frame` goes as the JPEG it is: it crosses the `link` within JPEG_CROSS_MS, or is tried to time it. An untimed link carries nothing yet. */
const crossesSoon = (frame: BrowserFrame, link: Link) =>
	frame.data.length <= (link.fastest?.bytesPerMs ?? 0) * JPEG_CROSS_MS ||
	(link.tryJpeg && link.timing === undefined);

/** How long after `frame` the next may go: every paint of a moving page in a full view on a link that carries it at once, since holding one back only makes it late, else the kind's rate. */
const spacing = (kind: BrowserViewerKind, frame: BrowserFrame, link: Link) =>
	kind === "full" && frame.tier === "moving" && crossesSoon(frame, link)
		? PAINT_MS
		: 1000 / framesPerSecond(kind);

const isKeyframe = (frame: BrowserFrame) => frame.codec === "h264" && frame.key;

/** Hands `on` the encoder once a full view that decodes H.264 can have video, or tells its stats why not. Thumbnails and mini players stay JPEG. */
const offerVideo = (
	kind: BrowserViewerKind,
	encoder: FrameEncoder | undefined,
	codecs: ReadonlyArray<BrowserCodec>,
	stats: StreamStats,
	on: (video: FrameEncoder) => void,
) => {
	if (kind !== "full" || encoder === undefined || !codecs.includes("h264"))
		return;
	void encoder
		.unavailable()
		.then((reason) =>
			reason === undefined ? on(encoder) : stats.videoOff(reason),
		);
};

/** A viewer's video: none until a full view that decodes H.264 may have it, then for the moving frames a JPEG would hold up, capped to what a link that holds frames back carries. */
const viewerVideo = (
	kind: BrowserViewerKind,
	encoder: FrameEncoder | undefined,
	stats: StreamStats,
) => {
	let video: FrameEncoder | undefined;
	let cap: VideoCap | undefined;
	let askedAt = Number.NEGATIVE_INFINITY;
	let keyframes = 0;
	return {
		decodes: (codecs: ReadonlyArray<BrowserCodec>) =>
			offerVideo(kind, encoder, codecs, stats, (on) => {
				video = on;
			}),
		/** Caps the video when `link` has no room for a frame at `now`. */
		pace: (link: Link, interval: number, now: number) => {
			cap = capFor(cap, link, interval, now);
		},
		// The pacer picks the frame before it is encoded, so every unit encoded goes.
		picture: (frame: BrowserFrame, link: Link, now: number) =>
			video === undefined || frame.tier !== "moving" || crossesSoon(frame, link)
				? Effect.succeed(frame)
				: video.encode(frame, liveKbps(cap, now)).pipe(
						Effect.tap((sent) =>
							Effect.sync(() => {
								keyframes += Number(isKeyframe(sent));
							}),
						),
					),
		/** The next moving frame starts a keyframe. */
		restart: () => video?.keyframe(),
		/** The viewer asked for a keyframe at `now`, honoured once every KEYFRAME_EVERY_MS. */
		asked: (now: number) => {
			if (now - askedAt < KEYFRAME_EVERY_MS) return;
			askedAt = now;
			video?.keyframe();
		},
		report: () => videoStats(video, keyframes),
	};
};

/** A viewer's slots; with an `encoder`, a full view that decodes H.264 gets the moving frames a JPEG would hold up as video. */
export const makeViewerSlots = (
	kind: BrowserViewerKind,
	encoder?: FrameEncoder,
) =>
	Effect.gen(function* () {
		const slots = new Map<BrowserStreamDown["_tag"], BrowserStreamDown>();
		const kicks = yield* Queue.sliding<void>(1);
		const clock = yield* Clock.Clock;
		const interval = 1000 / framesPerSecond(kind);
		let nextFrameAt = 0;
		let landedAt = 0;
		let offers: Offers = { nextAt: 0, count: 0 };
		let taken = 0;
		let link = UNTRIED;
		const stats = new StreamStats();
		const video = viewerVideo(kind, encoder, stats);
		// A frame waits for its turn and for room on the link, and
		// the newest one then goes; every other tag goes at once.
		const take = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			link = expire(link, now, video.restart);
			video.pace(link, interval, now);
			const turn = turnAt(landedAt, nextFrameAt);
			const due = now >= turn && hasRoom(link, interval);
			const batch: BrowserStreamDown[] = [];
			// Taken before the frame encodes, so whatever lands meanwhile waits for the next take.
			const picked = [...slots.values()].filter(
				(message) => message._tag !== "frame" || due,
			);
			for (const message of picked) slots.delete(message._tag);
			for (const message of picked) {
				if (message._tag !== "frame") {
					batch.push(message);
					continue;
				}
				const encoded = yield* video.picture(message, link, now);
				const sentAt = yield* Clock.currentTimeMillis;
				const sent = send(link, encoded, sentAt);
				link = sent.link;
				batch.push(...sent.messages);
				stats.sent(sent.messages, sentAt);
				// One that went early keeps the beat, so the rate holds.
				nextFrameAt =
					Math.max(sentAt, nextFrameAt) + spacing(kind, message, link);
				taken += 1;
			}
			if (slots.has("frame")) {
				if (batch.length === 0)
					yield* Effect.race(
						// Whole ms, as the clock reads: a part of one would wake before the turn.
						Effect.sleep(Math.ceil(wakeAt(link, turn, interval) - now)),
						Queue.take(kicks),
					);
				Queue.offerUnsafe(kicks, undefined);
			}
			return batch;
		});
		return {
			kind,
			deliver: (message, paintedAt?: number) => {
				const now = clock.currentTimeMillisUnsafe();
				if (message._tag === "frame") {
					offers = offer(offers, now, interval);
					stats.painted(message.seq, paintedAt, now);
					landedAt = now;
				}
				slots.set(message._tag, message);
				Queue.offerUnsafe(kicks, undefined);
			},
			down: Stream.fromQueue(kicks).pipe(
				Stream.mapEffect(() => take),
				Stream.merge(
					Stream.tick(STATS_EVERY).pipe(
						Stream.map(() =>
							stats.report(clock.currentTimeMillisUnsafe(), {
								...measure(link, interval),
								...video.report(),
							}),
						),
					),
				),
				Stream.flattenIterable,
			),
			tally: () => {
				const read = { kind, offered: offers.count, taken };
				offers = { ...offers, count: 0 };
				taken = 0;
				return read;
			},
			ack: (seq) => {
				const now = clock.currentTimeMillisUnsafe();
				link = acked(expire(link, now, video.restart), seq, now);
				stats.acked(seq, now);
				Queue.offerUnsafe(kicks, undefined);
			},
			drawn: (seq, heldMs) =>
				stats.drawn(
					seq,
					heldMs,
					clock.currentTimeMillisUnsafe(),
					link.roundTrip?.ms,
				),
			wantStats: (on) => stats.want(on),
			decodes: (codecs) => {
				stats.decodes(codecs);
				video.decodes(codecs);
			},
			keyframe: () => video.asked(clock.currentTimeMillisUnsafe()),
		} satisfies ViewerSlots;
	});
