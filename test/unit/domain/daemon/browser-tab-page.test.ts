// @vitest-environment jsdom
// The page helpers can fail by: dropping a character the viewer's layout
// composed (Option+3's "£") or a non-US key, or typing text for a shortcut or
// on key up; missing a modifier held before the viewer took focus, or keeping
// one let go after; casting while nobody watches, or casting
// thumbnails at full quality beside a full viewer, or casting a moving page
// at full size, sharper than its quality allows, or a thumbnail's moving cast;
// calling one stray scroll motion, missing a sustained one, settling while it
// goes on, never settling after, or never moving again; packing modifiers into the
// wrong CDP bits; raising a phone keyboard for a button, checkbox or read-only
// field, or not raising it for a text field; reporting a box for a field that
// takes no typing; reading the document selection instead of a field's, or
// failing when nothing is selected; ignoring a dark viewer under "follow", or
// overriding the page under "page"; sizing Fill before a full viewer reports;
// letting remembered refusals grow without bound, or keeping a stale reason;
// blaming a navigation on a refusal of a page's own request, or on one that
// came before it started, or missing one because another tab started a
// navigation to the same host;
// matching a refusal on the wrong port or a bracketed IPv6 host; reporting an
// aborted or subframe navigation as refused; failing on a service worker's
// frameless request; showing chrome-error: URLs; a crashed tab that doesn't
// say so; and coarsening the cast for one slow viewer while another keeps up,
// on a tick of too few frames to tell, or never sharpening it again; choosing
// from a select's menu without firing input and change, or firing them for a
// choice that changed nothing.

import { it as effectIt } from "@effect/vitest";
import { Clock, Effect, Queue } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	adaptQuality,
	BEST_QUALITY,
	type CastQuality,
	chooseOptions,
	colorSchemeFor,
	failedPageNavigation,
	focusReport,
	modifierMask,
	navigationReport,
	pageNavigation,
	pressKey,
	type RecentRefusals,
	refusalOf,
	rememberRefusals,
	screencastFor,
	selectionIn,
	shownUrl,
	takesTyping,
	viewportSize,
	watchMotion,
} from "../../../../src/lib/domain/daemon/Layers/browser-tab-page.js";

describe("screencastFor", () => {
	it("casts only while someone watches, at the full cast's quality if anyone watches in full", () => {
		const stepped = adaptQuality(BEST_QUALITY, [
			{ kind: "full", offered: 30, taken: 0 },
		]);
		expect(screencastFor([], stepped, "sharp", null)).toBeUndefined();
		expect(
			screencastFor(["thumbnail", "thumbnail"], stepped, "sharp", null),
		).toMatchObject({
			quality: 50,
			maxWidth: 480,
		});
		expect(screencastFor(["thumbnail", "full"], stepped, "sharp", null)).toBe(
			stepped.cast,
		);
	});

	it("casts a moving page at its CSS size and no sharper than quality 50", () => {
		const viewport = { width: 390, height: 844 };
		expect(screencastFor(["full"], BEST_QUALITY, "sharp", viewport)).toBe(
			BEST_QUALITY.cast,
		);
		expect(screencastFor(["full"], BEST_QUALITY, "moving", viewport)).toEqual({
			format: "jpeg",
			quality: 50,
			maxWidth: 390,
			maxHeight: 844,
		});
		const coarsest = [1, 2].reduce(
			(quality) =>
				adaptQuality(quality, [{ kind: "full", offered: 30, taken: 0 }]),
			BEST_QUALITY,
		);
		expect(screencastFor(["full"], coarsest, "moving", viewport)).toMatchObject(
			{
				quality: 40,
			},
		);
		expect(
			screencastFor(["thumbnail"], BEST_QUALITY, "moving", viewport),
		).toMatchObject({
			maxWidth: 480,
		});
	});
});

