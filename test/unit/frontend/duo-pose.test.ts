// The Duo pose decides which layout every pose ticket draws, and a wrong pose
// is worse than none: none falls back to today's phone or desktop layout. Rows
// come from the on-device probe (iOS 27, standalone, dpr 3) and from the ways
// this can go wrong:
//
// 1. A landscape iPhone's symmetric notch insets read as the Duo strip.
// 2. The Duo in a Safari tab (not standalone) gets a Duo pose.
// 3. Fractional insets (83.5, 84.33 at dpr 3) miss an exact-match check.
// 4. An iPad portrait split view (600-767 wide, top ~24) reads as unfolded portrait.
// 5. A transient rotation frame pairs one pose's size with another's insets.
// 6. A future iOS changes the inset values: null, never a wrong pose.
// 7. A zero-inset frame before env() resolves: null, then the pose on the next measure.
//
// iOS 27.2 has no strip (side insets 0, bottom 34 in every pose), so a size rule
// runs when the inset rule finds nothing. Its own ways to go wrong:
//
// 8. Another installed device whose viewport sits in a band: gated on the screen.
// 9. Side insets on a band-sized frame (a landscape notch): null.
// 10. A band edge off by one, or the screen in its other order.
// 11. The size rule overriding a strip pose: the inset rule runs first.

import { describe, expect, it } from "vitest";
import {
	classifyDuoPose,
	type DuoPose,
	isDuo,
	type PoseInput,
} from "../../../src/lib/frontend/utils/duo-pose.js";

const STRIP = { top: 0, right: 84, bottom: 34, left: 0 };
const TOP_STATUS = { top: 61, right: 0, bottom: 34, left: 0 };
const NO_STRIP = { top: 0, right: 0, bottom: 34, left: 0 };
const DUO_SCREEN = { width: 466, height: 678 };
const IPHONE_SCREEN = { width: 402, height: 874 };
const IPAD_SCREEN = { width: 768, height: 1024 };

const duo = (
	width: number,
	height: number,
	insets: Partial<PoseInput["insets"]> = {},
	base: PoseInput["insets"] = STRIP,
	screen: PoseInput["screen"] = DUO_SCREEN,
): PoseInput => ({
	width,
	height,
	screen,
	standalone: true,
	insets: { ...base, ...insets },
});
const duo27 = (
	width: number,
	height: number,
	insets: Partial<PoseInput["insets"]> = {},
	screen: PoseInput["screen"] = DUO_SCREEN,
) => duo(width, height, insets, NO_STRIP, screen);
const foldedPortrait = (insets?: Partial<PoseInput["insets"]>) =>
	duo(466, 657, insets);
const unfoldedPortrait = (width = 669, insets?: Partial<PoseInput["insets"]>) =>
	duo(width, 930, insets, TOP_STATUS);

