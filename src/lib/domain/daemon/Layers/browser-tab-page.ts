// What a Browser Tab's stream does to and reads from its page: the screencast,
// your input, and the focused field. The functions handed to `evaluate` run
// inside the page, so they close over nothing in this module.

import { Clock, Data, Effect, Match, Option, Queue } from "effect";
import type {
	CDPSession,
	ElementHandle,
	Frame,
	Keyboard,
	Page,
} from "playwright-core";
import type {
	BrowserFrame,
	BrowserFrameHeader,
	BrowserStreamDown,
	BrowserStreamUp,
	BrowserTabAppearance,
	BrowserViewerKind,
	BrowserViewport,
} from "../../../contracts/browser.js";
import { BROWSER_VIEWPORT_PRESETS } from "../../../contracts/page-constants.js";
import type { ViewerTally } from "./browser-tab-viewer.js";

// A full cast's qualities, best first; it steps down one while even its
// best-served viewer falls behind, and back up after CALM_TICKS without that.
const FULL_CASTS = [
	{ format: "jpeg", quality: 80 },
	{ format: "jpeg", quality: 60 },
	{ format: "jpeg", quality: 40 },
] as const;
const THUMBNAIL_CAST = {
	format: "jpeg",
	quality: 50,
	maxWidth: 480,
	maxHeight: 480,
} as const;
export interface Screencast {
	readonly format: "jpeg";
	readonly quality: number;
	readonly maxWidth?: number;
	readonly maxHeight?: number;
}
// While the page scrolls or zooms, frames go smaller and coarser, so a slow
// link carries more of them and the eye misses the detail.
const MOVING_QUALITY = 50;

/** How often a tab's quality is reconsidered. */
export const ADAPT_MS = 1000;
const CALM_TICKS = 3;
// Fewer frames than this in a tick say nothing about a viewer.
const MIN_OFFERED = 5;

export interface CastQuality {
	readonly cast: (typeof FULL_CASTS)[number];
	readonly calm: number;
}
export const BEST_QUALITY: CastQuality = { cast: FULL_CASTS[0], calm: 0 };

// Behind when it took under half of the frames it could have.
const fallsBehind = ({ offered, taken }: ViewerTally) =>
	offered >= MIN_OFFERED && taken < offered / 2;

/** One tick of a tab's full-cast quality, from its viewers' tallies. */
export const adaptQuality = (
	from: CastQuality,
	tallies: readonly ViewerTally[],
): CastQuality => {
	const step = FULL_CASTS.indexOf(from.cast);
	// Thumbnails watch their own cast, never this one.
	const watching = tallies.filter(({ kind }) => kind !== "thumbnail");
	if (watching.length > 0 && watching.every(fallsBehind))
		return {
			cast: FULL_CASTS[step + 1] ?? from.cast,
			calm: 0,
		};
	const calm = from.calm + 1;
	return calm >= CALM_TICKS
		? { cast: FULL_CASTS[step - 1] ?? from.cast, calm: 0 }
		: { cast: from.cast, calm };
};

/**
 * No screencast without viewers; thumbnails alone get a smaller, cheaper one,
 * and a moving page gets one at its CSS size `viewport`.
 */
export const screencastFor = (
	kinds: readonly BrowserViewerKind[],
	quality: CastQuality,
	tier: BrowserFrame["tier"],
	viewport: { readonly width: number; readonly height: number } | null,
): Screencast | undefined => {
	if (kinds.length === 0) return undefined;
	if (kinds.every((kind) => kind === "thumbnail")) return THUMBNAIL_CAST;
	if (tier === "sharp" || viewport === null) return quality.cast;
	return {
		format: "jpeg",
		quality: Math.min(MOVING_QUALITY, quality.cast.quality),
		maxWidth: viewport.width,
		maxHeight: viewport.height,
	};
};

// This many moves (frames that scrolled or zoomed the page, and your scrolls)
// inside MOVING_MS are someone scrolling or zooming it, where fewer are a stray
// scroll; SETTLE_MS without one is a page at rest.
const MOVING_FRAMES = 4;
const MOVING_MS = 300;
const SETTLE_MS = 200;

/** Says the page is moving once `moves` come close together, and sharp once they stop. */
export const watchMotion = (
	moves: Queue.Dequeue<void>,
	moved: (tier: BrowserFrame["tier"]) => Effect.Effect<void>,
) =>
	Effect.forever(
		Effect.gen(function* () {
			let recent: number[] = [];
			while (recent.length < MOVING_FRAMES) {
				yield* Queue.take(moves);
				const now = yield* Clock.currentTimeMillis;
				recent = [...recent, now].filter((at) => at > now - MOVING_MS);
			}
			yield* moved("moving");
			while (
				Option.isSome(yield* Effect.timeoutOption(Queue.take(moves), SETTLE_MS))
			);
			yield* moved("sharp");
		}),
	);

