/**
 * The shared shapes for Browser Tabs and the Browser Tools: typed ids, the
 * tagged refs on a conduit tool's completed event, the tab stream socket's
 * messages, the tab list entry and each Browser Tool's declaration. Numbers
 * come from page-constants.
 */

import { Option, Schema } from "effect";
import { PageId, PreviewId } from "./page.js";
import {
	BROWSER_ACTION_TIMEOUT_MS,
	BROWSER_EVALUATE_MAX_RESULT_BYTES,
	BROWSER_SNAPSHOT_MAX_CHARS,
	BROWSER_TAB_IDLE_CLOSE_MS,
	BROWSER_TABS_PER_SESSION_MAX,
	BROWSER_VIEWPORT_MAX_PX,
	BROWSER_VIEWPORT_MIN_PX,
	BROWSER_VIEWPORT_PRESETS,
	BROWSER_WAIT_MAX_MS,
} from "./page-constants.js";

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const BrowserTabId = Schema.NonEmptyString.pipe(
	Schema.brand("BrowserTabId"),
);
export type BrowserTabId = typeof BrowserTabId.Type;

export const PageVisitId = Schema.NonEmptyString.pipe(
	Schema.brand("PageVisitId"),
);
export type PageVisitId = typeof PageVisitId.Type;

/**
 * The ids a conduit tool's result carries, parsed once at entry onto its
 * completed event. Readers switch on the tag, never on the tool name.
 */
export const ToolRefs = Schema.Union([
	Schema.TaggedStruct("page", { pageId: PageId }),
	Schema.TaggedStruct("preview", { previewId: PreviewId }),
	Schema.TaggedStruct("browserTab", {
		tabId: BrowserTabId,
		visitId: PageVisitId,
	}),
]);
export type ToolRefs = typeof ToolRefs.Type;

export const BrowserToolName = Schema.Literals([
	"browser_status",
	"browser_open",
	"browser_navigate",
	"browser_snapshot",
	"browser_act",
	"browser_evaluate",
	"browser_wait_for",
	"browser_dialog",
	"browser_resize",
	"browser_set_appearance",
	"browser_list",
	"browser_close",
]);
export type BrowserToolName = typeof BrowserToolName.Type;

/** Who controls a tab. Only opening a tab and the toggle set it. */
export const BrowserDriver = Schema.Literals(["agent", "user"]);
export type BrowserDriver = typeof BrowserDriver.Type;

/** A tab's one appearance setting: the page's own default, conduit's theme, or fixed. */
export const BrowserTabAppearance = Schema.Literals([
	"page",
	"follow",
	"light",
	"dark",
]);
export type BrowserTabAppearance = typeof BrowserTabAppearance.Type;

export const BrowserViewportPreset = Schema.Literals([
	"phone",
	"tablet",
	"desktop",
]);
export type BrowserViewportPreset = typeof BrowserViewportPreset.Type;

const ViewportSide = Schema.Int.check(
	Schema.isBetween({
		minimum: BROWSER_VIEWPORT_MIN_PX,
		maximum: BROWSER_VIEWPORT_MAX_PX,
	}),
);

const FillViewport = Schema.TaggedStruct("fill", {});
const PresetViewport = Schema.TaggedStruct("preset", {
	preset: BrowserViewportPreset,
});

/**
 * Fill takes the size of the full viewer that last attached or resized; an
 * explicit size or preset holds until Fill is chosen again.
 */
export const BrowserViewport = Schema.Union([
	FillViewport,
	PresetViewport,
	Schema.TaggedStruct("size", { width: ViewportSide, height: ViewportSide }),
]);
export type BrowserViewport = typeof BrowserViewport.Type;

/** The viewports you can pick in a tab's viewer; only the agent sets a size. */
export const BrowserViewportChoice = Schema.Union([
	FillViewport,
	PresetViewport,
]);

const UrlTarget = Schema.TaggedStruct("url", { url: Schema.NonEmptyString });
/** One of the session's Servers, by its loopback port. */
const ServerTarget = Schema.TaggedStruct("server", {
	port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
});

