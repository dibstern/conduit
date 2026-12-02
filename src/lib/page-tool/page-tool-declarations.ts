// What every provider declares for the page tools. The descriptions carry all
// the guidance, built from the shared constants; the input schemas are JSON
// Schema, which each provider's declaration takes as given.

import {
	PAGE_CHECK_BOLD_WEIGHT,
	PAGE_CHECK_LARGE_BOLD_TEXT_PX,
	PAGE_CHECK_LARGE_TEXT_CONTRAST,
	PAGE_CHECK_LARGE_TEXT_PX,
	PAGE_CHECK_MIN_TEXT_PX,
	PAGE_CHECK_TEXT_CONTRAST,
	PAGE_DESKTOP_COLUMN_PX,
	PAGE_HTML_MAX_CHARS,
	PAGE_INLINE_MAX_HEIGHT_PX,
	PAGE_MAX_WIDTH_PX,
	PAGE_PHONE_COLUMN_WIDTHS_PX,
	PAGE_PREVIEW_MIN_WIDTH_PX,
	PAGE_SCREENSHOT_MAX_TILES_PER_APPEARANCE,
	PAGE_SCREENSHOT_TILE_MAX_HEIGHT_PX,
	PAGE_SETTLE_BUDGET_MS,
	PAGE_TITLE_MAX_CHARS,
} from "../contracts/page-constants.js";

/** Conduit's theme tokens, set in the page for the reader's light or dark theme. */
const THEME_VARIABLES = [
	"--color-bg",
	"--color-bg-surface",
	"--color-bg-alt",
	"--color-text",
	"--color-text-muted",
	"--color-text-secondary",
	"--color-border",
	"--color-accent",
	"--color-success",
	"--color-warning",
	"--color-error",
	"--color-code-bg",
	"--font-sans",
	"--font-mono",
];

/** How to write a page, for both tools. */
const PAGE_GUIDANCE = [
	"Layout: no background or padding on the outermost elements. No viewport height units (vh, svh, lvh, dvh) and no height: 100% on html or body: html_render refuses a page using them. Let the content set the height.",
	`Theme: colour and type the page with conduit's CSS variables so it follows the reader's theme: ${THEME_VARIABLES.join(", ")}.`,
	"Data: network fetches are blocked for readers, so embed the data in the page. Scripts, styles, images and fonts may load from https:, data: and blob: URLs.",
	"Local images: reference image files in this session's folders by path in img or source src and srcset, or in CSS url(). Relative paths resolve against the working directory; absolute paths and file: URLs are read as given. They are inlined into the page.",
];

export const HTML_RENDER_DESCRIPTION = [
	"Show a finished HTML page (a chart, diagram, table or mockup) to the user, inline in this chat above your reply. Check it with html_preview first.",
	`Width: the reply column is ${PAGE_DESKTOP_COLUMN_PX} px on desktop and ${PAGE_PHONE_COLUMN_WIDTHS_PX.join(", ")} px on phones. The frame grows to the page's height; a page taller than ${PAGE_INLINE_MAX_HEIGHT_PX} px is clipped until the reader expands it.`,
	...PAGE_GUIDANCE,
	"Publishing the same page with the same title again shows it once. After publishing, do not restate or summarise the page in your reply.",
].join("\n");

export const HTML_PREVIEW_DESCRIPTION = [
	"Check an HTML page before showing it with html_render. Conduit loads it in a real browser, exactly as readers will get it, and returns a report and screenshots. The user does not see a preview.",
	`Report (JSON, first), per appearance: content height, captured height and whether the screenshots were cut; console messages; uncaught errors with message, stack and line; failed or blocked requests with the reason; elements running past the page's width; text under ${PAGE_CHECK_MIN_TEXT_PX} px; text under ${PAGE_CHECK_TEXT_CONTRAST}:1 contrast, or ${PAGE_CHECK_LARGE_TEXT_CONTRAST}:1 when large (${PAGE_CHECK_LARGE_TEXT_PX} px, or ${PAGE_CHECK_LARGE_BOLD_TEXT_PX} px at weight ${PAGE_CHECK_BOLD_WEIGHT}+); blank canvases (one colour throughout); SVGs that draw nothing; fonts that failed to load; and each settle stage's time. Also missing local images and layout findings.`,
	`Settling waits for the load event, fonts, network quiet and finite animations (never infinite ones), then two frames, within ${PAGE_SETTLE_BUDGET_MS / 1000} s in all; a stage out of time is marked timed out and the rest still run.`,
	`Screenshots: PNGs at 1x scale, in tiles up to ${PAGE_SCREENSHOT_TILE_MAX_HEIGHT_PX} px tall, at most ${PAGE_SCREENSHOT_MAX_TILES_PER_APPEARANCE} per appearance; a taller page is cut, and the report says so.`,
	`Width: defaults to the desktop reply column, ${PAGE_DESKTOP_COLUMN_PX} px. Phone reply columns are ${PAGE_PHONE_COLUMN_WIDTHS_PX.join(", ")} px. Appearance: light, dark or both (the default).`,
	...PAGE_GUIDANCE,
	"Previewing the same page at the same width and appearance again returns the first preview.",
].join("\n");

export const HTML_PREVIEW_INPUT_SCHEMA = {
	type: "object",
	properties: {
		html: {
			type: "string",
			maxLength: PAGE_HTML_MAX_CHARS,
			description: "The page's HTML, with its styles and scripts inline.",
		},
		title: {
			type: "string",
			minLength: 1,
			maxLength: PAGE_TITLE_MAX_CHARS,
			description: "A short title for the page, shown on this preview's step.",
		},
		width: {
			type: "integer",
			minimum: PAGE_PREVIEW_MIN_WIDTH_PX,
			maximum: PAGE_MAX_WIDTH_PX,
			description: `The viewport width in CSS pixels. Defaults to ${PAGE_DESKTOP_COLUMN_PX}.`,
		},
		appearance: {
			type: "string",
			enum: ["light", "dark", "both"],
			description: "The theme or themes to load the page in. Defaults to both.",
		},
	},
	required: ["html"],
	additionalProperties: false,
} as const;

export const HTML_RENDER_INPUT_SCHEMA = {
	type: "object",
	properties: {
		html: {
			type: "string",
			maxLength: PAGE_HTML_MAX_CHARS,
			description: "The page's HTML, with its styles and scripts inline.",
		},
		title: {
			type: "string",
			minLength: 1,
			maxLength: PAGE_TITLE_MAX_CHARS,
			description: "A short title for the page.",
		},
	},
	required: ["html", "title"],
	additionalProperties: false,
} as const;