/** Restarts the page's screencast with `cast`, or stops it. */
export const recast = async (cdp: CDPSession, cast: Screencast | undefined) => {
	await cdp.send("Page.stopScreencast");
	if (cast !== undefined) await cdp.send("Page.startScreencast", cast);
};

/** A screencast frame, with where it shows the page and when it was drawn, in ms since the epoch. */
export type CastFrame = Pick<
	BrowserFrameHeader,
	"width" | "height" | "zoom" | "scrollX" | "scrollY"
> & { readonly data: Uint8Array; readonly at: number };

/** Acknowledges each frame as it arrives, so Chromium keeps casting. */
export const onFrames = (cdp: CDPSession, emit: (frame: CastFrame) => void) =>
	cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
		cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
		emit({
			data: Buffer.from(data, "base64"),
			at:
				metadata.timestamp === undefined
					? Date.now()
					: metadata.timestamp * 1000,
			width: Math.round(metadata.deviceWidth),
			height: Math.round(metadata.deviceHeight),
			zoom: metadata.pageScaleFactor,
			scrollX: metadata.scrollOffsetX,
			scrollY: metadata.scrollOffsetY,
		});
	});

/** Makes a world in the page's top frame that the page can't see into, to read its layout from. */
export const unseenWorld = async (cdp: CDPSession) => {
	const { frameTree } = await cdp.send("Page.getFrameTree");
	const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
		frameId: frameTree.frame.id,
		worldName: "conduit-scroll-map",
	});
	return executionContextId;
};

/** One of the scripts below threw in the page. */
class UnseenReadFailed extends Data.TaggedError("UnseenReadFailed")<{
	readonly text: string;
}> {}

/** Runs one of the scripts below in `world`; they are ours, and the page can't reach into it. */
export const readIn = async <A>(
	cdp: CDPSession,
	world: number,
	expression: string,
): Promise<A> => {
	const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
		expression,
		contextId: world,
		returnByValue: true,
		awaitPromise: true,
	});
	if (exceptionDetails !== undefined)
		throw new UnseenReadFailed({ text: exceptionDetails.text });
	return result.value;
};

/** Where the page scrolls, as READ_SCROLL_MAP reads it; `changed` when the region isn't the last one read. */
export type ScrollMapRead = Omit<
	Extract<BrowserStreamDown, { _tag: "scrollMap" }>,
	"_tag" | "epoch"
> & { readonly changed: boolean };

/**
 * Reads where the page scrolls: the page itself, or else the inner panel that
 * shows the most, and the fixed or stuck bands over it. It keeps the region
 * for READ_REGION. Everything is in frame pixels: within the pinch-zoomed
 * view, scaled by its zoom. A band taller than half the region is an overlay,
 * not a band.
 */
