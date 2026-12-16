// Wheels waiting for the page can merge wrongly by: staying apart, so a pan's
// steps queue faster than the page takes them; losing or doubling distance;
// scrolling at a stale point; merging across a modifier change, so a scroll
// becomes a zoom; merging across other input, so a click lands at another
// scroll; or dropping, doubling or reordering the input between them.

import { describe, expect, it } from "vitest";
import { mergeWheels } from "../../../src/lib/server/browser-stream-socket.js";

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