describe("classifyDuoPose", () => {
	it.each<[string, PoseInput, DuoPose | null]>([
		// The four measured poses.
		["folded portrait", foldedPortrait(), "duo-folded-portrait"],
		["folded landscape", duo(678, 445), "duo-folded-landscape"],
		["unfolded landscape", duo(951, 648), "duo-unfolded-landscape"],
		["unfolded portrait", unfoldedPortrait(), "duo-unfolded-portrait"],

		// 1. Landscape iPhones: symmetric notch insets.
		[
			"landscape iPhone 16 Pro",
			duo(874, 402, { right: 62, left: 62, bottom: 21 }, STRIP, IPHONE_SCREEN),
			null,
		],
		[
			"landscape iPhone with 59pt sides",
			duo(852, 393, { right: 59, left: 59, bottom: 21 }, STRIP, IPHONE_SCREEN),
			null,
		],
		[
			"landscape iPhone at Duo width with an 84pt strip on both sides",
			duo(678, 445, { left: 84 }, STRIP, IPHONE_SCREEN),
			null,
		],

		// 2. Safari tab.
		[
			"folded portrait in a Safari tab",
			{ ...foldedPortrait(), standalone: false },
			null,
		],
		[
			"unfolded portrait in a Safari tab",
			{ ...unfoldedPortrait(), standalone: false },
			null,
		],

		// 3. Fractional insets at dpr 3.
		["right 83.5", foldedPortrait({ right: 83.5 }), "duo-folded-portrait"],
		["right 84.33", duo(951, 648, { right: 84.33 }), "duo-unfolded-landscape"],
		[
			"top 60.67",
			unfoldedPortrait(669, { top: 60.67 }),
			"duo-unfolded-portrait",
		],

		// 4. iPad portrait split view.
		[
			"iPad split view, top 24",
			duo(694, 1024, { top: 24 }, TOP_STATUS, IPAD_SCREEN),
			null,
		],
		[
			"iPad split view, no top inset",
			duo(678, 1024, { top: 0 }, TOP_STATUS, IPAD_SCREEN),
			null,
		],

		// 5. Transient rotation frames. With no strip, a band size falls to the size rule.
		[
			"landscape size, unfolded-portrait insets",
			duo(951, 648, {}, TOP_STATUS),
			"duo27-unfolded-landscape",
		],
		[
			"landscape size, unfolded-portrait insets, another screen",
			duo(951, 648, {}, TOP_STATUS, IPAD_SCREEN),
			null,
		],
		["unfolded-portrait size, strip insets", duo(669, 930), null],
		[
			"square frame mid-rotation at folded width",
			duo(466, 466),
			"duo-folded-portrait",
		],

		// 6. A future iOS changes the values.
		["strip grows to 100", foldedPortrait({ right: 100 }), null],
		["strip shrinks to 60", foldedPortrait({ right: 60 }), null],
		[
			"status inset grows to 80: the size rule's unfolded portrait",
			unfoldedPortrait(669, { top: 80 }),
			"duo27-unfolded-portrait",
		],
		["strip moves to the left", duo(678, 445, { right: 0, left: 84 }), null],

		// 7. Zero insets before env() resolves, then the next measure.
		[
			"folded portrait before env() resolves",
			foldedPortrait({ right: 0, bottom: 0 }),
			null,
		],
		[
			"unfolded portrait before env() resolves: the size rule's",
			unfoldedPortrait(669, { top: 0, bottom: 0 }),
			"duo27-unfolded-portrait",
		],
		[
			"folded portrait once env() resolves",
			foldedPortrait(),
			"duo-folded-portrait",
		],

		// Boundaries: the strip's right inset, 76 to 92 inclusive.
		["right 75.9", foldedPortrait({ right: 75.9 }), null],
		["right 76", foldedPortrait({ right: 76 }), "duo-folded-portrait"],
		["right 92", foldedPortrait({ right: 92 }), "duo-folded-portrait"],
		["right 92.1", foldedPortrait({ right: 92.1 }), null],

		// Boundaries: the strip's left inset stays below 8.
		["strip, left 7.9", foldedPortrait({ left: 7.9 }), "duo-folded-portrait"],
		["strip, left 8", foldedPortrait({ left: 8 }), null],

		// Boundaries: folded portrait is narrower than 600.
		["portrait strip at 599", duo(599, 930), "duo-folded-portrait"],
		["portrait strip at 600", duo(600, 930), null],

		// Boundaries: folded landscape is narrower than 768.
		["landscape strip at 767", duo(767, 445), "duo-folded-landscape"],
		["landscape strip at 768", duo(768, 445), "duo-unfolded-landscape"],

		// Boundaries: unfolded portrait's top inset, 55 to 67 inclusive. Outside
		// it, the size rule takes the frame.
		[
			"top 54.9",
			unfoldedPortrait(669, { top: 54.9 }),
			"duo27-unfolded-portrait",
		],
		["top 55", unfoldedPortrait(669, { top: 55 }), "duo-unfolded-portrait"],
		["top 67", unfoldedPortrait(669, { top: 67 }), "duo-unfolded-portrait"],
		[
			"top 67.1",
			unfoldedPortrait(669, { top: 67.1 }),
			"duo27-unfolded-portrait",
		],

		// Boundaries: unfolded portrait is 600 to 767 wide.
		["unfolded portrait at 599", unfoldedPortrait(599), null],
		[
			"unfolded portrait at 600",
			unfoldedPortrait(600),
			"duo-unfolded-portrait",
		],
		[
			"unfolded portrait at 767",
			unfoldedPortrait(767),
			"duo-unfolded-portrait",
		],
		["unfolded portrait at 768", unfoldedPortrait(768), null],

		// Boundaries: unfolded portrait has no side insets.
		[
			"top status, right 7.9",
			unfoldedPortrait(669, { right: 7.9 }),
			"duo-unfolded-portrait",
		],
		["top status, right 8", unfoldedPortrait(669, { right: 8 }), null],
		[
			"top status, left 7.9",
			unfoldedPortrait(669, { left: 7.9 }),
			"duo-unfolded-portrait",
		],
		["top status, left 8", unfoldedPortrait(669, { left: 8 }), null],

		// Boundaries: unfolded portrait must be portrait.
		["top status in landscape", duo(767, 600, {}, TOP_STATUS), null],

		// iOS 27.2: the four measured poses.
		["27.2 folded portrait", duo27(382, 678), "duo27-folded-portrait"],
		["27.2 folded landscape", duo27(594, 466), "duo27-folded-landscape"],
		["27.2 unfolded landscape", duo27(867, 669), "duo27-unfolded-landscape"],
		["27.2 unfolded portrait", duo27(669, 869), "duo27-unfolded-portrait"],

		// 8. Another installed device at a band size.
		[
			"27.2 folded portrait size on an iPhone screen",
			duo27(382, 678, {}, IPHONE_SCREEN),
			null,
		],
		[
			"27.2 folded portrait in a Safari tab",
			{ ...duo27(382, 678), standalone: false },
			null,
		],

		// 10. The screen, exactly 466x678 in either order.
		[
			"27.2 screen in landscape order",
			duo27(594, 466, {}, { width: 678, height: 466 }),
			"duo27-folded-landscape",
		],
		[
			"27.2 screen 465 wide",
			duo27(382, 678, {}, { width: 465, height: 678 }),
			null,
		],
		[
			"27.2 screen 467 wide",
			duo27(382, 678, {}, { width: 467, height: 678 }),
			null,
		],
		[
			"27.2 screen 677 tall",
			duo27(382, 678, {}, { width: 466, height: 677 }),
			null,
		],
		[
			"27.2 screen 679 tall",
			duo27(382, 678, {}, { width: 466, height: 679 }),
			null,
		],

		// 9. Side insets on a band-sized frame, below 8 each.
		["27.2, left 7.9", duo27(382, 678, { left: 7.9 }), "duo27-folded-portrait"],
		["27.2, left 8", duo27(382, 678, { left: 8 }), null],
		[
			"27.2, right 7.9",
			duo27(382, 678, { right: 7.9 }),
			"duo27-folded-portrait",
		],
		["27.2, right 8", duo27(382, 678, { left: 0, right: 8 }), null],

		// 11. The inset rule runs first: a strip on a 27.2 size keeps its strip pose.
		[
			"27.2 folded landscape size with the strip",
			duo(594, 466),
			"duo-folded-landscape",
		],

		// 5 again, on 27.2: rotation frames land in a band or nowhere.
		[
			"27.2 rotation frame 951x587",
			duo27(951, 587),
			"duo27-unfolded-landscape",
		],
		[
			"27.2 rotation frame 669x951, top 82",
			duo27(669, 951, { top: 82 }),
			"duo27-unfolded-portrait",
		],
		[
			"27.2 rotation frame 678x466, left 84",
			duo27(678, 466, { left: 84 }),
			null,
		],
		["27.2 square frame 466x466", duo27(466, 466), null],

		// 10. Band edges, inclusive.
		...bandEdges("duo27-folded-portrait", [360, 420], [620, 700]),
		...bandEdges("duo27-folded-landscape", [560, 720], [420, 500]),
		...bandEdges("duo27-unfolded-landscape", [820, 960], [580, 700]),
		...bandEdges("duo27-unfolded-portrait", [640, 700], [820, 960]),
	])("%s", (_label, input, expected) => {
		expect(classifyDuoPose(input)).toBe(expected);
	});
});