export const READ_SCROLL_MAP = `(() => {
	const { offsetLeft, offsetTop, width: viewWidth, height: viewHeight, scale } = visualViewport;
	const html = document.documentElement;
	const body = document.body;
	const page = document.scrollingElement ?? html;
	const view = { left: offsetLeft, top: offsetTop, right: offsetLeft + viewWidth, bottom: offsetTop + viewHeight };
	const clip = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
	const shows = (box) => box.right - box.left >= 1 && box.bottom - box.top >= 1;
	const area = (box) => shows(box) ? (box.right - box.left) * (box.bottom - box.top) : 0;
	const within = (inner, outer) => inner.left >= outer.left && inner.top >= outer.top && inner.right <= outer.right && inner.bottom <= outer.bottom;
	const toFrame = (box) => ({ x: Math.round((box.left - offsetLeft) * scale), y: Math.round((box.top - offsetTop) * scale), width: Math.round((box.right - box.left) * scale), height: Math.round((box.bottom - box.top) * scale) });
	const boxOf = (element) => {
		const { left, top, right, bottom } = element.getBoundingClientRect();
		return { left, top, right, bottom };
	};
	const hides = (overflow) => overflow === "hidden" || overflow === "clip";
	const rootOverflow = getComputedStyle(html).overflowY;
	const viewportOverflow = rootOverflow === "visible" && body ? getComputedStyle(body).overflowY : rootOverflow;
	const pageScrolls = page.scrollHeight - page.clientHeight >= 1 && !hides(viewportOverflow);
	const panels = [];
	const pinned = [];
	const walker = document.createTreeWalker(html, NodeFilter.SHOW_ELEMENT, {
		acceptNode: (node) => getComputedStyle(node).display === "none" ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
	});
	for (let element = walker.nextNode(); element; element = walker.nextNode()) {
		const style = getComputedStyle(element);
		if (style.position === "fixed" || style.position === "sticky") pinned.push({ element, style });
		if (!pageScrolls && ["auto", "scroll", "overlay"].includes(style.overflowY) && element.scrollHeight - element.clientHeight >= 1) panels.push(element);
	}
	let panel;
	let most = 0;
	for (const element of panels) {
		const seen = area(clip(boxOf(element), view));
		if (seen > most) [panel, most] = [element, seen];
	}
	const region = panel ?? page;
	const changed = (globalThis.__conduitRegion ?? page) !== region;
	globalThis.__conduitRegion = region;
	const port = panel ? (() => {
		const { left, top } = panel.getBoundingClientRect();
		const x = left + panel.clientLeft;
		const y = top + panel.clientTop;
		return { left: x, top: y, right: x + panel.clientWidth, bottom: y + panel.clientHeight };
	})() : { left: 0, top: 0, right: html.clientWidth, bottom: html.clientHeight };
	// A sticky element sticks within its nearest ancestor that clips, or the page.
	const scrollsWith = (element) => {
		for (let up = element.parentElement; up && up !== html && up !== body; up = up.parentElement) {
			const { overflowX, overflowY } = getComputedStyle(up);
			if (overflowX !== "visible" || overflowY !== "visible") return up;
		}
		return page;
	};
	const near = (a, b) => Math.abs(a - b) <= 1;
	const stuck = (box, style) =>
		near(box.top, port.top + Number.parseFloat(style.top)) || near(box.bottom, port.bottom - Number.parseFloat(style.bottom));
	const boxes = [];
	for (const { element, style } of pinned) {
		if (style.visibility !== "visible" || style.opacity === "0") continue;
		const own = boxOf(element);
		if (style.position === "sticky" && (scrollsWith(element) !== region || !stuck(own, style))) continue;
		const box = clip(clip(own, port), view);
		if (shows(box) && box.bottom - box.top <= (port.bottom - port.top) / 2) boxes.push(box);
	}
	// A band inside another adds nothing; of two alike, the first stays.
	const bands = boxes
		.filter((box, at) => !boxes.some((other, by) => by !== at && within(box, other) && !(within(other, box) && by > at)))
		.slice(0, 16)
		.map(toFrame);
	return { changed, scroller: panel ? "panel" : "page", region: toFrame(clip(port, view)), bands };
})()`;

/**
 * A Region, or null once the panel READ_SCROLL_MAP chose has left the page. It
 * reads in the next animation frame: until then a panel's scroll trails what
 * the frames drawn before it show, by as much as the last wheel step.
 */
export const READ_REGION = `new Promise((answer) => {
	const read = () => {
		const page = document.scrollingElement;
		const region = globalThis.__conduitRegion ?? page;
		if (!region?.isConnected) return answer(null);
		const end = region === page ? region.scrollHeight - visualViewport.height : region.scrollHeight - region.clientHeight;
		answer({ maxScrollY: Math.max(0, end), at: performance.timeOrigin + performance.now(), ...(region === page ? {} : { panel: { scrollX: region.scrollLeft, scrollY: region.scrollTop } }) });
	};
	requestAnimationFrame(read);
	// A page that stopped drawing still answers.
	setTimeout(read, 1000);
})`;

/**
 * How far the scroll region scrolls and when it was read, in ms since the
 * epoch, with a panel's scroll: the page's comes with its frames.
 */
export type Region = {
	readonly maxScrollY: number;
	readonly at: number;
	readonly panel?: { readonly scrollX: number; readonly scrollY: number };
};

/** What READ_REGION reads. */
export type RegionRead = Region | null;

/** The scroll region a screen either side of where it is. */
export type Overscan = Omit<
	Extract<BrowserStreamDown, { _tag: "overscan" }>,
	"_tag" | "epoch"
>;

// Half the page's CSS pixels fills the edge your finger drags in for a quarter
// of the bytes and the replay.
const OVERSCAN_SCALE = 0.5;
/** A region taller than this, in CSS pixels, takes too long to replay, and gets no overscan. */
export const OVERSCAN_MAX_HEIGHT = 30_000;
// Chromium sends the layers with the next frame it draws.
const LAYERS_WAIT_MS = 1_000;
// Has an idle page draw a frame, and so send its layers. It is the screenshot a
// screencast takes, so the page draws no differently; a clip would emulate a
// viewport for it, which the screencast would show.
const DRAW_ONCE = {
	format: "jpeg",
	quality: 1,
	optimizeForSpeed: true,
} as const;

