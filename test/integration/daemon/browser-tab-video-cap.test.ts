// A capped video can fail by showing an old picture under a new frame's scroll tag: ffmpeg took a live
// stream with no frame rate for 1000 fps, so a cap left each frame a few bytes, and once a scroll sped up
// the picture froze while its tags moved on (conduit-test-gyl9e.7). This scrolls a page of blocks through
// real ffmpeg under a slow link's cap and checks that each unit decodes to the picture it was made from.
// Writes test-results/gyl9e-7-capped-video/report.json.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import sharp from "sharp";
import { expect, it } from "vitest";
import {
	makeFrameEncoder,
	videoUnavailable,
} from "../../../src/lib/domain/daemon/Layers/browser-tab-video.js";

const REPORTS = join(process.cwd(), "test-results", "gyl9e-7-capped-video");
const WIDTH = 394;
const HEIGHT = 754;
const BLOCK = 16;
// What a slow link of 250 bytes a ms leaves video.
const KBPS = 1600;
// A slow scroll, then a fast one back and forth.
const SCROLLS = [
	...Array.from({ length: 37 }, (_, i) => i * 8),
	...Array.from({ length: 10 }, (_, i) => 288 - i * 20),
	...Array.from({ length: 10 }, (_, i) => 108 + i * 20),
];
// Mean difference a pixel, of 255: compression leaves a few, a picture 8px out of place far more.
const MAX_DIFFERENCE = 12;

/** Dark or light for each block of the page, the same every run. */
const light = (column: number, row: number) =>
	((column * 73_856_093) ^ (row * 19_349_663)) % 7 < 3;

/** The page's gray pixels when scrolled to `scroll`. */
const pixels = (scroll: number) =>
	Buffer.from(
		Array.from({ length: WIDTH * HEIGHT }, (_, i) =>
			light(
				Math.floor((i % WIDTH) / BLOCK),
				Math.floor((Math.floor(i / WIDTH) + scroll) / BLOCK),
			)
				? 235
				: 20,
		),
	);

it.skipIf((await videoUnavailable()) !== undefined)(
	"capped video shows each frame's own picture through a scroll that speeds up and turns",
	async () => {
		const pages = SCROLLS.map(pixels);
		const jpegs = await Promise.all(
			pages.map((page) =>
				sharp(page, { raw: { width: WIDTH, height: HEIGHT, channels: 1 } })
					.jpeg({ quality: 60 })
					.toBuffer(),
			),
		);
		const units = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const encoder = yield* makeFrameEncoder;
					return yield* Effect.forEach(jpegs, (data, i) =>
						encoder
							.encode(
								{
									_tag: "frame",
									seq: i + 1,
									width: WIDTH,
									height: HEIGHT,
									zoom: 1,
									scrollX: 0,
									scrollY: SCROLLS[i] ?? 0,
									epoch: 1,
									tier: "moving",
									codec: "jpeg",
									key: true,
									data,
								},
								KBPS,
							)
							// test-waits-allow real-wait: ffmpeg meters the cap by when each frame comes.
							.pipe(Effect.tap(Effect.sleep("33 millis"))),
					);
				}),
			),
		);
		const decoded = execFileSync(
			"ffmpeg",
			"-v error -f h264 -i - -fps_mode passthrough -pix_fmt gray -f rawvideo -".split(
				" ",
			),
			{
				input: Buffer.concat(units.map((unit) => unit.data)),
				maxBuffer: 1e9,
			},
		);
		const size = WIDTH * HEIGHT;
		const differences = pages.map((page, i) => {
			const picture = decoded.subarray(i * size, (i + 1) * size);
			return (
				page.reduce(
					(sum, gray, at) => sum + Math.abs(gray - (picture[at] ?? 0)),
					0,
				) / size
			);
		});
		mkdirSync(REPORTS, { recursive: true });
		writeFileSync(
			join(REPORTS, "report.json"),
			`${JSON.stringify(
				SCROLLS.map((scroll, i) => ({
					scroll,
					bytes: units[i]?.data.length,
					difference: Math.round((differences[i] ?? 0) * 10) / 10,
				})),
				null,
				2,
			)}\n`,
		);
		expect(units.every((unit) => unit.codec === "h264")).toBe(true);
		expect(Math.max(...differences)).toBeLessThan(MAX_DIFFERENCE);
	},
);
