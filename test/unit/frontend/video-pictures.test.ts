// How a phone's H.264 decode could go wrong:
// - a delta before any keyframe reaches the decoder, which rejects it;
// - a frame's picture goes to another frame, or out of order;
// - a frame the decoder skipped never settles, and the frames after it wait forever;
// - a decoder error leaves frames unsettled, asks for no keyframe, or the next delta goes to a dead decoder;
// - closing the viewer asks for a keyframe it will never show;
// - a VideoFrame stays open and starves the decoder's pool;
// - closing the viewer leaves frames unsettled.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { videoPictures } from "../../../src/lib/frontend/utils/video-pictures.js";

class FakeDecoder {
	static made: FakeDecoder[] = [];
	state: CodecState = "unconfigured";
	readonly chunks: EncodedVideoChunkInit[] = [];
	constructor(readonly init: VideoDecoderInit) {
		FakeDecoder.made.push(this);
	}
	configure() {
		this.state = "configured";
	}
	decode(chunk: EncodedVideoChunkInit) {
		if (this.state !== "configured") throw new Error("InvalidStateError");
		this.chunks.push(chunk);
	}
	close() {
		this.state = "closed";
	}
	/** The decoder hands out frame `timestamp`. */
	emit(timestamp: number) {
		const frame = { timestamp, close: vi.fn() };
		this.init.output(frame as unknown as VideoFrame);
		return frame;
	}
	/** The decoder fails, which closes it. */
	fail() {
		this.state = "closed";
		this.init.error(new DOMException("bad unit"));
	}
}

beforeEach(() => {
	FakeDecoder.made = [];
	needKey.mockClear();
	vi.stubGlobal("VideoDecoder", FakeDecoder);
	vi.stubGlobal(
		"EncodedVideoChunk",
		class {
			constructor(init: EncodedVideoChunkInit) {
				Object.assign(this, init);
			}
		},
	);
	vi.stubGlobal("createImageBitmap", async (frame: VideoFrame) => ({
		of: frame.timestamp,
		close: vi.fn(),
	}));
});
afterEach(() => vi.unstubAllGlobals());

const BYTES = new Uint8Array([0, 0, 0, 1]);
const needKey = vi.fn();
const decoder = () => {
	const made = FakeDecoder.made.at(-1);
	if (made === undefined) throw new Error("no decoder");
	return made;
};

describe("videoPictures", () => {
	it("decodes nothing before a keyframe, never hands the delta to a decoder, and asks for a keyframe", async () => {
		const video = videoPictures(needKey);
		await expect(video.decode(1, BYTES, false)).resolves.toBeUndefined();
		expect(FakeDecoder.made).toHaveLength(0);
		expect(needKey).toHaveBeenCalledOnce();
	});

	it("answers each frame with its own picture, in order, and closes each video frame", async () => {
		const video = videoPictures(needKey);
		const first = video.decode(1, BYTES, true);
		const second = video.decode(2, BYTES, false);
		expect(
			decoder().chunks.map(({ type, timestamp }) => [type, timestamp]),
		).toEqual([
			["key", 1],
			["delta", 2],
		]);
		const frames = [decoder().emit(1), decoder().emit(2)];
		await expect(first).resolves.toMatchObject({ of: 1 });
		await expect(second).resolves.toMatchObject({ of: 2 });
		for (const frame of frames) expect(frame.close).toHaveBeenCalled();
	});

	it("settles a frame the decoder skipped with nothing", async () => {
		const video = videoPictures(needKey);
		const skipped = video.decode(1, BYTES, true);
		const shown = video.decode(2, BYTES, false);
		decoder().emit(2);
		await expect(skipped).resolves.toBeUndefined();
		await expect(shown).resolves.toMatchObject({ of: 2 });
	});

	it("closes a picture nobody waits for", async () => {
		const closed = new Promise<void>((done) =>
			vi.stubGlobal("createImageBitmap", async () => ({ close: done })),
		);
		const video = videoPictures(needKey);
		void video.decode(1, BYTES, true);
		decoder().emit(9);
		await closed;
	});

	it("after a decoder error, settles what waited, asks for a keyframe and waits for it on a new decoder", async () => {
		const video = videoPictures(needKey);
		const waiting = video.decode(1, BYTES, true);
		expect(needKey).not.toHaveBeenCalled();
		decoder().fail();
		await expect(waiting).resolves.toBeUndefined();
		expect(needKey).toHaveBeenCalledOnce();
		await expect(video.decode(2, BYTES, false)).resolves.toBeUndefined();
		expect(FakeDecoder.made).toHaveLength(1);
		void video.decode(3, BYTES, true);
		expect(FakeDecoder.made).toHaveLength(2);
	});

	it("settles a frame the decoder refused with nothing, and starts over on a keyframe", async () => {
		const video = videoPictures(needKey);
		void video.decode(1, BYTES, true);
		decoder().state = "closed";
		await expect(video.decode(2, BYTES, false)).resolves.toBeUndefined();
		expect(needKey).toHaveBeenCalledOnce();
		await expect(video.decode(3, BYTES, false)).resolves.toBeUndefined();
		void video.decode(4, BYTES, true);
		expect(FakeDecoder.made).toHaveLength(2);
	});

	it("closing settles what waited and closes the decoder", async () => {
		const video = videoPictures(needKey);
		const waiting = video.decode(1, BYTES, true);
		const opened = decoder();
		video.close();
		await expect(waiting).resolves.toBeUndefined();
		expect(opened.state).toBe("closed");
		expect(needKey).not.toHaveBeenCalled();
	});
});