/** Why the region has no overscan this time. */
class OverscanSkipped extends Data.TaggedError("OverscanSkipped")<{
	readonly reason: string;
}> {}

// Chromium paints the page's own scroll into the document's layer, not <html>'s,
// so the page's region is read through the document.
const REGION_OWNER =
	"(region => region === document.scrollingElement ? document : region)(globalThis.__conduitRegion ?? document.scrollingElement)";
const SCROLL_HEIGHT =
	"function () { return (this === document ? document.scrollingElement : this).scrollHeight; }";

/**
 * Cuts the region's layer, replayed as a PNG at `scale` of its CSS pixels, to
 * a screen above and below where it is scrolled, as a JPEG. It runs on the
 * region in our world, so the page sees none of its reads. Unpainted pixels
 * are white, as a page's own canvas shows them.
 */
const CUT_OVERSCAN = `async function (png, scale) {
	const region = this === document ? document.scrollingElement : this;
	const view = region.clientHeight;
	const top = Math.max(0, region.scrollTop - view);
	const bottom = Math.min(region.scrollHeight, region.scrollTop + 2 * view);
	const picture = await createImageBitmap(new Blob([Uint8Array.fromBase64(png)]));
	const canvas = new OffscreenCanvas(picture.width, Math.max(1, Math.round((bottom - top) * scale)));
	const context = canvas.getContext("2d");
	context.fillStyle = "#fff";
	context.fillRect(0, 0, canvas.width, canvas.height);
	context.drawImage(picture, 0, -Math.round(top * scale));
	picture.close();
	const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.5 });
	return { top, width: canvas.width / scale, height: bottom - top, data: new Uint8Array(await jpeg.arrayBuffer()).toBase64() };
}`;

type PaintedLayer = {
	readonly layerId: string;
	readonly backendNodeId?: number;
	readonly drawsContent: boolean;
	readonly height: number;
};

const tallestLayerOf = (layers: ReadonlyArray<PaintedLayer>, node: number) =>
	Option.fromNullishOr(
		layers
			.filter((layer) => layer.backendNodeId === node && layer.drawsContent)
			.sort((a, b) => b.height - a.height)[0],
	);

/** The tallest layer `node` paints itself into: a region's scrolled contents. */
const regionLayer = (cdp: CDPSession, node: number) =>
	Effect.callback<PaintedLayer, OverscanSkipped>((resume) => {
		const changed = ({
			layers = [],
		}: {
			readonly layers?: ReadonlyArray<PaintedLayer>;
		}) => {
			// The first layers after enable can be of a frame drawn before it, without
			// the nodes that own them.
			if (!layers.some((layer) => layer.backendNodeId !== undefined)) return;
			cdp.off("LayerTree.layerTreeDidChange", changed);
			resume(
				Option.match(tallestLayerOf(layers, node), {
					onNone: () =>
						Effect.fail(new OverscanSkipped({ reason: "no layer of its own" })),
					onSome: Effect.succeed,
				}),
			);
		};
		cdp.on("LayerTree.layerTreeDidChange", changed);
		cdp.send("Page.captureScreenshot", DRAW_ONCE).catch(() => {});
		return Effect.sync(() => cdp.off("LayerTree.layerTreeDidChange", changed));
	});

/**
 * The region's layer replayed at OVERSCAN_SCALE of its `height` in CSS pixels
 * (a layer's own are device pixels), as base64 PNG, with LayerTree on only
 * meanwhile.
 */
const replayLayer = (cdp: CDPSession, node: number, height: number) =>
	Effect.acquireUseRelease(
		Effect.tryPromise(() => cdp.send("LayerTree.enable")),
		() =>
			Effect.gen(function* () {
				const layer = yield* regionLayer(cdp, node).pipe(
					Effect.timeout(LAYERS_WAIT_MS),
				);
				const { snapshotId } = yield* Effect.tryPromise(() =>
					cdp.send("LayerTree.makeSnapshot", { layerId: layer.layerId }),
				);
				const { dataURL } = yield* Effect.tryPromise(() =>
					cdp.send("LayerTree.replaySnapshot", {
						snapshotId,
						scale: (OVERSCAN_SCALE * height) / layer.height,
					}),
				).pipe(
					Effect.ensuring(
						Effect.promise(() =>
							cdp
								.send("LayerTree.releaseSnapshot", { snapshotId })
								.catch(() => {}),
						),
					),
				);
				return dataURL.slice(dataURL.indexOf(",") + 1);
			}),
		() => Effect.promise(() => cdp.send("LayerTree.disable").catch(() => {})),
	);