/** Where a new tab opens. */
export const BrowserOpenTarget = Schema.Union([UrlTarget, ServerTarget]);
export type BrowserOpenTarget = typeof BrowserOpenTarget.Type;

export const BrowserNavigation = Schema.Union([
	UrlTarget,
	ServerTarget,
	Schema.TaggedStruct("back", {}),
	Schema.TaggedStruct("forward", {}),
	Schema.TaggedStruct("reload", {}),
]);
export type BrowserNavigation = typeof BrowserNavigation.Type;

/** A page dialog waiting for an answer. Only you can accept an HTTP sign-in: credentials are yours. */
export const PageDialog = Schema.Struct({
	dialogId: Schema.String,
	kind: Schema.Literals([
		"alert",
		"confirm",
		"prompt",
		"beforeunload",
		"httpAuth",
	]),
	message: Schema.String,
	defaultValue: Schema.optionalKey(Schema.String),
});

export type PageDialog = typeof PageDialog.Type;

/** One tab in the tab list stream, which every project's clients receive. */
export const BrowserTabEntry = Schema.Struct({
	tabId: BrowserTabId,
	projectSlug: Schema.String,
	sessionId: Schema.String,
	/** The tab's latest Page Visit; null until the agent opens or navigates it. */
	visitId: Schema.NullOr(PageVisitId),
	url: Schema.String,
	/**
	 * Set while the agent has never used the tab, so your browser may show its page itself; what you
	 * do there never reaches the agent's. Null for a popup, whose opener may be waiting for it.
	 */
	yours: Schema.NullOr(
		Schema.Struct({
			/** Where you last sent the tab. */
			sentUrl: Schema.String,
			/** The page that answered, past any redirect; the page's own links leave it alone. */
			landed: Schema.NullOr(
				Schema.Struct({ url: Schema.String, frameable: Schema.Boolean }),
			),
		}),
	),
	/** Whether the page at `url` lets conduit frame it, by its own headers; false until it loads. */
	frameable: Schema.Boolean,
	title: Schema.String,
	loading: Schema.Boolean,
	/** The Page Browser died under the tab; it stays listed until it is closed or reaped. */
	crashed: Schema.Boolean,
	driver: BrowserDriver,
	driverEpoch: NonNegativeInt,
	appearance: BrowserTabAppearance,
	viewport: BrowserViewport,
	/** Holds the page until it is answered; actions wait for it. */
	dialog: Schema.optionalKey(PageDialog),
});
export type BrowserTabEntry = typeof BrowserTabEntry.Type;

// The tab stream socket: one tab's frames down and your input up, beside the
// RPC socket. Coordinates are CSS pixels in the tab's viewport.

/** A full viewer may resize the tab; mini-players and thumbnails only scale its frames. */
export const BrowserViewerKind = Schema.Literals(["full", "mini", "thumbnail"]);
export type BrowserViewerKind = typeof BrowserViewerKind.Type;

/** The stream route, beside the RPC socket's `/rpc`. */
export const BROWSER_STREAM_PATH = "/browser-stream";

/**
 * The stream's message format, which a page sends as it attaches. A page built
 * for another, one loaded before the daemon updated, is refused with
 * BROWSER_STREAM_STALE and asked to reload.
 */
export const BROWSER_STREAM_FORMAT = "5";
export const BROWSER_STREAM_STALE = 4426;

/** The picture codecs a viewer can decode. */
export const BrowserCodec = Schema.Literals(["jpeg", "h264"]);
export type BrowserCodec = typeof BrowserCodec.Type;

/** The stream route's query parameters. */
export const BrowserStreamAttach = Schema.Struct({
	tabId: BrowserTabId,
	viewer: BrowserViewerKind,
	format: Schema.optionalKey(Schema.String),
});
export type BrowserStreamAttach = typeof BrowserStreamAttach.Type;

const Point = { x: Schema.Finite, y: Schema.Finite };
const Rect = Schema.Struct({
	...Point,
	width: Schema.Finite,
	height: Schema.Finite,
});

