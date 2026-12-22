// The video encoder can fail by: offering video on a machine with no ffmpeg,
// or one without libx264; reading FLV wrong, as when a tag split across chunks
// is lost or handed over early, a script tag is taken for video, a keyframe
// goes without the SPS and PPS a decoder needs, or a delta frame carries them;
// holding a frame for good when ffmpeg dies or stalls, rather than sending it
// as its JPEG; or reusing one ffmpeg across epochs, so a new page starts on a
// delta frame; or restarting ffmpeg for every small change in the bitrate
// cap, or not when the cap halves or a keyframe is asked for. Real ffmpeg's
// output is checked in browser-tab-stream.test.ts.

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import type { BrowserFrame } from "../../../../src/lib/contracts/browser.js";
import {
	flvReader,
	makeFrameEncoder,
	videoUnavailable,
} from "../../../../src/lib/domain/daemon/Layers/browser-tab-video.js";

const u32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];

/** An FLV tag of `type` around `body`, with the back-pointer after it. */
const tag = (type: number, body: readonly number[]) =>
	Buffer.from([
		type,
		...u32(body.length).slice(1),
		0,
		0,
		0,
		0,
		0,
		0,
		0,
		...body,
		...u32(11 + body.length),
	]);

const SPS = [0x67, 1, 2];
const PPS = [0x68, 3];
const IDR = [0x65, 4, 5];
const DELTA = [0x41, 6];
const START = [0, 0, 0, 1];

// The file header and the first back-pointer, an avcC record, then a keyframe and a delta frame.
const FLV = Buffer.concat([
	Buffer.from([0x46, 0x4c, 0x56, 1, 1, 0, 0, 0, 9, 0, 0, 0, 0]),
	tag(18, [2, 0, 10]),
	tag(9, [
		0x17,
		0,
		0,
		0,
		0,
		1,
		0x42,
		0,
		0x1f,
		0xff,
		0xe1,
		0,
		SPS.length,
		...SPS,
		1,
		0,
		PPS.length,
		...PPS,
	]),
	tag(9, [0x17, 1, 0, 0, 0, ...u32(IDR.length), ...IDR]),
	tag(9, [0x27, 1, 0, 0, 0, ...u32(DELTA.length), ...DELTA]),
]);

const KEY_UNIT = {
	data: Buffer.from([...START, ...SPS, ...START, ...PPS, ...START, ...IDR]),
	key: true,
};
const DELTA_UNIT = { data: Buffer.from([...START, ...DELTA]), key: false };

describe("flv reader", () => {
	it("hands over each unit whole, however the bytes arrive", () => {
		for (const size of [1, 7, FLV.length]) {
			const units: unknown[] = [];
			const read = flvReader((unit) => units.push(unit));
			for (let at = 0; at < FLV.length; at += size)
				read(FLV.subarray(at, at + size));
			expect(units).toEqual([KEY_UNIT, DELTA_UNIT]);
		}
	});
});

const frame = (epoch: number): BrowserFrame => ({
	_tag: "frame",
	seq: 1,
	width: 801,
	height: 600,
	zoom: 1,
	scrollX: 0,
	scrollY: 0,
	epoch,
	tier: "moving",
	codec: "jpeg",
	key: true,
	data: new Uint8Array([0xff, 0xd8]),
});

const path = process.env["PATH"];
afterEach(() => {
	process.env["PATH"] = path;
});

/** Puts an `ffmpeg` running `script` alone on PATH, and returns its folder. */
const fakeFfmpeg = (script: string) => {
	const dir = mkdtempSync(join(tmpdir(), "fake-ffmpeg-"));
	writeFileSync(join(dir, "ffmpeg"), `#!/bin/sh\n${script}\n`);
	chmodSync(join(dir, "ffmpeg"), 0o755);
	process.env["PATH"] = dir;
	return dir;
};