/**
 * Reads the scroll region a screen either side of where it is, from the layer
 * Chromium painted it into, so the page sees nothing: no resize, scroll or
 * read of its own. Fails for a region without its own layer or taller than
 * OVERSCAN_MAX_HEIGHT.
 */
export const readOverscan = (
	cdp: CDPSession,
	world: number,
): Effect.Effect<Overscan, unknown> =>
	Effect.gen(function* () {
		const { result } = yield* Effect.tryPromise(() =>
			cdp.send("Runtime.evaluate", {
				expression: REGION_OWNER,
				contextId: world,
			}),
		);
		const objectId = result.objectId;
		if (objectId === undefined)
			return yield* new OverscanSkipped({ reason: "no region" });
		return yield* overscanOf(cdp, objectId).pipe(
			Effect.ensuring(
				Effect.promise(() =>
					cdp.send("Runtime.releaseObject", { objectId }).catch(() => {}),
				),
			),
		);
	});

const overscanOf = (cdp: CDPSession, objectId: string) =>
	Effect.gen(function* () {
		const [{ node }, tall] = yield* Effect.tryPromise(() =>
			Promise.all([
				cdp.send("DOM.describeNode", { objectId }),
				cdp.send("Runtime.callFunctionOn", {
					objectId,
					functionDeclaration: SCROLL_HEIGHT,
					returnByValue: true,
				}),
			]),
		);
		const height: number = tall.result.value;
		if (height > OVERSCAN_MAX_HEIGHT)
			return yield* new OverscanSkipped({ reason: "too tall" });
		const png = yield* replayLayer(cdp, node.backendNodeId, height);
		return yield* cutOverscan(cdp, objectId, png);
	});

const cutOverscan = (cdp: CDPSession, objectId: string, png: string) =>
	Effect.gen(function* () {
		const cut = yield* Effect.tryPromise(() =>
			cdp.send("Runtime.callFunctionOn", {
				objectId,
				functionDeclaration: CUT_OVERSCAN,
				arguments: [{ value: png }, { value: OVERSCAN_SCALE }],
				returnByValue: true,
				awaitPromise: true,
			}),
		);
		if (cut.exceptionDetails !== undefined)
			return yield* new UnseenReadFailed({ text: cut.exceptionDetails.text });
		const {
			data,
			...place
		}: { top: number; width: number; height: number; data: string } =
			cut.result.value;
		return { ...place, data: Buffer.from(data, "base64") };
	});

type Modifiers = Extract<BrowserStreamUp, { _tag: "pointer" }>["modifiers"];

/** CDP's modifier bitmask: alt 1, ctrl 2, meta 4, shift 8. */
export const modifierMask = ({ alt, ctrl, meta, shift }: Modifiers) =>
	Number(alt) |
	(Number(ctrl) << 1) |
	(Number(meta) << 2) |
	(Number(shift) << 3);

const MOUSE_EVENT = {
	move: "mouseMoved",
	down: "mousePressed",
	up: "mouseReleased",
} as const;

type KeyInput = Extract<BrowserStreamUp, { _tag: "key" }>;

const MODIFIER_KEYS = [
	["alt", "Alt"],
	["ctrl", "Control"],
	["meta", "Meta"],
	["shift", "Shift"],
] as const;

/**
 * Brings the modifier keys `held` in the page in line with a key's flags, or
 * with the press of a modifier key itself, so one pressed before the viewer
 * took focus, or let go after it lost focus, still counts.
 */
const holdModifiers = async (
	keyboard: Pick<Keyboard, "down" | "up">,
	held: Set<string>,
	{ kind, key, modifiers }: KeyInput,
) => {
	for (const [flag, name] of MODIFIER_KEYS) {
		const down = name === key ? kind === "down" : modifiers[flag];
		if (down === held.has(name)) continue;
		if (down) held.add(name);
		else held.delete(name);
		await keyboard[down ? "down" : "up"](name);
	}
};

/**
 * Presses a key, with the modifiers its flags hold. A character the viewer's
 * layout composed, like Option+3's "£", is typed instead: Playwright's US
 * layout can't press it, and drops the text of any key pressed with Alt.
 */