describe("watchMotion", () => {
	effectIt.effect(
		"moves on four moving frames inside 300ms, settles 200ms after the last, and moves again",
		() =>
			Effect.gen(function* () {
				const moves = yield* Queue.unbounded<void>();
				const said: Array<readonly [string, number]> = [];
				yield* Effect.forkChild(
					watchMotion(moves, (tier) =>
						Effect.map(Clock.currentTimeMillis, (at) => {
							said.push([tier, at]);
						}),
					),
				);
				const moveEvery = (ms: number, count: number) =>
					Effect.forEach(
						Array.from({ length: count }),
						() =>
							Effect.andThen(
								Queue.offer(moves, undefined),
								TestClock.adjust(`${ms} millis`),
							),
						{ discard: true },
					);
				// Four moves spread over 330ms are a few stray scrolls.
				yield* moveEvery(110, 4);
				yield* TestClock.adjust("400 millis");
				expect(said).toEqual([]);
				yield* moveEvery(20, 4);
				expect(said).toEqual([["moving", 900]]);
				yield* moveEvery(100, 3);
				expect(said).toEqual([["moving", 900]]);
				yield* TestClock.adjust("200 millis");
				expect(said).toEqual([
					["moving", 900],
					["sharp", 1320],
				]);
				yield* moveEvery(20, 4);
				expect(said.at(-1)).toEqual(["moving", 1480]);
			}),
	);
});

describe("modifierMask", () => {
	it("packs alt, ctrl, meta and shift into CDP's bits", () => {
		const none = { alt: false, ctrl: false, meta: false, shift: false };
		expect(modifierMask(none)).toBe(0);
		expect(modifierMask({ ...none, alt: true })).toBe(1);
		expect(modifierMask({ ...none, ctrl: true })).toBe(2);
		expect(modifierMask({ ...none, meta: true })).toBe(4);
		expect(modifierMask({ ...none, shift: true })).toBe(8);
		expect(
			modifierMask({ alt: true, ctrl: true, meta: true, shift: true }),
		).toBe(15);
	});
});

describe("pressKey", () => {
	const none = { alt: false, ctrl: false, meta: false, shift: false };
	const record = () => {
		const calls: string[] = [];
		const keyboard = {
			down: async (key: string) => void calls.push(`down ${key}`),
			up: async (key: string) => void calls.push(`up ${key}`),
			insertText: async (text: string) => void calls.push(`type ${text}`),
		};
		return { calls, keyboard };
	};
	type Modifier = keyof typeof none;
	const NAMES = { alt: "Alt", ctrl: "Control", meta: "Meta", shift: "Shift" };
	/** Presses `key` with the modifiers already held, as when the viewer sent them first. */
	const press = async (
		key: string,
		modifiers: Partial<typeof none>,
		kinds: readonly ("down" | "up")[] = ["down", "up"],
	) => {
		const { calls, keyboard } = record();
		const held = new Set(
			Object.keys(modifiers).map((flag) => NAMES[flag as Modifier]),
		);
		for (const kind of kinds)
			await pressKey(keyboard, held, {
				_tag: "key",
				kind,
				key,
				code: "",
				modifiers: { ...none, ...modifiers },
			});
		return calls;
	};

	it("types a character the viewer's layout composed, once", async () => {
		expect(await press("£", { alt: true })).toEqual(["type £"]);
		expect(await press("é", {})).toEqual(["type é"]);
		expect(await press("å", { alt: true, shift: true })).toEqual(["type å"]);
	});

	it("holds a modifier pressed before the viewer took focus, and lets go of one released after", async () => {
		const { calls, keyboard } = record();
		const held = new Set<string>();
		const steps: [string, "down" | "up", Partial<typeof none>][] = [
			["a", "down", { ctrl: true }],
			["a", "up", { ctrl: true }],
			["Shift", "down", { shift: true }],
			["b", "down", { shift: true }],
			["b", "up", {}],
			["Shift", "up", {}],
		];
		for (const [key, kind, modifiers] of steps)
			await pressKey(keyboard, held, {
				_tag: "key",
				kind,
				key,
				code: "",
				modifiers: { ...none, ...modifiers },
			});
		expect(calls).toEqual([
			"down Control",
			"down a",
			"up a",
			"up Control",
			"down Shift",
			"down b",
			"up Shift",
			"up b",
		]);
		expect([...held]).toEqual([]);
	});

	it("presses keys Playwright knows, and shortcuts", async () => {
		expect(await press("a", {})).toEqual(["down a", "up a"]);
		expect(await press("Enter", { alt: true })).toEqual([
			"down Enter",
			"up Enter",
		]);
		expect(await press("c", { meta: true })).toEqual(["down c", "up c"]);
		expect(await press("ç", { ctrl: true, alt: true })).toEqual([
			"down ç",
			"up ç",
		]);
	});
});

