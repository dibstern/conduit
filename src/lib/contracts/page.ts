import { Effect, Schema } from "effect";
import {
	PAGE_DESKTOP_COLUMN_PX,
	PAGE_HTML_MAX_CHARS,
	PAGE_MAX_WIDTH_PX,
	PAGE_PREVIEW_MIN_WIDTH_PX,
	PAGE_REPORT_MAX_LIST_ENTRIES,
	PAGE_TITLE_MAX_CHARS,
} from "./page-constants.js";

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/** Hash of the prepared page and its title: publishing a page twice converges on one record. */
export const PageId = Sha256Hex.pipe(Schema.brand("PageId"));
export type PageId = typeof PageId.Type;

/** Hash of the prepared page plus the preview's width and appearance. */
export const PreviewId = Sha256Hex.pipe(Schema.brand("PreviewId"));
export type PreviewId = typeof PreviewId.Type;

/**
 * A stored page or screenshot blob. Its attachmentHash key is what the
 * attachment-use triggers index, so the blob lives as long as an event names it.
 */
const pageRef = Schema.Struct({
	attachmentHash: Sha256Hex,
	mime: Schema.Literals(["text/html", "image/png"]),
}).pipe(Schema.brand("PageRef"));

export type PageRef = typeof pageRef.Type;

// Expose decoding/encoding, without the branded constructor's make API.
export const PageRefSchema: Schema.ConstraintCodec<
	PageRef,
	{ readonly attachmentHash: string; readonly mime: "text/html" | "image/png" }
> = pageRef;

/** The conduit tools every provider declares under these canonical names. */
export const PageToolName = Schema.Literals(["html_preview", "html_render"]);
export type PageToolName = typeof PageToolName.Type;

/** What html_preview renders: one theme or both. */
export const PageAppearance = Schema.Literals(["light", "dark", "both"]);
export type PageAppearance = typeof PageAppearance.Type;

const PageHtml = Schema.String.check(Schema.isMaxLength(PAGE_HTML_MAX_CHARS));
const PageTitle = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(PAGE_TITLE_MAX_CHARS),
);
const PreviewWidth = Schema.Int.check(
	Schema.isBetween({
		minimum: PAGE_PREVIEW_MIN_WIDTH_PX,
		maximum: PAGE_MAX_WIDTH_PX,
	}),
);

/** The title only names the preview's step; the preview id ignores it. */
export const HtmlPreviewArgsSchema = Schema.Struct({
	html: PageHtml,
	title: Schema.optionalKey(PageTitle),
	width: PreviewWidth.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(PAGE_DESKTOP_COLUMN_PX)),
	),
	appearance: PageAppearance.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("both")),
	),
});
export type HtmlPreviewArgs = typeof HtmlPreviewArgsSchema.Type;

/** There is no height argument: the daemon measures the page. */
export const HtmlRenderArgsSchema = Schema.Struct({
	html: PageHtml,
	title: PageTitle,
});
export type HtmlRenderArgs = typeof HtmlRenderArgsSchema.Type;

/** Provider-neutral result content; each adapter converts it to its provider's shape. */
export const PageToolContentSchema = Schema.Union([
	Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
	Schema.Struct({
		type: Schema.Literal("image"),
		mimeType: Schema.Literal("image/png"),
		/** Base64 bytes, without a data URL prefix. */
		data: Schema.String,
	}),
]);
export type PageToolContent = typeof PageToolContentSchema.Type;

/** A page tool's answer to the agent: content items, or an error it can act on. */
export const PageToolReplySchema = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		content: Schema.Array(PageToolContentSchema),
	}),
	Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);
export type PageToolReply = typeof PageToolReplySchema.Type;

/** A report list keeps its first entries and counts the ones it dropped. */
const capped = <S extends Schema.Top>(entry: S) =>
	Schema.Struct({
		entries: Schema.Array(entry).check(
			Schema.isMaxLength(PAGE_REPORT_MAX_LIST_ENTRIES),
		),
		dropped: NonNegativeInt,
	});

/** What one page load found in one theme. */
export const PageLoadCheckSchema = Schema.Struct({
	contentHeight: NonNegativeInt,
	capturedHeight: NonNegativeInt,
	/** Screenshot tiles were dropped at a cap, so the capture ends before the page does. */
	cut: Schema.Boolean,
	consoleMessages: capped(
		Schema.Struct({
			level: Schema.Literals(["debug", "log", "info", "warning", "error"]),
			text: Schema.String,
		}),
	),
	uncaughtErrors: capped(
		Schema.Struct({
			message: Schema.String,
			stack: Schema.optionalKey(Schema.String),
			line: Schema.optionalKey(NonNegativeInt),
		}),
	),
	/** Failed loads and loads the CSP or the network policy blocked. */
	failedRequests: capped(
		Schema.Struct({ url: Schema.String, reason: Schema.String }),
	),
	overflowingElements: capped(
		Schema.Struct({ selector: Schema.String, overflowPx: NonNegative }),
	),
	tinyText: capped(Schema.Struct({ selector: Schema.String, px: NonNegative })),
	/** The measured ratio, and the ratio the text needs for its size. */
	lowContrast: capped(
		Schema.Struct({
			selector: Schema.String,
			ratio: NonNegative,
			needs: NonNegative,
		}),
	),
	blankCanvases: capped(Schema.Struct({ selector: Schema.String })),
	emptySvgs: capped(Schema.Struct({ selector: Schema.String })),
	failedFonts: capped(Schema.Struct({ family: Schema.String })),
	/** Each settle stage in the order it ran, marked timed out if it ran out of time. */
	settle: Schema.Array(
		Schema.Struct({
			stage: Schema.Literals([
				"load",
				"fonts",
				"network-quiet",
				"animations",
				"frames",
			]),
			ms: NonNegative,
			timedOut: Schema.Boolean,
		}),
	),
});
export type PageLoadCheck = typeof PageLoadCheckSchema.Type;

