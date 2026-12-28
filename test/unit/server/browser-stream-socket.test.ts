// Wheels waiting for the page can merge wrongly by: staying apart, so a pan's
// steps queue faster than the page takes them; losing or doubling distance;
// scrolling at a stale point; merging across a modifier change, so a scroll
// becomes a zoom; merging across other input, so a click lands at another
// scroll; or dropping, doubling or reordering the input between them. Sending
// can fail by: sending a frame as text or anything else as bytes, so the viewer
// reads neither; or keeping a viewer megabytes behind instead of cutting it off.

import { it as effectIt } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
	type BrowserFrame,
	decodeBrowserPicture,
} from "../../../src/lib/contracts/browser.js";
import { BROWSER_STREAM_MAX_BUFFERED_BYTES } from "../../../src/lib/contracts/page-constants.js";
import {
	mergeWheels,
	send,
} from "../../../src/lib/server/browser-stream-socket.js";

const NONE = { alt: false, ctrl: false, meta: false, shift: false };
const wheel = (x: number, deltaY: number, modifiers = NONE) =>
	({ _tag: "wheel", x, y: 10, deltaX: 1, deltaY, modifiers }) as const;
const click = {
	_tag: "pointer",
	kind: "down",
	x: 5,
	y: 5,
	button: "left",
	clickCount: 1,
	modifiers: NONE,
} as const;
const copy = { _tag: "copy" } as const;

describe("mergeWheels", () => {
	it("sends wheels that waited back to back as one, at the latest point, with their whole distance", () => {
		expect(mergeWheels([wheel(1, 4), wheel(2, -1), wheel(3, 6)])).toEqual([
			{ ...wheel(3, 9), deltaX: 3 },
		]);
	});

	it("sends a lone wheel as it came", () => {
		expect(mergeWheels([wheel(1, 4)])).toEqual([wheel(1, 4)]);
	});

	it("keeps wheels apart when their modifiers differ", () => {
		const zoom = wheel(2, 5, { ...NONE, ctrl: true });
		expect(mergeWheels([wheel(1, 4), zoom])).toEqual([wheel(1, 4), zoom]);
	});

	it("keeps wheels either side of other input apart, in order", () => {
		expect(
			mergeWheels([wheel(1, 4), click, wheel(2, 3), wheel(3, 3), copy, copy]),
		).toEqual([wheel(1, 4), click, { ...wheel(3, 6), deltaX: 2 }, copy, copy]);
	});
});

describe("send", () => {
	const frame: BrowserFrame = {
		_tag: "frame",
		seq: 3,
		width: 390,
		height: 844,
		zoom: 1,
		scrollX: 0,
		scrollY: 1200,
		epoch: 2,
		tier: "moving",
		codec: "jpeg",
		key: true,
		data: new Uint8Array([255, 216, 255]),
	};
	const socket = (bufferedAmount: number) => {
		const sent: Array<string | Uint8Array> = [];
		return {
			sent,
			ws: {
				send: (data: string | Uint8Array) => {
					sent.push(data);
				},
				bufferedAmount,
			},
		};
	};

	effectIt.effect("sends frames as bytes and everything else as JSON", () =>
		Effect.gen(function* () {
			const { sent, ws } = socket(0);
			yield* send(ws, frame);
			yield* send(ws, { _tag: "probe", seq: 3 });
			const [bytes, probe] = sent;
			expect(bytes).toBeInstanceOf(Uint8Array);
			expect(
				Option.getOrThrow(
					decodeBrowserPicture(
						bytes instanceof Uint8Array ? bytes : new Uint8Array(),
					),
				),
			).toEqual(frame);
			expect(probe).toBe(JSON.stringify({ _tag: "probe", seq: 3 }));
		}),
	);

	effectIt.effect(
		"cuts off a viewer with more than 8MB waiting, so it redials",
		() =>
			Effect.gen(function* () {
				yield* send(socket(BROWSER_STREAM_MAX_BUFFERED_BYTES).ws, frame);
				const refused = yield* Effect.flip(
					send(socket(BROWSER_STREAM_MAX_BUFFERED_BYTES + 1).ws, frame),
				);
				expect(refused).toMatchObject({ code: 1013 });
			}),
	);
});