describe("takesTyping", () => {
	it.each([
		[{ tagName: "INPUT", type: "text" }, true],
		[{ tagName: "INPUT", type: "" }, true],
		[{ tagName: "INPUT", type: "email" }, true],
		[{ tagName: "TEXTAREA" }, true],
		[{ tagName: "DIV", isContentEditable: true }, true],
		[{ tagName: "INPUT", type: "checkbox" }, false],
		[{ tagName: "INPUT", type: "submit" }, false],
		[{ tagName: "INPUT", type: "text", readOnly: true }, false],
		[{ tagName: "TEXTAREA", disabled: true }, false],
		[{ tagName: "BUTTON" }, false],
		[{ tagName: "BODY", isContentEditable: false }, false],
	])("%o takes typing: %s", (element, expected) => {
		expect(takesTyping(element)).toBe(expected);
	});
});

describe("focusReport", () => {
	const box = { x: 1, y: 2, width: 30, height: 40 };
	it("carries the field's box only when it takes typing", () => {
		expect(focusReport(true, box)).toEqual({
			_tag: "editableFocus",
			focused: true,
			rect: box,
		});
		expect(focusReport(false, box)).toEqual({
			_tag: "editableFocus",
			focused: false,
		});
		expect(focusReport(true, null)).toEqual({
			_tag: "editableFocus",
			focused: true,
		});
	});
});

describe("selectionIn", () => {
	it("reads a field's own selection", () => {
		const input = document.createElement("input");
		input.value = "hello world";
		document.body.append(input);
		input.setSelectionRange(6, 11);
		expect(selectionIn(input)).toBe("world");
		input.remove();
	});

	it("reads the document's selection outside a field", () => {
		const paragraph = document.createElement("p");
		paragraph.textContent = "pick me";
		document.body.append(paragraph);
		expect(selectionIn(document.body)).toBe("");
		document.getSelection()?.selectAllChildren(paragraph);
		expect(selectionIn(document.body)).toBe("pick me");
		paragraph.remove();
	});
});

describe("chooseOptions", () => {
	it("picks the chosen option and fires input and change only when the choice changed", () => {
		const select = document.createElement("select");
		select.innerHTML = "<option>Standard</option><option>Express</option>";
		const fired: string[] = [];
		for (const type of ["input", "change"])
			select.addEventListener(type, () => fired.push(type));
		chooseOptions(select, ["Express"]);
		expect(select.value).toBe("Express");
		expect(fired).toEqual(["input", "change"]);
		chooseOptions(select, ["Express"]);
		expect(fired).toEqual(["input", "change"]);
	});
});

describe("colorSchemeFor", () => {
	it("follows the viewer, leaves the page alone, or forces a scheme", () => {
		expect(colorSchemeFor("follow", "dark")).toBe("dark");
		expect(colorSchemeFor("follow", undefined)).toBeNull();
		expect(colorSchemeFor("page", "dark")).toBeNull();
		expect(colorSchemeFor("light", "dark")).toBe("light");
	});
});