export const pressKey = async (
	keyboard: Pick<Keyboard, "down" | "up" | "insertText">,
	held: Set<string>,
	input: KeyInput,
): Promise<void> => {
	await holdModifiers(keyboard, held, input);
	const { kind, key, modifiers } = input;
	if (MODIFIER_KEYS.some(([, name]) => name === key)) return;
	const composed =
		[...key].length === 1 &&
		!modifiers.ctrl &&
		!modifiers.meta &&
		(modifiers.alt || key > "~");
	if (!composed) return keyboard[kind](key);
	if (kind === "down") await keyboard.insertText(key);
};

/** Your input that goes straight to the page; copy answers, shown paces frames, and the rest is the registry's. */
export type PageInput = Exclude<
	BrowserStreamUp,
	{
		_tag:
			| "copy"
			| "ack"
			| "wantStats"
			| "decodes"
			| "keyframe"
			| "drawn"
			| "viewerTheme"
			| "viewerSize"
			| "dialogAnswer"
			| "selectChoice";
	}
>;

/** How fast a pinch step's fingers move, in pixels a second. */
const PINCH_SPEED = 100_000;

/**
 * Applies your input to the page; `held` is the modifier keys it holds. Points
 * and distances come in frame pixels, and the page takes them in its view's,
 * which are `zoom` times larger once it is pinch-zoomed.
 */
export const applyInput = (
	page: Page,
	cdp: CDPSession,
	held: Set<string>,
	zoom: number,
	input: PageInput,
): Promise<unknown> => {
	const insertText = ({ text }: { text: string }) =>
		page.keyboard.insertText(text);
	return Match.valueTags(input, {
		pointer: ({ kind, x, y, button, clickCount, modifiers }) =>
			cdp.send("Input.dispatchMouseEvent", {
				type: MOUSE_EVENT[kind],
				x: x / zoom,
				y: y / zoom,
				button,
				clickCount,
				modifiers: modifierMask(modifiers),
			}),
		wheel: ({ x, y, deltaX, deltaY, modifiers }) =>
			cdp.send("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x: x / zoom,
				y: y / zoom,
				deltaX: deltaX / zoom,
				deltaY: deltaY / zoom,
				modifiers: modifierMask(modifiers),
			}),
		pinch: ({ x, y, scale, source }) =>
			cdp.send("Input.synthesizePinchGesture", {
				x: x / zoom,
				y: y / zoom,
				scaleFactor: scale,
				gestureSourceType: source,
				// Fast enough that a step lands in a few frames, before the viewer sends the next.
				relativeSpeed: PINCH_SPEED,
			}),
		key: (input) => pressKey(page.keyboard, held, input),
		text: insertText,
		paste: insertText,
		composition: ({ kind, text }) =>
			kind === "end"
				? cdp.send("Input.insertText", { text })
				: cdp.send("Input.imeSetComposition", {
						text,
						selectionStart: text.length,
						selectionEnd: text.length,
					}),
	});
};

/** The focused element, inside whichever frame holds focus. */
const deepestFocus = async (frame: Frame): Promise<ElementHandle<Element>> => {
	const handle = await frame.evaluateHandle(() => document.activeElement);
	const element = handle.asElement() as ElementHandle<Element>;
	const inner = await element.contentFrame();
	return inner === null ? element : deepestFocus(inner);
};

interface Focusable {
	readonly tagName: string;
	readonly isContentEditable?: boolean;
	readonly readOnly?: boolean;
	readonly disabled?: boolean;
	readonly type?: string;
}

/** Whether typing goes into the element, so a phone should raise its keyboard. */
export function takesTyping(element: Focusable): boolean {
	if (element.isContentEditable === true) return true;
	if (element.readOnly === true || element.disabled === true) return false;
	if (element.tagName === "TEXTAREA") return true;
	const notTyped = [
		"button",
		"checkbox",
		"color",
		"file",
		"hidden",
		"image",
		"radio",
		"range",
		"reset",
		"submit",
	];
	return element.tagName === "INPUT" && !notTyped.includes(element.type ?? "");
}

type EditableFocus = Extract<BrowserStreamDown, { _tag: "editableFocus" }>;

export const focusReport = (
	typing: boolean,
	box: { x: number; y: number; width: number; height: number } | null,
): EditableFocus =>
	typing && box !== null
		? { _tag: "editableFocus", focused: true, rect: box }
		: { _tag: "editableFocus", focused: typing };

/** Whether the page has an editable field focused, and its box in the viewport. */
export const editableFocus = async (page: Page) => {
	const element = await deepestFocus(page.mainFrame());
	return focusReport(
		await element.evaluate(takesTyping),
		await element.boundingBox(),
	);
};

