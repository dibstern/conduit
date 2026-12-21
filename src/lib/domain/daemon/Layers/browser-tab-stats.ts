// A viewer's Stream stats: for each frame it drew, how long it took from
// Chromium's paint to the viewer's screen and where that time went, and when
// Chromium painted. No clock is shared with the viewer: it acks a frame
// as the frame arrives, so the ack less half a round trip is when it arrived,
// and its drawn report says how long the frame then waited to be drawn.

import type {
	BrowserStreamDown,
	BrowserStreamStats,
} from "../../../contracts/browser.js";

// A frame not drawn this long after it was ready never will be.
const FORGET_MS = 5_000;

interface Timing {
	readonly paintedAt: number;
	readonly readyAt: number;
	readonly sent?: { readonly at: number; readonly bytes: number };
	readonly ackedAt?: number;
}

type Drawn = BrowserStreamStats["drawn"][number];

export class StreamStats {
	#on = false;
	#frames = new Map<number, Timing>();
	// Probes on the way, by seq: a probe's ack is the link's round trip.
	#probes = new Map<number, number>();
	#drawn: Drawn[] = [];
	#paints: number[] = [];
	// The shortest round trip since the last report: the link with nothing queued on it.
	#roundTrip: number | undefined;
	#fastest: number | undefined;

	/** Off forgets everything, so turning stats back on starts clean. */
	want(on: boolean) {
		this.#on = on;
		if (on) return;
		this.#frames.clear();
		this.#probes.clear();
		this.#drawn = [];
		this.#paints = [];
		this.#roundTrip = undefined;
		this.#fastest = undefined;
	}

	/** The tab's frame `seq`, painted at `paintedAt`, is ready to send. */
	painted(seq: number, paintedAt: number | undefined, now: number) {
		if (!this.#on || paintedAt === undefined) return;
		this.#paints.push(paintedAt);
		this.#frames.set(seq, { paintedAt, readyAt: now });
	}

	sent(messages: readonly BrowserStreamDown[], now: number) {
		if (!this.#on) return;
		for (const message of messages) {
			if (message._tag === "probe") this.#probes.set(message.seq, now);
			const timing =
				message._tag === "frame" ? this.#frames.get(message.seq) : undefined;
			if (message._tag === "frame" && timing !== undefined)
				this.#frames.set(message.seq, {
					...timing,
					sent: { at: now, bytes: message.data.length },
				});
		}
	}

	// A frame's probe goes just ahead of it under the same seq, so its ack comes first.
	acked(seq: number, now: number) {
		const probeSentAt = this.#probes.get(seq);
		if (probeSentAt !== undefined) return this.#tripped(seq, now - probeSentAt);
		const timing = this.#frames.get(seq);
		if (timing?.sent !== undefined && timing.ackedAt === undefined)
			this.#frames.set(seq, { ...timing, ackedAt: now });
	}

	#tripped(seq: number, trip: number) {
		this.#probes.delete(seq);
		this.#fastest = Math.min(this.#fastest ?? trip, trip);
		this.#roundTrip = Math.min(this.#roundTrip ?? trip, trip);
	}

	/** The viewer drew frame `seq` `heldMs` after it arrived. */
	drawn(seq: number, heldMs: number, now: number) {
		const timing = this.#frames.get(seq);
		if (timing?.sent === undefined || timing.ackedAt === undefined) return;
		this.#frames.delete(seq);
		const arrivedAt = timing.ackedAt - (this.#roundTrip ?? 0) / 2;
		this.#drawn.push({
			at: now,
			bytes: timing.sent.bytes,
			page: timing.readyAt - timing.paintedAt,
			wait: timing.sent.at - timing.readyAt,
			link: Math.max(0, arrivedAt - timing.sent.at),
			phone: heldMs,
		});
	}

	/** What changed since the last report, or nothing while stats are off. */
	report(now: number): readonly BrowserStreamStats[] {
		if (!this.#on) return [];
		this.#forget(now - FORGET_MS);
		const stats: BrowserStreamStats = {
			_tag: "stats",
			drawn: this.#drawn,
			paints: this.#paints,
			onTheWay: [...this.#frames.values()].filter(
				({ sent, ackedAt }) => sent !== undefined && ackedAt === undefined,
			).length,
			...(this.#roundTrip === undefined
				? {}
				: { roundTripMs: this.#roundTrip }),
		};
		this.#drawn = [];
		this.#paints = [];
		// The next report's round trip starts from this one's fastest, so a link that slows shows it.
		this.#roundTrip = this.#fastest ?? this.#roundTrip;
		this.#fastest = undefined;
		return [stats];
	}

	#forget(before: number) {
		for (const [seq, { readyAt }] of this.#frames)
			if (readyAt < before) this.#frames.delete(seq);
		for (const [seq, sentAt] of this.#probes)
			if (sentAt < before) this.#probes.delete(seq);
	}
}