/** What a page's field watcher sends: untrusted until decoded. */
export const PageFields = Schema.Array(Rect);

export const SelectMenu = Schema.Struct({
	selectId: Schema.String,
	multiple: Schema.Boolean,
	/** The select element's box, to draw the stand-in beside. */
	anchor: Rect,
	options: Schema.Array(
		Schema.Struct({
			value: Schema.String,
			label: Schema.String,
			selected: Schema.Boolean,
			disabled: Schema.Boolean,
		}),
	),
});
export type SelectMenu = typeof SelectMenu.Type;

/**
 * What a screencast frame says about itself. `seq` counts the tab's frames.
 * `width` and `height` are the viewport it was taken at, and `zoom` the page's
 * pinch zoom: frame pixels per page pixel, which every point and distance a
 * viewer sends is divided by. `scrollX` and `scrollY` are where the scroll
 * region had scrolled to, in page pixels: the page, or the inner panel the
 * scroll map names. `maxScrollY` is how far it can scroll, when known. `epoch`
 * changes when the page lays out afresh: a navigation, a new viewport size or
 * a new scroll region. `tier` is `moving` for the smaller, rougher frames sent
 * while the page moves, `sharp` otherwise. `codec` is how its picture is
 * coded: H.264 while it moves, for a viewer that decodes it, and JPEG
 * otherwise. `key` is whether it decodes alone, as every JPEG does.
 */
export const BrowserFrameHeader = Schema.Struct({
	seq: NonNegativeInt,
	width: NonNegativeInt,
	height: NonNegativeInt,
	zoom: Schema.Finite,
	scrollX: Schema.Finite,
	scrollY: Schema.Finite,
	maxScrollY: Schema.optionalKey(Schema.Finite),
	epoch: NonNegativeInt,
	tier: Schema.Literals(["moving", "sharp"]),
	codec: BrowserCodec,
	key: Schema.Boolean,
});
export type BrowserFrameHeader = typeof BrowserFrameHeader.Type;

/**
 * Where an overscan sits: `top` is where it starts in its region's scroll, and
 * `width` and `height` its size there, in page pixels; its JPEG is smaller.
 */
const BrowserOverscanHeader = Schema.Struct({
	epoch: NonNegativeInt,
	top: Schema.Finite,
	width: Schema.Finite,
	height: Schema.Finite,
});

/**
 * What the socket sends a viewer. Each member owns one slot, keyed by its
 * `_tag`: the newest of a tag replaces the last, and null clears it. Copied
 * text is the exception: every copy gets its own answer, in order.
 */
