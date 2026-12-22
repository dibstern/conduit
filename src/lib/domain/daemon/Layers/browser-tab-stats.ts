// A viewer's Stream stats: for each frame it drew, how long it took from
// Chromium's paint to the viewer's screen and where that time went, and when
// Chromium painted, what the viewer's link was measured to carry, which
// codecs the viewer decodes and which it is sent. No clock
// is shared with the viewer: it acks a frame as the frame arrives, so the ack
// less half the link's round trip is when it arrived, and its drawn report says
// how long the frame then waited to be drawn.

import type {
	BrowserCodec,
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
	// Probes on the way, by seq and when they went: a frame's probe shares its seq.
	#probes = new Map<number, number>();
	#drawn: Drawn[] = [];
	#paints: number[] = [];
	// What the viewer said it decodes and why it gets no video; they stay while stats are off.
	#viewer: Pick<BrowserStreamStats, "decodes" | "videoOff"> = {};
	#codec: Pick<BrowserStreamStats, "codec"> = {};

	/** Off forgets everything, so turning stats back on starts clean. */
	want(on: boolean) {
		this.#on = on;
		if (on) return;
		this.#frames.clear();
		this.#probes.clear();
		this.#drawn = [];
		this.#paints = [];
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
			if (message._tag === "frame") this.#codec = { codec: message.codec };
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
		if (this.#probes.delete(seq)) return;
		const timing = this.#frames.get(seq);
		if (timing?.sent !== undefined && timing.ackedAt === undefined)
			this.#frames.set(seq, { ...timing, ackedAt: now });
	}

	/** The viewer drew frame `seq` `heldMs` after it arrived, over a link with `roundTripMs`. */
	drawn(
		seq: number,
		heldMs: number,
		now: number,
		roundTripMs: number | undefined,
	) {
		const timing = this.#frames.get(seq);
		if (timing?.sent === undefined || timing.ackedAt === undefined) return;
		this.#frames.delete(seq);
		const arrivedAt = timing.ackedAt - (roundTripMs ?? 0) / 2;
		this.#drawn.push({
			at: now,
			bytes: timing.sent.bytes,
			page: timing.readyAt - timing.paintedAt,
			wait: timing.sent.at - timing.readyAt,
			link: Math.max(0, arrivedAt - timing.sent.at),
			phone: heldMs,
		});
	}

	decodes(codecs: readonly BrowserCodec[]) {
		this.#viewer = { ...this.#viewer, decodes: codecs };
	}

	videoOff(reason: string) {
		this.#viewer = { ...this.#viewer, videoOff: reason };
	}

	/** What changed since the last report, with what the `viewer` link was measured to carry and the viewer decodes, or nothing while stats are off. */
	report(
		now: number,
		viewer: Pick<
			BrowserStreamStats,
			"roundTripMs" | "bytesPerMs" | "budgetBytes" | "videoKbps" | "keyframes"
		>,
	): readonly BrowserStreamStats[] {
		if (!this.#on) return [];
		this.#forget(now - FORGET_MS);
		const stats: BrowserStreamStats = {
			_tag: "stats",
			drawn: this.#drawn,
			paints: this.#paints,
			onTheWay: [...this.#frames.values()].filter(
				({ sent, ackedAt }) => sent !== undefined && ackedAt === undefined,
			).length,
			...viewer,
			...this.#viewer,
			...this.#codec,
		};
		this.#drawn = [];
		this.#paints = [];
		return [stats];
	}

	#forget(before: number) {
		for (const [seq, { readyAt }] of this.#frames)
			if (readyAt < before) this.#frames.delete(seq);
		for (const [seq, sentAt] of this.#probes)
			if (sentAt < before) this.#probes.delete(seq);
	}
}
