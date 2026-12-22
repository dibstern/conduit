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
	/** The untaken messages in tag order, frames no faster than the kind and the link allow, and stream stats once a second while asked for. */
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
}

const STATS_EVERY = "1 second";

// One odd crossing is noise, so the link's rate is the slower of its last this many.
const CROSSINGS_TO_TRUST = 2;
// The shortest round trip stands this long unless a shorter one comes, so a route that lengthens shows.
const ROUND_TRIP_KEEP_MS = 10_000;
// An ack this late means the link lost what is on the way.
const ACK_TIMEOUT_MS = 1000;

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
	}>;
	// The last crossings' rates in bytes per ms, newest first.
	readonly rates: readonly number[];
	// The shortest round trip lately, and when it came.
	readonly roundTrip: { readonly ms: number; readonly at: number } | undefined;
	// The frame being timed, and when its probe's ack came.
	readonly timing:
		| { readonly seq: number; readonly probeAckedAt: number | undefined }
		| undefined;
}

const UNTRIED: Link = {
	unacked: [],
	rates: [],
	roundTrip: undefined,
	timing: undefined,
};

/** An ack ACK_TIMEOUT_MS late means the link lost what is on the way, so it starts over. */
const expire = (link: Link, now: number): Link =>
	now < (link.unacked[0]?.sentAt ?? now) + ACK_TIMEOUT_MS ? link : UNTRIED;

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

/** When a waiting frame may go: after `nextFrameAt`, once there is room or the oldest on the way is given up on. */
const wakeAt = (link: Link, nextFrameAt: number, interval: number) =>
	Math.max(
		nextFrameAt,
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
			timing: { seq: frame.seq, probeAckedAt: undefined },
		},
		messages: [{ _tag: "probe", seq: frame.seq } as const, frame],
	};
};

/** A round trip of `ms` at `now` is the link's shortest unless a shorter one came in the last ROUND_TRIP_KEEP_MS. */
const shortest = (kept: Link["roundTrip"], ms: number, now: number) =>
	kept !== undefined && kept.ms < ms && now - kept.at < ROUND_TRIP_KEEP_MS
		? kept
		: { ms, at: now };

/** The viewer got `seq` at `now`, and everything sent before it. */
const acked = (link: Link, seq: number, now: number): Link => {
	const index = link.unacked.findIndex((sent) => sent.seq === seq);
	const sent = link.unacked[index];
	if (sent === undefined) return link;
	const unacked = link.unacked.slice(index + 1);
	if (link.timing?.seq !== seq) return { ...link, unacked };
	if (sent.probe)
		return {
			...link,
			unacked,
			roundTrip: shortest(link.roundTrip, now - sent.sentAt, now),
			timing: { seq, probeAckedAt: now },
		};
	// The frame's bytes crossed between its probe's ack and its own; a gap under a ms reads as one.
	const crossing = Math.max(1, now - (link.timing.probeAckedAt ?? now));
	return {
		...link,
		unacked,
		rates: [sent.bytes / crossing, ...link.rates].slice(0, CROSSINGS_TO_TRUST),
		timing: undefined,
	};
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

// The pacer picks the frame before it is encoded, so every unit encoded goes.
const picture = (video: FrameEncoder | undefined, frame: BrowserFrame) =>
	video !== undefined && frame.tier === "moving"
		? video.encode(frame)
		: Effect.succeed(frame);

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

/** A viewer's slots; with an `encoder`, a full view that decodes H.264 gets its moving frames as video. */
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
		let offers: Offers = { nextAt: 0, count: 0 };
		let taken = 0;
		let link = UNTRIED;
		const stats = new StreamStats();
		// The encoder once the viewer may have video.
		let video: FrameEncoder | undefined;
		// A frame waits out the viewer's interval and for room on the link, and
		// the newest one then goes; every other tag goes at once.
		const take = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			link = expire(link, now);
			const due = now >= nextFrameAt && hasRoom(link, interval);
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
				const encoded = yield* picture(video, message);
				const sentAt = yield* Clock.currentTimeMillis;
				const sent = send(link, encoded, sentAt);
				link = sent.link;
				batch.push(...sent.messages);
				stats.sent(sent.messages, sentAt);
				nextFrameAt = sentAt + interval;
				taken += 1;
			}
			if (slots.has("frame")) {
				if (batch.length === 0)
					yield* Effect.race(
						Effect.sleep(wakeAt(link, nextFrameAt, interval) - now),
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
				}
				slots.set(message._tag, message);
				Queue.offerUnsafe(kicks, undefined);
			},
			down: Stream.fromQueue(kicks).pipe(
				Stream.mapEffect(() => take),
				Stream.merge(
					Stream.tick(STATS_EVERY).pipe(
						Stream.map(() =>
							stats.report(
								clock.currentTimeMillisUnsafe(),
								measure(link, interval),
							),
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
				link = acked(expire(link, now), seq, now);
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
				offerVideo(kind, encoder, codecs, stats, (on) => {
					video = on;
				});
			},
		} satisfies ViewerSlots;
	});