describe("video unavailable", () => {
	it("says why a machine can't encode, and nothing when it can", async () => {
		process.env["PATH"] = mkdtempSync(join(tmpdir(), "no-ffmpeg-"));
		expect(await videoUnavailable()).toMatch(/^ffmpeg did not run/);
		fakeFfmpeg("echo ' V....D libx265'");
		expect(await videoUnavailable()).toBe("ffmpeg has no libx264");
		fakeFfmpeg("echo ' V....D libx264              libx264 H.264'");
		expect(await videoUnavailable()).toBeUndefined();
	});
});

describe("frame encoder", () => {
	it.effect(
		"sends each frame as its unit, and starts a new ffmpeg each epoch",
		() =>
			Effect.gen(function* () {
				const dir = fakeFfmpeg(
					`echo started >> "$0.starts"\n/bin/cat ${JSON.stringify(writeFlv())}\nexec /bin/cat >/dev/null`,
				);
				const encoder = yield* makeFrameEncoder;
				// The fake prints its units at once, so both frames must be waiting.
				const [first, second] = yield* Effect.all(
					[encoder.encode(frame(1)), encoder.encode(frame(1))],
					{ concurrency: "unbounded" },
				);
				const next = yield* encoder.encode(frame(2));
				expect(
					[first, second, next].map(({ codec, key, data }) => ({
						codec,
						key,
						data: Buffer.from(data),
					})),
				).toEqual([
					{ codec: "h264", ...KEY_UNIT },
					{ codec: "h264", ...DELTA_UNIT },
					{ codec: "h264", ...KEY_UNIT },
				]);
				expect(readFileSync(join(dir, "ffmpeg.starts"), "utf8")).toBe(
					"started\nstarted\n",
				);
			}),
	);

	it.effect(
		"starts a new ffmpeg on a keyframe ask, a cap half or twice the running one, or a cap lifted, not on a small change",
		() =>
			Effect.gen(function* () {
				const dir = fakeFfmpeg(
					`echo "$*" >> "$0.starts"\n/bin/cat ${JSON.stringify(writeFlv())}\nexec /bin/cat >/dev/null`,
				);
				const encoder = yield* makeFrameEncoder;
				// The fake prints a keyframe and a delta at once, so a frame for each must be waiting.
				yield* Effect.all(
					[encoder.encode(frame(1), 1000), encoder.encode(frame(1), 800)],
					{ concurrency: "unbounded" },
				);
				yield* encoder.encode(frame(1), 500);
				encoder.keyframe();
				yield* encoder.encode(frame(1), 500);
				expect(encoder.kbps()).toBe(500);
				yield* Effect.all(
					[encoder.encode(frame(1), 1000), encoder.encode(frame(1), 1999)],
					{ concurrency: "unbounded" },
				);
				yield* Effect.all(
					[encoder.encode(frame(1)), encoder.encode(frame(1))],
					{
						concurrency: "unbounded",
					},
				);
				expect(encoder.kbps()).toBeUndefined();
				const caps = readFileSync(join(dir, "ffmpeg.starts"), "utf8")
					.trim()
					.split("\n")
					.map((args) =>
						/ -maxrate (\S+) -bufsize (\S+) /.exec(args)?.slice(1),
					);
				expect(caps).toEqual([
					["1000k", "67k"],
					["500k", "34k"],
					["500k", "34k"],
					["1000k", "67k"],
					undefined,
				]);
			}),
	);

	it.effect("sends the JPEG when ffmpeg dies", () =>
		Effect.gen(function* () {
			fakeFfmpeg("exit 1");
			const encoder = yield* makeFrameEncoder;
			expect(yield* encoder.encode(frame(1))).toEqual(frame(1));
		}),
	);

	it.effect("sends the JPEG when ffmpeg stalls", () =>
		Effect.gen(function* () {
			fakeFfmpeg("exec /bin/cat >/dev/null");
			const encoder = yield* makeFrameEncoder;
			const encoding = yield* Effect.forkChild(encoder.encode(frame(1)));
			yield* TestClock.adjust("1 second");
			expect(yield* Fiber.join(encoding)).toEqual(frame(1));
		}),
	);
});

/** The test's FLV in a file a fake ffmpeg can print. */
function writeFlv() {
	const file = join(mkdtempSync(join(tmpdir(), "flv-")), "out.flv");
	writeFileSync(file, FLV);
	return file;
}