/** Each band's four edges, and 0.1 past each, with the other side at its middle. */
function bandEdges(
	pose: DuoPose,
	[minWidth, maxWidth]: [number, number],
	[minHeight, maxHeight]: [number, number],
): [string, PoseInput, DuoPose | null][] {
	const width = (minWidth + maxWidth) / 2;
	const height = (minHeight + maxHeight) / 2;
	return [
		[`${pose} at width ${minWidth}`, duo27(minWidth, height), pose],
		[`${pose} at width ${maxWidth}`, duo27(maxWidth, height), pose],
		[`${pose} at height ${minHeight}`, duo27(width, minHeight), pose],
		[`${pose} at height ${maxHeight}`, duo27(width, maxHeight), pose],
		[`${pose} at width ${minWidth - 0.1}`, duo27(minWidth - 0.1, height), null],
		[`${pose} at width ${maxWidth + 0.1}`, duo27(maxWidth + 0.1, height), null],
		[
			`${pose} at height ${minHeight - 0.1}`,
			duo27(width, minHeight - 0.1),
			null,
		],
		[
			`${pose} at height ${maxHeight + 0.1}`,
			duo27(width, maxHeight + 0.1),
			null,
		],
	];
}

describe("isDuo", () => {
	it.each<[string, boolean]>([
		["duo-folded-portrait", true],
		["duo27-folded-portrait", true],
		["duo27-folded-landscape", true],
		["duo27-unfolded-portrait", true],
		// The strip's other poses keep their own layouts; unfolded landscape is desktop.
		["duo-folded-landscape", false],
		["duo-unfolded-landscape", false],
		["duo-unfolded-portrait", false],
		["duo27-unfolded-landscape", false],
		["phone", false],
		["desktop", false],
	])("%s: %s", (pose, expected) => {
		expect(isDuo(pose)).toBe(expected);
	});
});