/** The Page Check report: prepare-step findings, then one load per theme checked. */
export const PageCheckReportSchema = Schema.Struct({
	width: NonNegativeInt,
	missingImages: capped(
		Schema.Struct({
			reference: Schema.String,
			reason: Schema.Literals([
				"not-found",
				"outside-folders",
				"too-large",
				"not-an-image",
			]),
		}),
	),
	/** Viewport height units, and height: 100% on html or body. */
	layoutFindings: capped(
		Schema.Struct({
			kind: Schema.Literals(["vh", "svh", "lvh", "dvh", "full-height-root"]),
			excerpt: Schema.String,
		}),
	),
	loads: Schema.Struct({
		light: Schema.optionalKey(PageLoadCheckSchema),
		dark: Schema.optionalKey(PageLoadCheckSchema),
	}),
});
export type PageCheckReport = typeof PageCheckReportSchema.Type;

/** Estimated heights at each measurement width, in both themes, narrowest first. */
export const PageHeightsSchema = Schema.Array(
	Schema.Struct({
		width: NonNegativeInt,
		light: NonNegativeInt,
		dark: NonNegativeInt,
	}),
);

/** The session is the event's own; the Run is the one whose tool call published the page. */
export const PagePublishedPayloadSchema = Schema.Struct({
	runId: Schema.String,
	pageId: PageId,
	page: PageRefSchema,
	title: PageTitle,
	heights: PageHeightsSchema,
	check: PageCheckReportSchema,
});

/**
 * A session's page as its transcript reads it. The parent cannot see a 404
 * inside the frame, so `stored` says whether the page blob is still kept.
 */
export const PublishedPageSchema = Schema.Struct({
	pageId: PageId,
	page: PageRefSchema,
	title: PageTitle,
	heights: PageHeightsSchema,
	stored: Schema.Boolean,
});
export type PublishedPage = typeof PublishedPageSchema.Type;

/** A session's preview as its transcript reads it: the html_preview row's detail. */
export const PagePreviewSchema = Schema.Struct({
	previewId: PreviewId,
	width: PreviewWidth,
	appearance: PageAppearance,
	/** Screenshot tiles, top to bottom, for each theme rendered. */
	screenshots: Schema.Struct({
		light: Schema.optionalKey(Schema.Array(PageRefSchema)),
		dark: Schema.optionalKey(Schema.Array(PageRefSchema)),
	}),
	check: PageCheckReportSchema,
});
export type PagePreview = typeof PagePreviewSchema.Type;

export const PagePreviewedPayloadSchema = Schema.Struct({
	runId: Schema.String,
	...PagePreviewSchema.fields,
});

/** JSON-RPC method a wrapped page posts to its parent frame whenever its height changes. */
export const PAGE_SIZE_CHANGED_METHOD = "ui/notifications/size-changed";

/** What a page card accepts from its own frame; anything else is ignored. */
export const PageSizeChangedSchema = Schema.Struct({
	method: Schema.Literal(PAGE_SIZE_CHANGED_METHOD),
	params: Schema.Struct({ height: NonNegative }),
});

/**
 * JSON-RPC method a page card posts to its own frame when conduit's theme
 * changes, with params `{ theme: "light" | "dark" }`. The frame takes it only
 * from its parent. The theme at load rides in the frame URL's `#theme=` fragment.
 */
export const PAGE_HOST_CONTEXT_CHANGED_METHOD =
	"ui/notifications/host-context-changed";

/**
 * JSON-RPC methods a wrapped page posts to its parent for the reader: a click on
 * one of its http: or https: links, with params `{ url }`; a click on one of its
 * images, with params `{ src }`; Esc or a key in PAGE_FORWARDED_SHORTCUTS, with
 * the key event's fields; and focus entering or leaving the frame, with params
 * `{ focused }`.
 */
export const PAGE_OPEN_LINK_METHOD = "ui/open-link";
export const PAGE_OPEN_IMAGE_METHOD = "conduit/notifications/open-image";
export const PAGE_KEY_DOWN_METHOD = "conduit/notifications/keydown";
export const PAGE_FOCUS_CHANGED_METHOD = "conduit/notifications/focus-changed";

export const PageOpenLinkSchema = Schema.Struct({
	method: Schema.Literal(PAGE_OPEN_LINK_METHOD),
	params: Schema.Struct({
		url: Schema.String.check(Schema.isPattern(/^https?:\/\//)),
	}),
});

/** Local images arrive inlined as data: URLs; a page loads no other images but https: ones. */
export const PageOpenImageSchema = Schema.Struct({
	method: Schema.Literal(PAGE_OPEN_IMAGE_METHOD),
	params: Schema.Struct({
		src: Schema.String.check(Schema.isPattern(/^(?:https:|data:image\/)/)),
	}),
});

export const PageKeyDownSchema = Schema.Struct({
	method: Schema.Literal(PAGE_KEY_DOWN_METHOD),
	params: Schema.Struct({
		key: Schema.String,
		code: Schema.String,
		metaKey: Schema.Boolean,
		ctrlKey: Schema.Boolean,
		shiftKey: Schema.Boolean,
		altKey: Schema.Boolean,
		repeat: Schema.Boolean,
	}),
});

export const PageFocusChangedSchema = Schema.Struct({
	method: Schema.Literal(PAGE_FOCUS_CHANGED_METHOD),
	params: Schema.Struct({ focused: Schema.Boolean }),
});
