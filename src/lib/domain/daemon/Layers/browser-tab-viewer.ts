// One viewer's side of a tab's stream: a slot per message tag, so whatever the
// viewer has not taken yet is replaced by the newest of its tag. A viewer that
// stops reading holds one frame, never a backlog, and never slows the others.
// Frames on the way are capped by what the link carries, since a socket takes
// frames faster than a slow link does and they would queue on the way. The
// viewer acks each probe and frame it gets; a probe sent just ahead of a frame
// times the frame's crossing as the gap between their acks. A link that carries
// frames within a frame interval gets several on the way, any other gets one.

import { Clock, Effect, Queue, Stream } from "effect";
import type {
	BrowserFrame,
	BrowserStreamDown,
	BrowserViewerKind,
} from "../../../contracts/browser.js";
import {
	BROWSER_STREAM_MAX_FPS,
	BROWSER_THUMBNAIL_FPS,
} from "../../../contracts/page-constants.js";
import { StreamStats } from "./browser-tab-stats.js";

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
}

const STATS_EVERY = "1 second";

const QUICK_LINK_FRAMES = 6;
const QUICK_CROSSING_MS = 1000 / BROWSER_STREAM_MAX_FPS;
// One odd crossing is noise; this many in a row change the link's standing.
const CROSSINGS_TO_SWITCH = 2;
// An ack this late means the link lost what is on the way.
const ACK_TIMEOUT_MS = 1000;

const framesPerSecond = (kind: BrowserViewerKind) =>
	kind === "thumbnail" ? BROWSER_THUMBNAIL_FPS : BROWSER_STREAM_MAX_FPS;

/** What a viewer's link has on the way, and how quickly it carries frames. */
interface Link {
	// Probes and frames sent and not yet acked, oldest first.
	readonly unacked: ReadonlyArray<{
		readonly seq: number;
		readonly probe: boolean;
		readonly sentAt: number;
	}>;
	readonly quick: boolean;
	// Crossings in a row that disagree with `quick`.
	readonly contrary: number;
	// The frame being timed, and when its probe's ack came.
	readonly timing:
		| { readonly seq: number; readonly probeAckedAt: number | undefined }
		| undefined;
}

const UNTRIED: Link = {
	unacked: [],
	quick: false,
	contrary: 0,
	timing: undefined,
};

/** An ack ACK_TIMEOUT_MS late means the link lost what is on the way, so it starts over. */
const expire = (link: Link, now: number): Link =>
	now < (link.unacked[0]?.sentAt ?? now) + ACK_TIMEOUT_MS ? link : UNTRIED;

/** How many more frames may go on the way. */
const room = (link: Link) =>
	(link.quick ? QUICK_LINK_FRAMES : 1) -
	link.unacked.filter((sent) => !sent.probe).length;

/** When a waiting frame may go: after `nextFrameAt`, once there is room or the oldest on the way is given up on. */
const wakeAt = (link: Link, nextFrameAt: number) =>
	Math.max(
		nextFrameAt,
		room(link) > 0 ? 0 : (link.unacked[0]?.sentAt ?? 0) + ACK_TIMEOUT_MS,
	);

/** Sends `frame`, led by a probe that times it when no other frame is being timed. */
const send = (link: Link, frame: BrowserFrame, now: number) => {
	const sent = { seq: frame.seq, probe: false, sentAt: now };
	if (link.timing !== undefined)
		return {
			link: { ...link, unacked: [...link.unacked, sent] },
			messages: [frame],
		};
	return {
		link: {
			...link,
			unacked: [...link.unacked, { ...sent, probe: true }, sent],
			timing: { seq: frame.seq, probeAckedAt: undefined },
		},
		messages: [{ _tag: "probe", seq: frame.seq } as const, frame],
	};
};

/** A frame took `ms` to cross; this many in a row against the link's standing switch it. */
const crossed = (link: Link, ms: number): Link => {
	const contrary =
		ms <= QUICK_CROSSING_MS === link.quick ? 0 : link.contrary + 1;
	return contrary < CROSSINGS_TO_SWITCH
		? { ...link, contrary }
		: { ...link, quick: !link.quick, contrary: 0 };
};

/** The viewer got `seq` at `now`, and everything sent before it. */
const acked = (link: Link, seq: number, now: number): Link => {
	const index = link.unacked.findIndex((sent) => sent.seq === seq);
	const sent = link.unacked[index];
	if (sent === undefined) return link;
	const unacked = link.unacked.slice(index + 1);
	if (link.timing?.seq !== seq) return { ...link, unacked };
	if (sent.probe)
		return { ...link, unacked, timing: { seq, probeAckedAt: now } };
	return {
		...crossed(link, now - (link.timing.probeAckedAt ?? now)),
		unacked,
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

export const makeViewerSlots = (kind: BrowserViewerKind) =>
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
		// A frame waits out the viewer's interval and for room on the link, and
		// the newest one then goes; every other tag goes at once.
		const take = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			link = expire(link, now);
			const due = now >= nextFrameAt && room(link) > 0;
			const batch: BrowserStreamDown[] = [];
			for (const message of slots.values()) {
				if (message._tag !== "frame") batch.push(message);
				else if (due) {
					const sent = send(link, message, now);
					link = sent.link;
					batch.push(...sent.messages);
					stats.sent(sent.messages, now);
					nextFrameAt = now + interval;
					taken += 1;
				} else continue;
				slots.delete(message._tag);
			}
			if (slots.has("frame")) {
				if (batch.length === 0)
					yield* Effect.race(
						Effect.sleep(wakeAt(link, nextFrameAt) - now),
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
						Stream.map(() => stats.report(clock.currentTimeMillisUnsafe())),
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
				stats.drawn(seq, heldMs, clock.currentTimeMillisUnsafe()),
			wantStats: (on) => stats.want(on),
		} satisfies ViewerSlots;
	});