export const BrowserStreamDown = Schema.Union([
	/** A screencast JPEG, sent as a binary message: see encodeBrowserPicture. */
	Schema.TaggedStruct("frame", {
		...BrowserFrameHeader.fields,
		data: Schema.Uint8Array,
	}),
	/**
	 * The scroll region a screen either side of where it settled, as Chromium
	 * painted it, for a viewer to show where you drag before a frame does. Sent
	 * as bytes like a frame, but never paced or acked.
	 */
	Schema.TaggedStruct("overscan", {
		...BrowserOverscanHeader.fields,
		data: Schema.Uint8Array,
	}),
	/**
	 * Sent just ahead of a frame when none is on its way. Its ack against the
	 * frame's says how long the link took to carry the frame.
	 */
	Schema.TaggedStruct("probe", { seq: NonNegativeInt }),
	/**
	 * Stream stats, once a second while the viewer asks for them: each frame
	 * drawn since the last, with where its time went from Chromium's paint to
	 * the screen (ms): `page` until the daemon had it framed and ready to send
	 * (a panel's region read included), `wait` until pacing let it go, `link`
	 * crossing to the viewer, `phone` until it was drawn. `paints` are
	 * when Chromium painted each frame since the last, and `onTheWay` the frames
	 * sent but not yet acked. `roundTripMs` is the link's shortest recent round
	 * trip; once its crossings were timed, `bytesPerMs` is its rate and
	 * `budgetBytes` the bytes it may have on the way. `decodes` is what the
	 * viewer said it decodes, `codec` how the last frame sent was coded, and
	 * `videoOff` why a viewer that decodes H.264 gets JPEG. With video on,
	 * `videoKbps` is its bitrate cap, none while the link keeps up, and
	 * `keyframes` how many it has sent. Times are the
	 * daemon's epoch ms.
	 */
	Schema.TaggedStruct("stats", {
		drawn: Schema.Array(
			Schema.Struct({
				at: Schema.Finite,
				bytes: NonNegativeInt,
				page: Schema.Finite,
				wait: Schema.Finite,
				link: Schema.Finite,
				phone: Schema.Finite,
			}),
		),
		paints: Schema.Array(Schema.Finite),
		onTheWay: NonNegativeInt,
		roundTripMs: Schema.optionalKey(Schema.Finite),
		bytesPerMs: Schema.optionalKey(Schema.Finite),
		budgetBytes: Schema.optionalKey(Schema.Finite),
		decodes: Schema.optionalKey(Schema.Array(BrowserCodec)),
		codec: Schema.optionalKey(BrowserCodec),
		videoOff: Schema.optionalKey(Schema.String),
		videoKbps: Schema.optionalKey(NonNegativeInt),
		keyframes: Schema.optionalKey(NonNegativeInt),
	}),
	Schema.TaggedStruct("agentPointer", Point),
	Schema.TaggedStruct("driver", {
		driver: BrowserDriver,
		epoch: NonNegativeInt,
	}),
	/**
	 * Whether the page has focused an editable field, so a phone raises its
	 * keyboard, and the field's box. Sent when focus changes and after every
	 * pointer up, so a viewer that focused its own input during a tap (as iOS
	 * needs to raise the keyboard) can blur it when the tap focused nothing.
	 */
	Schema.TaggedStruct("editableFocus", {
		focused: Schema.Boolean,
		rect: Schema.optionalKey(Rect),
	}),
	/**
	 * The boxes of the fields in view, in the top frame. A phone tap on one
	 * focuses the viewer's input inside the tap, the only time iOS raises the
	 * keyboard, before the page can report what the tap focused.
	 */
	Schema.TaggedStruct("fields", { rects: PageFields }),
	/**
	 * Where the page scrolls, read once it settles, in frame pixels, for the
	 * frames of the same epoch: the region that scrolls (the page, or the
	 * largest inner panel when the page itself can't) and the fixed or stuck
	 * bands over it, which hold still while it moves.
	 */
	Schema.TaggedStruct("scrollMap", {
		epoch: NonNegativeInt,
		scroller: Schema.Literals(["page", "panel"]),
		region: Rect,
		bands: Schema.Array(Rect),
	}),
	Schema.TaggedStruct("selectMenu", { menu: Schema.NullOr(SelectMenu) }),
	Schema.TaggedStruct("dialog", { dialog: Schema.NullOr(PageDialog) }),
	/** The page's selection, in answer to a copy request. */
	Schema.TaggedStruct("copied", { text: Schema.String }),
	Schema.TaggedStruct("navigation", {
		url: Schema.String,
		title: Schema.String,
		loading: Schema.Boolean,
		canGoBack: Schema.Boolean,
		canGoForward: Schema.Boolean,
		/** The page, or the Page Browser under it, crashed; it stays so until the tab is reopened. */
		crashed: Schema.optionalKey(Schema.Literal(true)),
		/** The session network policy refused this top-level navigation, so the page shows why instead. */
		refused: Schema.optionalKey(
			Schema.Struct({
				host: Schema.String,
				port: Schema.Int,
				/** The policy's reason code, such as other-session-server. */
				reason: Schema.NonEmptyString,
			}),
		),
	}),
]);
export type BrowserStreamDown = typeof BrowserStreamDown.Type;
export type BrowserFrame = Extract<BrowserStreamDown, { _tag: "frame" }>;
export type BrowserStreamStats = Extract<BrowserStreamDown, { _tag: "stats" }>;
/** The messages that carry a JPEG, and go as bytes. */
export type BrowserPicture = Extract<
	BrowserStreamDown,
	{ _tag: "frame" | "overscan" }