/** The text selected in a focused field, or else in its document. */
export function selectionIn(element: Element): string {
	if (
		element instanceof HTMLInputElement ||
		element instanceof HTMLTextAreaElement
	)
		return element.value.slice(
			element.selectionStart ?? 0,
			element.selectionEnd ?? 0,
		);
	return element.ownerDocument.getSelection()?.toString() ?? "";
}

export const selectedText = async (page: Page) =>
	(await deepestFocus(page.mainFrame())).evaluate(selectionIn);

/** Called from every frame of every tab page whenever focus moves. */
export const FOCUS_BINDING = "__conduitFocusChanged";
export const WATCH_FOCUS = `for (const type of ["focusin", "focusout"]) addEventListener(type, () => globalThis.${FOCUS_BINDING}?.(), true);`;

/** Called from each tab page's top frame when the fields in view move. */
export const FIELDS_BINDING = "__conduitFieldsShown";
/** At most this many fields' boxes reach a viewer. */
export const FIELDS_SHOWN = 50;
export const WATCH_FIELDS = `(() => {
	if (window !== top) return;
	const takesTyping = ${takesTyping};
	let sent = "";
	let timer;
	const send = () => {
		timer = undefined;
		const rects = [];
		// In frame pixels: the box within the pinch-zoomed view, scaled by its zoom.
		const { offsetLeft, offsetTop, width: viewWidth, height: viewHeight, scale } = visualViewport;
		for (const element of document.querySelectorAll("input, textarea, [contenteditable]")) {
			const box = element.getBoundingClientRect();
			const { width, height } = box;
			const x = box.x - offsetLeft;
			const y = box.y - offsetTop;
			const inView = width > 0 && height > 0 && x < viewWidth && y < viewHeight && x + width > 0 && y + height > 0;
			if (inView && takesTyping(element)) rects.push({ x: Math.round(x * scale), y: Math.round(y * scale), width: Math.round(width * scale), height: Math.round(height * scale) });
			if (rects.length === ${FIELDS_SHOWN}) break;
		}
		const next = JSON.stringify(rects);
		if (next !== sent) globalThis.${FIELDS_BINDING}?.(rects);
		sent = next;
	};
	const soon = () => { timer ??= setTimeout(send, 50); };
	for (const type of ["scroll", "resize", "input", "focusin", "load", "transitionend"]) addEventListener(type, soon, true);
	for (const type of ["scroll", "resize"]) visualViewport.addEventListener(type, soon);
	new MutationObserver(soon).observe(document, { subtree: true, childList: true, attributes: true });
	soon();
})();`;

/**
 * Called from every frame of every tab page once a select whose menu would
 * open takes focus. Chromium draws no menu headless, so the hook keeps the
 * page from trying and the viewer draws one instead. A list box shows its own
 * options.
 */
export const SELECT_BINDING = "__conduitSelectOpened";
export const WATCH_SELECTS = `(() => {
	const open = (event, select) => {
		if (select.multiple || select.size > 1 || select.disabled) return;
		event.preventDefault();
		select.focus();
		globalThis.${SELECT_BINDING}?.();
	};
	addEventListener("mousedown", (event) => {
		const select = event.button === 0 && event.target instanceof Element ? event.target.closest("select") : null;
		if (select !== null) open(event, select);
	}, true);
	addEventListener("keydown", (event) => {
		const opens = event.key === " " || event.key === "F4" || (event.altKey && (event.key === "ArrowDown" || event.key === "ArrowUp"));
		if (opens && event.target instanceof HTMLSelectElement) open(event, event.target);
	}, true);
})();`;

/** The select focused in `frame`, whose menu just opened. */
export const focusedSelect = async (frame: Frame) => {
	const focused = await frame.evaluateHandle(activeSelect);
	const select = focused.asElement();
	if (select === null) await focused.dispose();
	return select;
};

export function activeSelect() {
	return document.activeElement instanceof HTMLSelectElement
		? document.activeElement
		: null;
}

export function selectOptions(select: HTMLSelectElement) {
	return {
		multiple: select.multiple,
		options: [...select.options].map((option) => ({
			value: option.value,
			label: option.label,
			selected: option.selected,
			// An option in a disabled group is disabled too.
			disabled: option.matches(":disabled"),
		})),
	};
}

/** Picks `values` in the select, firing input and change as a choice from its menu would. */
export function chooseOptions(
	select: HTMLSelectElement,
	values: readonly string[],
) {
	const chosen = () =>
		[...select.selectedOptions].map((option) => option.value).join("\n");
	const before = chosen();
	for (const option of select.options)
		option.selected = values.includes(option.value);
	if (chosen() === before) return;
	select.dispatchEvent(new Event("input", { bubbles: true }));
	select.dispatchEvent(new Event("change", { bubbles: true }));
}

