// A phone's moving pictures as H.264: one ffmpeg per viewer turns each
// screencast JPEG into one access unit as it comes. Each JPEG goes in as its
// own cluster of a live Matroska stream, since ffmpeg's JPEG pipe inputs hold
// a frame until the next one starts, and FLV comes out because it sizes each
// unit, so a unit is whole the moment its bytes arrive. libx264 on every
// platform: VideoToolbox measured a frame behind its input.

import { Duration, Effect, Option, type Scope } from "effect";
import type { BrowserFrame } from "../../../contracts/browser.js";
import {
	makeSubprocessRunner,
	spawnOwnedSubprocess,
} from "../Services/subprocess.js";

// A unit this late means ffmpeg stalled, and the frame goes as its JPEG.
const ENCODE_TIMEOUT = Duration.seconds(1);

interface Unit {
	readonly data: Uint8Array;
	readonly key: boolean;
}

const checked = new Map<string, Promise<string | undefined>>();

/** Why this machine can't encode video, or nothing when it can; asked once per PATH. */
export const videoUnavailable = (): Promise<string | undefined> => {
	const path = process.env["PATH"] ?? "";
	const known = checked.get(path);
	if (known !== undefined) return known;
	const asked = makeSubprocessRunner()(
		"ffmpeg",
		["-hide_banner", "-encoders"],
		{
			timeoutMs: 10_000,
		},
	).then(
		({ stdout, exitCode }) =>
			exitCode !== 0
				? `ffmpeg did not run: exit ${exitCode}`
				: /\blibx264\b/.test(stdout)
					? undefined
					: "ffmpeg has no libx264",
		(error: unknown) => `ffmpeg did not run: ${String(error)}`,
	);
	checked.set(path, asked);
	return asked;
};

// Matroska: an element is its id, its size as a variable-length int, and its body.
const vint = (n: number) => {
	const length = Math.ceil(Math.log2(n + 2) / 7) || 1;
	const bytes = Buffer.alloc(length);
	bytes.writeUIntBE(n, 0, length);
	bytes[0] = (bytes[0] ?? 0) | (1 << (8 - length));
	return bytes;
};

const element = (
	id: string,
	...body: ReadonlyArray<Uint8Array | number | string>
) => {
	const data = Buffer.concat(
		body.map((part) =>
			typeof part === "number"
				? Buffer.from(part.toString(16).padStart(8, "0"), "hex")
				: Buffer.from(part),
		),
	);
	return Buffer.concat([Buffer.from(id, "hex"), vint(data.length), data]);
};

// Millisecond timestamps, one MJPEG track, and a segment of unknown size that a live stream never ends.
const MATROSKA_HEADER = Buffer.concat([
	element(
		"1A45DFA3",
		element("4286", 1),
		element("42F7", 1),
		element("42F2", 4),
		element("42F3", 8),
		element("4282", "matroska"),
		element("4287", 4),
		element("4285", 2),
	),
	Buffer.from("1853806701FFFFFFFFFFFFFF", "hex"),
	element("1549A966", element("2AD7B1", 1_000_000)),
	element(
		"1654AE6B",
		element(
			"AE",
			element("D7", 1),
			element("73C5", 1),
			element("83", 1),
			// 30fps in ns. Without it a cap leaves each frame a few bytes, and a fast scroll freezes.
			element("23E383", 33_333_333),
			element("86", "V_MJPEG"),
		),
	),
]);

// A cluster with one keyframe block on track 1 at the cluster's time.
const cluster = (jpeg: Uint8Array, ms: number) =>
	element(
		"1F43B675",
		element("E7", ms),
		element("A3", Buffer.from([0x81, 0, 0, 0x80]), jpeg),
	);

const START_CODE = Buffer.from([0, 0, 0, 1]);