>;

const PICTURE_TAGS: ReadonlySet<BrowserStreamDown["_tag"]> = new Set([
	"frame",
	"overscan",
]);

export const isBrowserPicture = (
	message: BrowserStreamDown,
): message is BrowserPicture => PICTURE_TAGS.has(message._tag);

const decodePictureHeader = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Union([
			Schema.TaggedStruct("frame", BrowserFrameHeader.fields),
			Schema.TaggedStruct("overscan", BrowserOverscanHeader.fields),
		]),
	),
);

/** A picture as one binary message: its header's length (u32, big-endian), the header as JSON, then the JPEG. */
export const encodeBrowserPicture = ({
	data,
	...header
}: BrowserPicture): Uint8Array => {
	const head = new TextEncoder().encode(JSON.stringify(header));
	const message = new Uint8Array(4 + head.length + data.length);
	new DataView(message.buffer).setUint32(0, head.length);
	message.set(head, 4);
	message.set(data, 4 + head.length);
	return message;
};

/** A binary message's picture, if it holds one. */
export const decodeBrowserPicture = (message: Uint8Array) => {
	const view = new DataView(message.buffer, message.byteOffset);
	const end = message.length < 4 ? Number.NaN : 4 + view.getUint32(0);
	return decodePictureHeader(
		end <= message.length
			? new TextDecoder().decode(message.subarray(4, end))
			: "",
	).pipe(
		Option.map(
			(header): BrowserPicture => ({ ...header, data: message.subarray(end) }),
		),
	);
};

const Modifiers = Schema.Struct({
	alt: Schema.Boolean,
	ctrl: Schema.Boolean,
	meta: Schema.Boolean,
	shift: Schema.Boolean,
});

/** What a viewer sends. The daemon drops input unless you drive. */
export const BrowserStreamUp = Schema.Union([
	Schema.TaggedStruct("pointer", {
		kind: Schema.Literals(["move", "down", "up"]),
		...Point,
		button: Schema.Literals(["none", "left", "middle", "right"]),
		clickCount: NonNegativeInt,
		modifiers: Modifiers,
	}),
	Schema.TaggedStruct("wheel", {
		...Point,
		deltaX: Schema.Finite,
		deltaY: Schema.Finite,
		modifiers: Modifiers,
	}),
	/** Zooms the page by `scale` about a point, as two fingers (`touch`) or a trackpad (`mouse`) pinch. */
	Schema.TaggedStruct("pinch", {
		...Point,
		scale: Schema.Finite,
		source: Schema.Literals(["touch", "mouse"]),
	}),
	/** `key` and `code` as in a KeyboardEvent. */
	Schema.TaggedStruct("key", {
		kind: Schema.Literals(["down", "up"]),
		key: Schema.String,
		code: Schema.String,
		modifiers: Modifiers,
	}),
	Schema.TaggedStruct("text", { text: Schema.String }),
	Schema.TaggedStruct("composition", {
		kind: Schema.Literals(["start", "update", "end"]),
		text: Schema.String,
	}),
	Schema.TaggedStruct("paste", { text: Schema.String }),
	Schema.TaggedStruct("copy", {}),
	/** The viewer has the frame or probe numbered `seq`, so more may go: frames never queue up on a slow link. */
	Schema.TaggedStruct("ack", { seq: NonNegativeInt }),
	/** The picture codecs the viewer decodes; until it says, JPEG alone. */
	Schema.TaggedStruct("decodes", { codecs: Schema.Array(BrowserCodec) }),
	/** The viewer's video decoder lost its place: the next moving frame starts a keyframe. */
	Schema.TaggedStruct("keyframe", {}),
	/** Start or stop the viewer's stream stats. */
	Schema.TaggedStruct("wantStats", { on: Schema.Boolean }),
	/** While stats are on: the viewer drew frame `seq` `heldMs` after it arrived. */
	Schema.TaggedStruct("drawn", { seq: NonNegativeInt, heldMs: Schema.Finite }),
	/** null dismisses the menu unchanged. */
	Schema.TaggedStruct("selectChoice", {
		selectId: Schema.String,
		values: Schema.NullOr(Schema.Array(Schema.String)),
	}),
	/** Only you can accept an HTTP sign-in, with your credentials. */
	Schema.TaggedStruct("dialogAnswer", {
		dialogId: Schema.String,
		accept: Schema.Boolean,
		promptText: Schema.optionalKey(Schema.String),
		signIn: Schema.optionalKey(
			Schema.Struct({ username: Schema.String, password: Schema.String }),
		),
	}),
	/** The viewer's theme, which a tab set to follow takes. */
	Schema.TaggedStruct("viewerTheme", {
		theme: Schema.Literals(["light", "dark"]),
	}),
	/** A full viewer's size, which a tab in Fill takes. */
	Schema.TaggedStruct("viewerSize", {
		width: ViewportSide,
		height: ViewportSide,
	}),
]);
export type BrowserStreamUp = typeof BrowserStreamUp.Type;