describe("viewportSize", () => {
	it("waits for a full viewer in Fill and resolves presets and sizes", () => {
		expect(viewportSize({ _tag: "fill" }, undefined)).toBeUndefined();
		expect(viewportSize({ _tag: "fill" }, { width: 390, height: 700 })).toEqual(
			{ width: 390, height: 700 },
		);
		expect(
			viewportSize({ _tag: "preset", preset: "phone" }, undefined),
		).toEqual({ width: 390, height: 844 });
		expect(
			viewportSize({ _tag: "size", width: 500, height: 600 }, undefined),
		).toEqual({ width: 500, height: 600 });
	});
});

describe("refusals", () => {
	const fresh = (): RecentRefusals => ({ seen: 0, byEndpoint: new Map() });

	it("keeps each host's newest reason and forgets the oldest past the cap", () => {
		const recent = fresh();
		rememberRefusals(recent, [
			{ host: "a.test", port: 80, reason: "old" },
			{ host: "a.test", port: 80, reason: "new" },
		]);
		expect(recent.byEndpoint.get("a.test:80")?.reason).toBe("new");
		rememberRefusals(
			recent,
			Array.from({ length: 64 }, (_, i) => ({
				host: `h${i}.test`,
				port: 443,
				reason: "r",
			})),
		);
		expect(recent.byEndpoint.size).toBe(64);
		expect(recent.byEndpoint.has("a.test:80")).toBe(false);
	});

	it("forgets refusals only a page's own requests get", () => {
		const recent = fresh();
		rememberRefusals(recent, [
			{ host: "a.test", port: 80, reason: "public-initiator" },
			{ host: "b.test", port: 80, reason: "unsupported-request" },
		]);
		expect(recent.byEndpoint.size).toBe(0);
	});

	it("matches a failed URL on host and effective port", () => {
		const recent = fresh();
		rememberRefusals(recent, [
			{ host: "169.254.169.254", port: 80, reason: "link-local" },
			{ host: "::1", port: 8080, reason: "loopback" },
			{ host: "x.test", port: 443, reason: "blocked" },
		]);
		expect(refusalOf("http://169.254.169.254/latest", recent, 0)).toEqual({
			host: "169.254.169.254",
			port: 80,
			reason: "link-local",
		});
		expect(refusalOf("http://[::1]:8080/", recent, 0)?.reason).toBe("loopback");
		expect(refusalOf("https://x.test/", recent, 0)?.port).toBe(443);
		expect(refusalOf("http://x.test/", recent, 0)).toBeUndefined();
		expect(refusalOf("not a url", recent, 0)).toBeUndefined();
		expect(refusalOf("about:blank", recent, 0)).toBeUndefined();
	});

	it("matches only refusals that came after the navigation started", () => {
		const recent = fresh();
		rememberRefusals(recent, [
			{ host: "::1", port: 8080, reason: "not-session-server" },
		]);
		const laterStart = recent.seen;
		expect(refusalOf("http://[::1]:8080/", recent, laterStart)).toBeUndefined();

		// Tab A started before the refusal, tab B after it; A still matches.
		const aStart = recent.seen;
		rememberRefusals(recent, [
			{ host: "a.test", port: 80, reason: "dns-failed" },
		]);
		const bStart = recent.seen;
		expect(refusalOf("http://a.test/", recent, aStart)?.reason).toBe(
			"dns-failed",
		);
		expect(refusalOf("http://a.test/", recent, bStart)).toBeUndefined();
	});
});

