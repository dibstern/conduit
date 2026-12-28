// A browser tab's H.264 frames, decoded in the order they came. Each unit
// builds on the one before, so every one must reach the decoder; before a
// keyframe, or after the decoder failed, there is nothing to build on: a
// frame decodes to nothing, which leaves the last picture showing, and the
// tab is asked for a keyframe so the picture moves again.

const H264_BASELINE = { codec: "avc1.42E01F", optimizeForLatency: true };

interface Waiting {
	readonly seq: number;
	readonly done: (picture: ImageBitmap | undefined) => void;
}

/** The frame waiting for picture `seq`; older ones the decoder skipped get nothing. */
const takeWaiting = (waiting: Waiting[], seq: number) => {
	let next = waiting.shift();
	while (next !== undefined && next.seq < seq) {
		next.done(undefined);
		next = waiting.shift();
	}
	if (next === undefined || next.seq === seq) return next;
	waiting.unshift(next);
	return undefined;
};

/** Hands `frame` to `next` as a bitmap; a decoder keeps few frames, so each is closed once it is one. */
const showFrame = (frame: VideoFrame, next: Waiting | undefined) =>
	void createImageBitmap(frame)
		.then(
			(picture) => (next ? next.done(picture) : picture.close()),
			() => next?.done(undefined),
		)
		.finally(() => frame.close());

export const videoPictures = (needKey: () => void) => {
	let decoder: VideoDecoder | undefined;
	// Frames handed to the decoder, oldest first; the decoder answers in that order and may skip one.
	const waiting: Waiting[] = [];
	const fail = () => {
		decoder = undefined;
		for (const { done } of waiting.splice(0)) done(undefined);
	};
	const show = (frame: VideoFrame) =>
		showFrame(frame, takeWaiting(waiting, frame.timestamp));
	const shut = () => {
		if (decoder?.state === "configured") decoder.close();
		fail();
	};
	// A failed decoder asks at once, so the picture moves again without waiting for the next delta.
	const failed = () => {
		shut();
		needKey();
	};
	const open = () => {
		const opened = new VideoDecoder({ output: show, error: failed });
		opened.configure(H264_BASELINE);
		return opened;
	};
	return {
		/** Frame `seq`'s picture, or nothing when it can't be decoded. */
		decode: (seq: number, data: Uint8Array, key: boolean) =>
			new Promise<ImageBitmap | undefined>((done) => {
				if (decoder === undefined && !key) {
					needKey();
					return done(undefined);
				}
				decoder ??= open();
				waiting.push({ seq, done });
				try {
					decoder.decode(
						new EncodedVideoChunk({
							type: key ? "key" : "delta",
							timestamp: seq,
							data,
						}),
					);
				} catch {
					failed();
				}
			}),
		close: shut,
	};
};