// The Browser Tools' declarations. Each joins the conduit tool list when its
// ticket ships it.

const seconds = (ms: number) => `${ms / 1000} s`;

const TAB_ID = {
	type: "string",
	minLength: 1,
	description: "The tab's id, from browser_open or browser_list.",
} as const;

/** Every tool but browser_open, browser_list and browser_status names its tab. */
const tabInput = <P extends Record<string, object>>(
	properties: P,
	required: ReadonlyArray<keyof P & string> = [],
) =>
	({
		type: "object",
		properties: { tabId: TAB_ID, ...properties },
		required: ["tabId", ...required],
		additionalProperties: false,
	}) as const;

const NAMED_TAB =
	"Name the tab by its id: there is no current tab, and an unknown id gets the session's tabs back.";
const REFUSED_WHILE_USER_DRIVES =
	"Refused while the user drives the tab; browser_status says who drives.";

const presetSizes = Object.entries(BROWSER_VIEWPORT_PRESETS)
	.map(([name, size]) => `${name} ${size.width}x${size.height}`)
	.join(", ");

export const BROWSER_TOOLS = {
	browser_status: {
		description:
			"A tab's Driver (the agent or the user), pending dialog, URL, title, loading state and viewport. With no tab id, the session's tabs.",
		inputSchema: {
			type: "object",
			properties: { tabId: TAB_ID },
			required: [],
			additionalProperties: false,
		},
		refusedWhileYouDrive: false,
		needsApproval: false,
	},
	browser_open: {
		description: [
			"Open a URL, or one of this session's dev servers by port, in a new tab the agent drives, and show it to the user beside the chat. Every call opens a new tab and starts a Page Visit; the result carries the tab id the other browser tools need.",
			`A session holds at most ${BROWSER_TABS_PER_SESSION_MAX} tabs; close one you no longer need. A tab nobody uses for ${BROWSER_TAB_IDLE_CLOSE_MS / 60_000} minutes closes itself.`,
			"Reachable: the public internet and this session's own running servers on localhost. Other local ports, private networks and conduit itself are refused.",
		].join("\n"),
		inputSchema: {
			type: "object",
			properties: {
				url: { type: "string", minLength: 1, description: "The URL to open." },
				port: {
					type: "integer",
					minimum: 1,
					maximum: 65_535,
					description:
						"One of this session's servers, by port, instead of a URL.",
				},
			},
			required: [],
			additionalProperties: false,
		},
		refusedWhileYouDrive: false,
		needsApproval: false,
	},
	browser_navigate: {
		description: [
			"Load a URL or one of this session's servers by port in a tab, or go back, forward or reload. Starts a new Page Visit.",
			NAMED_TAB,
			REFUSED_WHILE_USER_DRIVES,
		].join("\n"),
		inputSchema: tabInput({
			url: { type: "string", minLength: 1, description: "The URL to load." },
			port: {
				type: "integer",
				minimum: 1,
				maximum: 65_535,
				description: "One of this session's servers, by port.",
			},
			history: {
				type: "string",
				enum: ["back", "forward", "reload"],
				description: "Go back, forward or reload, instead of a URL or port.",
			},
		}),
		refusedWhileYouDrive: true,
		needsApproval: false,
	},
	browser_snapshot: {
		description: [
			`The page's accessibility tree with a ref for each element you can act on, up to ${BROWSER_SNAPSHOT_MAX_CHARS} characters, plus console errors and failed or refused requests since the last snapshot. Refs go stale when the page navigates; take a new snapshot then.`,
			"Ask for a screenshot to see the page as well; it is not kept.",
			NAMED_TAB,
		].join("\n"),
		inputSchema: tabInput({
			screenshot: {
				type: "boolean",
				description: "Also return a screenshot of the viewport.",
			},
		}),
		refusedWhileYouDrive: false,
		needsApproval: false,
	},
	browser_act: {
		description: [
			"Click, type, press a key, hover, select options, drag or scroll, on an element by its snapshot ref or at viewport coordinates. The user sees the agent's pointer move.",
			`Each action gives up after ${seconds(BROWSER_ACTION_TIMEOUT_MS)}.`,
			NAMED_TAB,
			REFUSED_WHILE_USER_DRIVES,
		].join("\n"),
		inputSchema: tabInput(
			{
				action: {
					type: "string",
					enum: ["click", "type", "press", "hover", "select", "drag", "scroll"],
					description:
						"What to do. type and press go to the focused element when given no ref or point; select needs a ref.",
				},
				ref: {
					type: "string",
					description: "An element ref from the latest browser_snapshot.",
				},
				x: {
					type: "number",
					description:
						"A viewport x coordinate in CSS pixels, instead of a ref.",
				},
				y: {
					type: "number",
					description:
						"A viewport y coordinate in CSS pixels, instead of a ref.",
				},
				text: { type: "string", description: "For type: the text to type." },
				key: {
					type: "string",
					description: "For press: a key or chord, such as Enter or Control+A.",
				},
				values: {
					type: "array",
					items: { type: "string" },
					description: "For select: the option values to choose.",
				},
				toRef: {
					type: "string",
					description: "For drag: the element ref to drop on.",
				},
				toX: {
					type: "number",
					description: "For drag: the drop x, instead of toRef.",
				},
				toY: {
					type: "number",
					description: "For drag: the drop y, instead of toRef.",
				},
				deltaX: {
					type: "number",
					description: "For scroll: how far right, in CSS pixels.",
				},
				deltaY: {
					type: "number",
					description: "For scroll: how far down, in CSS pixels.",
				},
			},
			["action"],
		),
		refusedWhileYouDrive: true,
		needsApproval: true,
	},
	browser_evaluate: {
		description: [
			`Run a JavaScript expression in the page and return its value as JSON, at most ${BROWSER_EVALUATE_MAX_RESULT_BYTES / 1024} KiB encoded. A promise is awaited, within ${seconds(BROWSER_ACTION_TIMEOUT_MS)}.`,
			NAMED_TAB,
			REFUSED_WHILE_USER_DRIVES,
		].join("\n"),
		inputSchema: tabInput(
			{
				expression: {
					type: "string",
					minLength: 1,
					description: "The JavaScript expression to evaluate.",
				},
			},
			["expression"],
		),
		refusedWhileYouDrive: true,
		needsApproval: true,
	},
	browser_wait_for: {
		description: [
			`Wait until text appears, an element by ref or CSS selector appears, or the URL matches. Waits ${seconds(BROWSER_ACTION_TIMEOUT_MS)} unless told otherwise, and at most ${seconds(BROWSER_WAIT_MAX_MS)}.`,
			NAMED_TAB,
		].join("\n"),
		inputSchema: tabInput({
			text: { type: "string", minLength: 1, description: "Text to wait for." },
			ref: {
				type: "string",
				description: "An element ref from the latest browser_snapshot.",
			},
			selector: {
				type: "string",
				minLength: 1,
				description: "A CSS selector to wait for.",
			},
			url: {
				type: "string",
				minLength: 1,
				description: "A URL, or a glob such as **/done, to wait for.",
			},
			timeoutMs: {
				type: "integer",
				minimum: 0,
				maximum: BROWSER_WAIT_MAX_MS,
				description: `How long to wait, in milliseconds. Defaults to ${BROWSER_ACTION_TIMEOUT_MS}.`,
			},
		}),
		refusedWhileYouDrive: false,
		needsApproval: false,
	},
	browser_dialog: {
		description: [
			"Accept or dismiss the page's pending alert, confirm, prompt or leave-page dialog, with text for a prompt. An HTTP sign-in can only be dismissed: credentials are the user's.",
			NAMED_TAB,
			REFUSED_WHILE_USER_DRIVES,
		].join("\n"),
		inputSchema: tabInput(
			{
				accept: { type: "boolean", description: "Accept, or dismiss." },
				promptText: {
					type: "string",
					description: "For a prompt: the text to answer with.",
				},
			},
			["accept"],
		),
		refusedWhileYouDrive: true,
		needsApproval: true,
	},
	browser_resize: {
		description: [
			`Set the tab's viewport: fill (the size of the user's view, the default), a preset (${presetSizes}), or a width and height between ${BROWSER_VIEWPORT_MIN_PX} and ${BROWSER_VIEWPORT_MAX_PX} px. A size holds until fill is chosen again.`,
			NAMED_TAB,
			REFUSED_WHILE_USER_DRIVES,
		].join("\n"),
		inputSchema: tabInput({
			viewport: {
				type: "string",
				enum: ["fill", "phone", "tablet", "desktop"],
				description: "Fill or a preset, instead of a width and height.",
			},
			width: {
				type: "integer",
				minimum: BROWSER_VIEWPORT_MIN_PX,
				maximum: BROWSER_VIEWPORT_MAX_PX,
				description: "Width in px, with height.",
			},
			height: {
				type: "integer",
				minimum: BROWSER_VIEWPORT_MIN_PX,
				maximum: BROWSER_VIEWPORT_MAX_PX,
				description: "Height in px, with width.",
			},
		}),
		refusedWhileYouDrive: true,
		needsApproval: false,
	},
	browser_set_appearance: {
		description: [
			"Set the tab's appearance: page (the page's own default, the default), follow (conduit's light or dark theme), light or dark. The user's menu sets the same setting; the last one set wins.",
			NAMED_TAB,
			REFUSED_WHILE_USER_DRIVES,
		].join("\n"),
		inputSchema: tabInput(
			{
				appearance: {
					type: "string",
					enum: ["page", "follow", "light", "dark"],
					description: "The appearance the page sees.",
				},
			},
			["appearance"],
		),
		refusedWhileYouDrive: true,
		needsApproval: false,
	},
	browser_list: {
		description:
			"This session's tabs, with each one's id, URL, title and Driver.",
		inputSchema: {
			type: "object",
			properties: {},
			required: [],
			additionalProperties: false,
		},
		refusedWhileYouDrive: false,
		needsApproval: false,
	},
	browser_close: {
		description: ["Close a tab.", NAMED_TAB, REFUSED_WHILE_USER_DRIVES].join(
			"\n",
		),
		inputSchema: tabInput({}),
		refusedWhileYouDrive: true,
		needsApproval: false,
	},
} as const satisfies Record<
	BrowserToolName,
	{
		readonly description: string;
		readonly inputSchema: {
			readonly type: "object";
			readonly properties: Readonly<Record<string, object>>;
			readonly required: ReadonlyArray<string>;
			readonly additionalProperties: false;
		};
		/** Refused while the user drives the tab, by the daemon. */
		readonly refusedWhileYouDrive: boolean;
		/** Conduit asks before running it, on every provider. */
		readonly needsApproval: boolean;
	}
>;