describe("failedPageNavigation", () => {
	const request = (
		navigation: boolean,
		parent: unknown,
		errorText: string | undefined,
	) => ({
		isNavigationRequest: () => navigation,
		frame: () => ({ parentFrame: () => parent }),
		failure: () => (errorText === undefined ? null : { errorText }),
	});

	it("counts only top-level navigations that were not cut short", () => {
		expect(failedPageNavigation(request(true, null, "net::ERR_FAILED"))).toBe(
			true,
		);
		expect(failedPageNavigation(request(true, null, undefined))).toBe(true);
		expect(failedPageNavigation(request(true, null, "net::ERR_ABORTED"))).toBe(
			false,
		);
		expect(failedPageNavigation(request(true, {}, "net::ERR_FAILED"))).toBe(
			false,
		);
		expect(failedPageNavigation(request(false, null, "net::ERR_FAILED"))).toBe(
			false,
		);
	});

	it("passes over a service worker's request, which has no frame", () => {
		const frameless = {
			isNavigationRequest: () => true,
			frame: () => {
				throw new Error("Service Worker requests do not have a frame");
			},
		};
		expect(pageNavigation(frameless)).toBe(false);
		expect(pageNavigation(request(true, null, undefined))).toBe(true);
	});
});

describe("shownUrl", () => {
	it("keeps the failed URL in place of a Chromium error page", () => {
		expect(shownUrl("chrome-error://chromewebdata/")).toEqual({});
		expect(shownUrl("https://x.test/")).toEqual({ url: "https://x.test/" });
	});
});

describe("navigationReport", () => {
	const at = { url: "https://a.test/", title: "A", loading: false };
	const moves = { canGoBack: true, canGoForward: false };

	it("says where the tab is, and why its last navigation was refused", () => {
		const refused = { host: "b.test", port: 443, reason: "private network" };
		expect(navigationReport({ ...at, crashed: false }, moves, refused)).toEqual(
			{ _tag: "navigation", ...at, ...moves, refused },
		);
	});

	it("says a crashed tab crashed", () => {
		expect(
			navigationReport({ ...at, crashed: true }, moves, undefined),
		).toEqual({ _tag: "navigation", ...at, ...moves, crashed: true });
	});
});

describe("adaptQuality", () => {
	const behind = { kind: "full", offered: 30, taken: 3 } as const;
	const keepingUp = { kind: "full", offered: 30, taken: 28 } as const;
	const ticks = (
		from: CastQuality,
		tallies: Parameters<typeof adaptQuality>[1],
		count: number,
	) =>
		Array.from({ length: count }).reduce<CastQuality[]>(
			(seen) => [...seen, adaptQuality(seen.at(-1) ?? from, tallies)],
			[],
		);
	const qualities = (seen: CastQuality[]) =>
		seen.map(({ cast }) => cast.quality);

	it("steps down a tick at a time while every full viewer falls behind, to the floor", () => {
		expect(qualities(ticks(BEST_QUALITY, [behind, behind], 3))).toEqual([
			60, 40, 40,
		]);
	});

	it("counts mini viewers, which watch the full cast, but never thumbnails", () => {
		const mini = { ...keepingUp, kind: "mini" } as const;
		const thumbnail = { ...keepingUp, kind: "thumbnail" } as const;
		expect(adaptQuality(BEST_QUALITY, [behind, mini]).cast.quality).toBe(80);
		expect(adaptQuality(BEST_QUALITY, [behind, thumbnail]).cast.quality).toBe(
			60,
		);
	});

	it("holds while the best-served viewer keeps up, however far behind the rest", () => {
		expect(qualities(ticks(BEST_QUALITY, [behind, keepingUp], 3))).toEqual([
			80, 80, 80,
		]);
	});

	it("reads nothing into a tick of too few frames", () => {
		expect(
			qualities(
				ticks(BEST_QUALITY, [{ kind: "full", offered: 4, taken: 0 }], 2),
			),
		).toEqual([80, 80]);
	});

	it("steps back up a step after three calm ticks, and a slow tick restarts the count", () => {
		const floor = ticks(BEST_QUALITY, [behind], 2).at(-1) ?? BEST_QUALITY;
		const calm = ticks(floor, [], 5);
		expect(qualities(calm)).toEqual([40, 40, 60, 60, 60]);
		const interrupted = adaptQuality(
			adaptQuality(adaptQuality(floor, []), [behind]),
			[],
		);
		expect(interrupted).toMatchObject({ cast: { quality: 40 }, calm: 1 });
	});
});
