// What a Browser Tab's stream does to and reads from its page: the screencast,
// your input, and the focused field. The functions handed to `evaluate` run
// inside the page, so they close over nothing in this module.

import { Match } from "effect";
import type {
	CDPSession,
	ElementHandle,
	Frame,
	Keyboard,
	Page,
} from "playwright-core";
import type {
	BrowserStreamDown,
	BrowserStreamUp,
	BrowserTabAppearance,
	BrowserViewerKind,
	BrowserViewport,
} from "../../../contracts/browser.js";
import { BROWSER_VIEWPORT_PRESETS } from "../../../contracts/page-constants.js";

export type ScreencastMode = "full" | "thumbnail";

/** No screencast without viewers; thumbnails alone get a smaller, cheaper one. */
export const screencastMode = (
	kinds: readonly BrowserViewerKind[],
): ScreencastMode | undefined => {
	if (kinds.length === 0) return undefined;
	return kinds.every((kind) => kind === "thumbnail") ? "thumbnail" : "full";
};

const SCREENCAST = {
	full: { format: "jpeg", quality: 80 },
	thumbnail: { format: "jpeg", quality: 50, maxWidth: 480, maxHeight: 480 },
} as const;

/** Restarts the page's screencast in `mode`, or stops it. */
export const recast = async (
	cdp: CDPSession,
	mode: ScreencastMode | undefined,
) => {
	await cdp.send("Page.stopScreencast");
	if (mode !== undefined)
		await cdp.send("Page.startScreencast", SCREENCAST[mode]);
};

/** Acknowledges each frame as it arrives, so Chromium keeps casting. */
export const onFrames = (
	cdp: CDPSession,
	emit: (frame: Extract<BrowserStreamDown, { _tag: "frame" }>) => void,
) =>
	cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
		cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
		emit({
			_tag: "frame",
			data,
			width: Math.round(metadata.deviceWidth),
			height: Math.round(metadata.deviceHeight),
		});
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

/**
 * Presses a key. A character the viewer's layout composed, like Option+3's
 * "£", is typed instead: Playwright's US layout can't press it, and drops the
 * text of any key pressed with Alt.
 */
export const pressKey = (
	keyboard: Pick<Keyboard, "down" | "up" | "insertText">,
	{ kind, key, modifiers }: Extract<BrowserStreamUp, { _tag: "key" }>,
): Promise<void> => {
	const composed =
		[...key].length === 1 &&
		!modifiers.ctrl &&
		!modifiers.meta &&
		(modifiers.alt || key > "~");
	if (!composed) return keyboard[kind](key);
	return kind === "down" ? keyboard.insertText(key) : Promise.resolve();
};

/** Your input that goes straight to the page; copy answers, and the rest is the registry's. */
export type PageInput = Exclude<
	BrowserStreamUp,
	{ _tag: "copy" | "viewerTheme" | "viewerSize" }
>;

/** Applies your input to the page. Playwright tracks held modifier keys itself. */
export const applyInput = (
	page: Page,
	cdp: CDPSession,
	input: PageInput,
): Promise<unknown> => {
	const insertText = ({ text }: { text: string }) =>
		page.keyboard.insertText(text);
	const nothing = () => Promise.resolve();
	return Match.valueTags(input, {
		pointer: ({ kind, x, y, button, clickCount, modifiers }) =>
			cdp.send("Input.dispatchMouseEvent", {
				type: MOUSE_EVENT[kind],
				x,
				y,
				button,
				clickCount,
				modifiers: modifierMask(modifiers),
			}),
		wheel: ({ x, y, deltaX, deltaY, modifiers }) =>
			cdp.send("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x,
				y,
				deltaX,
				deltaY,
				modifiers: modifierMask(modifiers),
			}),
		key: (input) => pressKey(page.keyboard, input),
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
		// Select menus and dialogs arrive with their stand-ins.
		selectChoice: nothing,
		dialogAnswer: nothing,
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

export const history = async (cdp: CDPSession) => {
	const { currentIndex, entries } = await cdp.send("Page.getNavigationHistory");
	return {
		canGoBack: currentIndex > 0,
		canGoForward: currentIndex < entries.length - 1,
	};
};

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

/** host:port -> the reason the session network policy refused it. */
export type RecentRefusals = Map<string, string>;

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
	for (const { host, port, reason } of refusals) {
		if (REQUEST_ONLY_REASONS.has(reason)) continue;
		const key = `${host}:${port}`;
		recent.delete(key);
		recent.set(key, reason);
	}
	for (const key of [...recent.keys()].slice(
		0,
		Math.max(recent.size - RECENT_REFUSALS_MAX, 0),
	))
		recent.delete(key);
};

const endpointOf = (url: string) => {
	const parsed = URL.parse(url);
	if (parsed === null) return undefined;
	const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
	const port = Number(parsed.port) || (DEFAULT_PORT[parsed.protocol] ?? 0);
	return { host, port, key: `${host}:${port}` };
};

/** The refusal behind a failed navigation to `url`, if the policy refused its host. */
export const refusalOf = (url: string, recent: RecentRefusals) => {
	const endpoint = endpointOf(url);
	const reason = endpoint && recent.get(endpoint.key);
	return endpoint === undefined || reason === undefined
		? undefined
		: { host: endpoint.host, port: endpoint.port, reason };
};

/** A new navigation to `url` can only be explained by a refusal that follows it. */
export const forgetRefusal = (url: string, recent: RecentRefusals) => {
	const endpoint = endpointOf(url);
	if (endpoint !== undefined) recent.delete(endpoint.key);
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