export const history = async (cdp: CDPSession) => {
	const { currentIndex, entries } = await cdp.send("Page.getNavigationHistory");
	return {
		canGoBack: currentIndex > 0,
		canGoForward: currentIndex < entries.length - 1,
	};
};

/** Where a tab is, for its viewers: whether it crashed, and why its last navigation was refused. */
export const navigationReport = (
	entry: { url: string; title: string; loading: boolean; crashed: boolean },
	moves: { canGoBack: boolean; canGoForward: boolean },
	refused: { host: string; port: number; reason: string } | undefined,
): BrowserStreamDown => ({
	_tag: "navigation",
	url: entry.url,
	title: entry.title,
	loading: entry.loading,
	...moves,
	...(entry.crashed ? { crashed: true } : {}),
	...(refused === undefined ? {} : { refused }),
});

/** The color scheme the page emulates; null leaves it to the page. */
export const colorSchemeFor = (
	appearance: BrowserTabAppearance,
	viewerTheme: "light" | "dark" | undefined,
): "light" | "dark" | null => {
	if (appearance === "follow") return viewerTheme ?? null;
	return appearance === "page" ? null : appearance;
};

/** The size the tab takes; Fill waits for a full viewer to report one. */
export const viewportSize = (
	viewport: BrowserViewport,
	fill: { width: number; height: number } | undefined,
) => {
	switch (viewport._tag) {
		case "fill":
			return fill;
		case "preset":
			return BROWSER_VIEWPORT_PRESETS[viewport.preset];
		case "size":
			return { width: viewport.width, height: viewport.height };
	}
};

const DEFAULT_PORT: Readonly<Record<string, number>> = {
	"http:": 80,
	"https:": 443,
};

/**
 * host:port -> the reason the session network policy refused it, and when, as
 * a count of refusals seen.
 */
export interface RecentRefusals {
	seen: number;
	readonly byEndpoint: Map<string, { reason: string; at: number }>;
}

const RECENT_REFUSALS_MAX = 64;

// The policy refuses these only for a page's own requests, never a navigation.
const REQUEST_ONLY_REASONS = new Set([
	"public-initiator",
	"unsupported-request",
]);

/** Keeps each refused host's newest reason, forgetting the oldest past the cap. */
export const rememberRefusals = (
	recent: RecentRefusals,
	refusals: Iterable<{ host: string; port: number; reason: string }>,
) => {
	const { byEndpoint } = recent;
	for (const { host, port, reason } of refusals) {
		if (REQUEST_ONLY_REASONS.has(reason)) continue;
		const key = `${host}:${port}`;
		recent.seen += 1;
		byEndpoint.delete(key);
		byEndpoint.set(key, { reason, at: recent.seen });
	}
	for (const key of [...byEndpoint.keys()].slice(
		0,
		Math.max(byEndpoint.size - RECENT_REFUSALS_MAX, 0),
	))
		byEndpoint.delete(key);
};

/**
 * The refusal behind a failed navigation to `url`: one of its host that came
 * after the navigation started, when `recent.seen` stood at `since`.
 */
export const refusalOf = (
	url: string,
	recent: RecentRefusals,
	since: number,
) => {
	const parsed = URL.parse(url);
	if (parsed === null) return undefined;
	const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
	const port = Number(parsed.port) || (DEFAULT_PORT[parsed.protocol] ?? 0);
	const refusal = recent.byEndpoint.get(`${host}:${port}`);
	return refusal === undefined || refusal.at <= since
		? undefined
		: { host, port, reason: refusal.reason };
};

interface NavigationRequest {
	readonly isNavigationRequest: () => boolean;
	readonly frame: () => { readonly parentFrame: () => unknown };
}

/** A top-level navigation; a service worker's request has no frame to ask. */
export const pageNavigation = (request: NavigationRequest) => {
	try {
		return (
			request.isNavigationRequest() && request.frame().parentFrame() === null
		);
	} catch {
		return false;
	}
};

/** A top-level navigation that failed, not one a newer navigation cut short. */
export const failedPageNavigation = (
	request: NavigationRequest & {
		readonly failure: () => { readonly errorText: string } | null;
	},
) =>
	pageNavigation(request) &&
	request.failure()?.errorText !== "net::ERR_ABORTED";

/** A Chromium error page keeps the URL that failed in its place. */
export const shownUrl = (url: string): { url?: string } =>
	url.startsWith("chrome-error:") ? {} : { url };
