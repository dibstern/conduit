// One viewer's side of a tab's stream: a slot per message tag, so whatever the
// viewer has not taken yet is replaced by the newest of its tag. A viewer that
// stops reading holds one frame, never a backlog, and never slows the others.
// A frame goes only once the viewer has shown the last, since a socket takes
// frames faster than a slow link carries them, and they would queue on the way.

import { Clock, Effect, Queue, Stream } from "effect";
import type {
	BrowserStreamDown,
	BrowserViewerKind,
} from "../../../contracts/browser.js";
import {
	BROWSER_STREAM_MAX_FPS,
	BROWSER_THUMBNAIL_FPS,
} from "../../../contracts/page-constants.js";

/** Since a viewer's last tally: the frames it could have taken, and took. */
export interface ViewerTally {
	readonly kind: BrowserViewerKind;
	// Frames handed to it at least a frame interval apart, so a burst is one.
	readonly offered: number;
	readonly taken: number;
}

export interface ViewerSlots {
	readonly kind: BrowserViewerKind;
	/** Replaces the viewer's untaken message of the same tag. */
	readonly deliver: (message: BrowserStreamDown) => void;
	/** The untaken messages in tag order, frames no faster than the kind allows. */
	readonly down: Stream.Stream<BrowserStreamDown>;
	/** Reads and resets the viewer's tally. */
	readonly tally: () => ViewerTally;
	/** The viewer has the last frame, so the next may go. */
	readonly shown: () => void;
}

const framesPerSecond = (kind: BrowserViewerKind) =>
	kind === "thumbnail" ? BROWSER_THUMBNAIL_FPS : BROWSER_STREAM_MAX_FPS;

export const makeViewerSlots = (kind: BrowserViewerKind) =>
	Effect.gen(function* () {
		const slots = new Map<BrowserStreamDown["_tag"], BrowserStreamDown>();
		const kicks = yield* Queue.sliding<void>(1);
		let nextFrameAt = 0;
		const clock = yield* Clock.Clock;
		let nextOfferAt = 0;
		let tallied = { offered: 0, taken: 0 };
		// What nextFrameAt becomes once the viewer has shown the last frame; it
		// is infinite until then.
		let nextFrameAtShown = 0;
		// A frame waits out the viewer's interval and for the viewer to show the
		// last, and the newest one then goes; every other tag goes at once.
		const take = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const batch = [...slots.values()].filter(
				(message) => message._tag !== "frame" || now >= nextFrameAt,
			);
			for (const message of batch) slots.delete(message._tag);
			if (slots.has("frame")) {
				if (batch.length === 0)
					yield* Effect.race(
						Effect.sleep(nextFrameAt - now),
						Queue.take(kicks),
					);
				Queue.offerUnsafe(kicks, undefined);
			}
			if (batch.some((message) => message._tag === "frame")) {
				nextFrameAtShown = now + 1000 / framesPerSecond(kind);
				nextFrameAt = Number.POSITIVE_INFINITY;
				tallied = { ...tallied, taken: tallied.taken + 1 };
			}
			return batch;
		});
		return {
			kind,
			deliver: (message) => {
				const now = clock.currentTimeMillisUnsafe();
				if (message._tag === "frame" && now >= nextOfferAt) {
					// Chances keep their beat, so frames arriving off it still count
					// at the viewer's rate; a gap starts a new beat and banks none.
					const interval = 1000 / framesPerSecond(kind);
					nextOfferAt =
						(now < nextOfferAt + interval ? nextOfferAt : now) + interval;
					tallied = { ...tallied, offered: tallied.offered + 1 };
				}
				slots.set(message._tag, message);
				Queue.offerUnsafe(kicks, undefined);
			},
			down: Stream.fromQueue(kicks).pipe(
				Stream.mapEffect(() => take),
				Stream.flattenIterable,
			),
			tally: () => {
				const read = tallied;
				tallied = { offered: 0, taken: 0 };
				return { kind, ...read };
			},
			shown: () => {
				nextFrameAt = nextFrameAtShown;
				Queue.offerUnsafe(kicks, undefined);
			},
		} satisfies ViewerSlots;
	});