/** The units in a run of 4-byte-length-prefixed `units`, each led by a start code instead. */
const annexB = (units: Buffer, lengthBytes: number) => {
	const out: Buffer[] = [];
	for (let at = 0; at + lengthBytes <= units.length; ) {
		const size = units.readUIntBE(at, lengthBytes);
		out.push(
			START_CODE,
			units.subarray(at + lengthBytes, at + lengthBytes + size),
		);
		at += lengthBytes + size;
	}
	return Buffer.concat(out);
};

/** The SPS and PPS of an avcC record, which a keyframe carries ahead of it. */
const parameterSets = (avcC: Buffer) => {
	const sps = avcC.readUInt8(5) & 0x1f;
	let at = 6;
	const sets: Buffer[] = [];
	for (const count of [sps, -1]) {
		const n = count < 0 ? avcC.readUInt8(at++) : count;
		for (let i = 0; i < n; i++) {
			const size = avcC.readUInt16BE(at);
			sets.push(START_CODE, avcC.subarray(at + 2, at + 2 + size));
			at += 2 + size;
		}
	}
	return Buffer.concat(sets);
};

/** Reads FLV as it comes, handing each H.264 unit to `unit` once its last byte arrives. */
export const flvReader = (unit: (unit: Unit) => void) => {
	// The file header and the first tag's back-pointer come before any tag.
	let pending = Buffer.alloc(0);
	let skip = 13;
	let sets = Buffer.alloc(0);
	// A video tag: frame type and codec, then 0 for the avcC record or 1 for units.
	const read = (body: Buffer) => {
		const key = body.readUInt8(0) >> 4 === 1;
		const kind = body.readUInt8(1);
		if (kind === 0) sets = parameterSets(body.subarray(5));
		if (kind !== 1) return;
		const units = annexB(body.subarray(5), 4);
		unit({ data: key ? Buffer.concat([sets, units]) : units, key });
	};
	return (chunk: Buffer) => {
		pending = Buffer.concat([pending, chunk]);
		for (;;) {
			if (pending.length < skip + 11) return;
			pending = pending.subarray(skip);
			skip = 0;
			const size = pending.readUIntBE(1, 3);
			if (pending.length < 11 + size + 4) return;
			const video = pending.readUInt8(0) === 9;
			const body = pending.subarray(11, 11 + size);
			pending = pending.subarray(11 + size + 4);
			if (video) read(body);
		}
	};
};

// A capped video's buffer holds two frames at 30 fps, so no frame takes much longer than two intervals to cross.
const BUFFER_SECONDS = 1 / 15;

/** An ffmpeg making `width` by `height` H.264 of the JPEGs written to it, at most `kbps` when given; it starts on a keyframe. */
const startEncoder = (width: number, height: number, kbps?: number) => {
	const { child: ffmpeg, stop } = spawnOwnedSubprocess(
		"ffmpeg",
		[
			"-hide_banner",
			"-loglevel",
			"error",
			"-probesize",
			"32",
			"-analyzeduration",
			"0",
			"-flags",
			"low_delay",
			"-f",
			"matroska",
			"-i",
			"pipe:0",
			"-fps_mode",
			"passthrough",
			"-vf",
			`scale=${width}:${height},format=yuv420p`,
			"-c:v",
			"libx264",
			"-preset",
			"ultrafast",
			"-tune",
			"zerolatency",
			"-profile:v",
			"baseline",
			"-crf",
			"28",
			...(kbps === undefined
				? []
				: [
						"-maxrate",
						`${kbps}k`,
						"-bufsize",
						`${Math.ceil(kbps * BUFFER_SECONDS)}k`,
					]),
			"-bf",
			"0",
			"-g",
			"100000",
			"-f",
			"flv",
			"-flush_packets",
			"1",
			"pipe:1",
		],
		{},
	);
	ffmpeg.stderr.resume();
	// Units come one per JPEG and in order, so each answers the oldest JPEG waiting.
	const waiting: Array<(unit: Unit | undefined) => void> = [];
	const fail = () => {
		for (const done of waiting.splice(0)) done(undefined);
	};
	ffmpeg.stdout.on(
		"data",
		flvReader((unit) => waiting.shift()?.(unit)),
	);
	ffmpeg.on("close", fail);
	ffmpeg.on("error", fail);
	ffmpeg.stdin.on("error", fail);
	ffmpeg.stdin.write(MATROSKA_HEADER);
	const startedAt = Date.now();
	let lastMs = -1;
	return {
		encode: (jpeg: Uint8Array) =>
			new Promise<Unit | undefined>((done) => {
				waiting.push(done);
				// Matroska times must rise, even for two JPEGs in one ms.
				lastMs = Math.max(lastMs + 1, Date.now() - startedAt);
				ffmpeg.stdin.write(cluster(jpeg, lastMs));
			}),
		stop: () => {
			fail();
			// Only an ffmpeg that outlives SIGKILL rejects, and nothing here can do more.
			stop().catch(() => undefined);
		},
	};
};

export interface FrameEncoder {
	/** Why this machine can't encode video, or nothing when it can. */
	readonly unavailable: () => Promise<string | undefined>;
	/** The frame as H.264, or as it came when ffmpeg failed it; `kbps` caps the video's bitrate. */
	readonly encode: (
		frame: BrowserFrame,
		kbps?: number,
	) => Effect.Effect<BrowserFrame>;
	/** The next frame starts a keyframe. */
	readonly keyframe: () => void;
	/** The running video's bitrate cap, if it has one. */
	readonly kbps: () => number | undefined;
}

interface Running {
	readonly shape: string;
	readonly kbps: number | undefined;
	readonly encoder: ReturnType<typeof startEncoder>;
}

/**
 * Whether `running` can't make this `shape` at `kbps`. Only a cap that halves,
 * doubles, comes or goes restarts it, so a wavering link doesn't restart the
 * video and a link that recovers isn't held to its old cap.
 */
const restarts = (
	running: Running | undefined,
	shape: string,
	kbps: number | undefined,
) => {
	if (running?.shape !== shape) return true;
	if (kbps === undefined || running.kbps === undefined)
		return kbps !== running.kbps;
	return kbps <= running.kbps / 2 || kbps >= running.kbps * 2;
};

/**
 * A viewer's encoder, which starts ffmpeg on the first frame and again on a
 * new epoch or size, so each of those starts on a keyframe. It scales every
 * picture to the frame's CSS viewport, so the video's size changes only there.
 * A failed frame stops ffmpeg, and the next starts it afresh, as does a
 * keyframe asked for or a bitrate cap half the running one.
 */
export const makeFrameEncoder = Effect.gen(function* () {
	let running: Running | undefined;
	const stop = () => {
		running?.encoder.stop();
		running = undefined;
	};
	yield* Effect.addFinalizer(() => Effect.sync(stop));
	const encoderFor = (frame: BrowserFrame, kbps: number | undefined) => {
		// H.264 4:2:0 wants even sides.
		const width = frame.width + (frame.width % 2);
		const height = frame.height + (frame.height % 2);
		const shape = `${frame.epoch} ${width}x${height}`;
		if (running === undefined || restarts(running, shape, kbps)) {
			stop();
			running = { shape, kbps, encoder: startEncoder(width, height, kbps) };
		}
		return running.encoder;
	};
	const frameEncoder: FrameEncoder = {
		unavailable: videoUnavailable,
		keyframe: stop,
		kbps: () => running?.kbps,
		encode: (frame, kbps) => {
			const encoder = encoderFor(frame, kbps);
			return Effect.promise(() => encoder.encode(frame.data)).pipe(
				Effect.timeoutOption(ENCODE_TIMEOUT),
				Effect.map((unit): BrowserFrame => {
					const made = Option.getOrUndefined(unit);
					if (made !== undefined)
						return { ...frame, data: made.data, codec: "h264", key: made.key };
					if (running?.encoder === encoder) stop();
					return frame;
				}),
			);
		},
	};
	return frameEncoder;
}) satisfies Effect.Effect<FrameEncoder, never, Scope.Scope>;
