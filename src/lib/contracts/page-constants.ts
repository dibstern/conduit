/**
 * Every shared number and header for the page tools (html_preview, html_render)
 * and the Browser Tools.
 * The daemon, runner, frontend and tool descriptions read them from here only.
 * Sizes are bytes, times milliseconds, lengths CSS pixels.
 */

const KiB = 1024;
const MiB = 1024 * KiB;

// Reply columns: the assistant message is 820 px wide with 32 px padding each
// side and a 42 px avatar indent on desktop, and 14 px padding each side with
// no indent below the md breakpoint (768 px).

/** The desktop reply column, and html_preview's default width. */
export const PAGE_DESKTOP_COLUMN_PX = 714;
/** Phone reply columns: 320, 375, 390 and 430 px screens less 14 px each side. */
export const PAGE_PHONE_COLUMN_WIDTHS_PX = [292, 347, 362, 402] as const;
/**
 * Widths a published page's height is measured at, in both themes, ascending.
 * 739 is the widest column below the md breakpoint, wider than the desktop
 * column because phones and tablets have no avatar indent.
 */
export const PAGE_MEASUREMENT_WIDTHS_PX = [
	...PAGE_PHONE_COLUMN_WIDTHS_PX,
	450,
	500,
	550,
	600,
	650,
	700,
	PAGE_DESKTOP_COLUMN_PX,
	739,
] as const;
/** A card taller than this clips with a fade and an expand control. */
export const PAGE_INLINE_MAX_HEIGHT_PX = 1200;
/** How far up from a clipped card's bottom edge the page fades into the chat. */
export const PAGE_INLINE_FADE_HEIGHT_PX = 120;
/**
 * The tallest a frame grows, expanded or not. A page reports its own height,
 * so this keeps an absurd report from stretching the transcript past what a
 * browser lays out. 512,000 characters of plain text run about this tall in
 * the desktop column.
 */
export const PAGE_FRAME_MAX_HEIGHT_PX = 100_000;
/**
 * A page card's height until its page reports its own, for a page published
 * before publish measured heights. The full-screen viewer opens at it too.
 */
export const PAGE_CARD_DEFAULT_HEIGHT_PX = 320;
/** Full screen zoom on desktop: each step adds or takes this much, within the bounds. */
export const PAGE_VIEWER_ZOOM_STEP = 0.25;
export const PAGE_VIEWER_ZOOM_MIN = 0.5;
export const PAGE_VIEWER_ZOOM_MAX = 3;
/**
 * Conduit's shortcuts that work from anywhere, which a page forwards to conduit
 * while focus is in its frame: ⌘ or Ctrl with a `command` key, ⌘⇧ or
 * Ctrl+Shift with a `commandShift` key, and Alt with a digit. A key the page
 * handles itself, or any key in one of its text fields, stays the page's. Keep
 * in step with the shortcut sheet.
 */
export const PAGE_FORWARDED_SHORTCUTS = {
	command: ["k", "p", "t", "z"],
	commandShift: ["d", "e", "n", "s", "u"],
} as const;

// Tool input.
export const PAGE_HTML_MAX_CHARS = 512_000;
export const PAGE_TITLE_MAX_CHARS = 120;
export const PAGE_PREVIEW_MIN_WIDTH_PX = 240;
/** Widest preview and screenshot: Claude downscales anything wider. */
export const PAGE_MAX_WIDTH_PX = 1568;

// Local images, checked before inlining.
export const PAGE_IMAGE_MAX_BYTES = 10 * MiB;
export const PAGE_IMAGES_MAX_TOTAL_BYTES = 25 * MiB;
/** The page after its images are inlined. */
export const PAGE_PREPARED_MAX_BYTES = 36 * MiB;

// Concurrency, daemon-wide. A call that finds the queue full, or waits longer
// than the queue wait, is told the page tools are busy.
export const PAGE_BROWSER_MAX_CONCURRENT_JOBS = 2;
export const PAGE_BROWSER_MAX_WAITING_CALLS = 8;
export const PAGE_BROWSER_MAX_QUEUE_WAIT_MS = 30_000;

// Time budgets, nested so conduit always answers before the provider gives up.
/** Load, settle and checks for one appearance. */
export const PAGE_LOAD_BUDGET_MS = 20_000;
/** Settling's share of the load budget; the rest measures and screenshots the page. */
export const PAGE_SETTLE_BUDGET_MS = 10_000;
/**
 * The settle budget held back for each stage still to run, so a stage that
 * runs out of time leaves the ones after it their turn.
 */
export const PAGE_SETTLE_STAGE_RESERVE_MS = 1_000;
/** How long a call waits for a browser install before answering "installing". */
export const PAGE_INSTALL_WAIT_MS = 45_000;
/** The daemon's deadline for a whole call: install wait, queue wait and page loads. */
export const PAGE_CALL_DEADLINE_MS = 120_000;
/** How long the runner waits for the daemon's reply to a forwarded call. */
export const PAGE_RUNNER_BRIDGE_TIMEOUT_MS = 130_000;
/** Provider MCP and daemon RPC timeouts, wherever they can be set. */
export const PAGE_PROVIDER_TIMEOUT_MS = 150_000;
/**
 * How long a conduit tool that needs approval waits for the user's answer. The
 * tool's own work gets what is left of the runner bridge's wait.
 */
export const CONDUIT_APPROVAL_WAIT_MS = 90_000;

/** The page browser's pixel density, so a tab's frames are sharp on retina screens. */
export const PAGE_BROWSER_DENSITY = 2;
// Screenshots, taken at 1x scale and tiled down the page.
/** html_preview's viewport height, which viewport height units resolve against. */
export const PAGE_PREVIEW_VIEWPORT_HEIGHT_PX = 800;
export const PAGE_SCREENSHOT_TILE_MAX_HEIGHT_PX = 1200;
export const PAGE_SCREENSHOT_MAX_TILES_PER_APPEARANCE = 4;
export const PAGE_SCREENSHOT_MAX_TILES_PER_CALL = 8;
export const PAGE_SCREENSHOT_MAX_BYTES = 3 * MiB;
export const PAGE_SCREENSHOTS_MAX_TOTAL_BYTES = 10 * MiB;

// Page Check report.
/** Each list keeps this many entries and counts the rest as dropped. */
export const PAGE_REPORT_MAX_LIST_ENTRIES = 20;
export const PAGE_REPORT_MAX_BYTES = 16 * KiB;
/** A report entry's reference or excerpt keeps this many characters. */
export const PAGE_REPORT_MAX_TEXT_CHARS = 200;
/**
 * Text rendered smaller than this is reported as tiny. Apple's and Material's
 * smallest text styles are both 11 pt.
 */
export const PAGE_CHECK_MIN_TEXT_PX = 11;
// Contrast, after WCAG 2.2's minimum (1.4.3): text needs 4.5:1 against its
// background, and large text 3:1. Large is 24 px, or 18.66 px (14 pt) at
// weight 700 or more.
export const PAGE_CHECK_TEXT_CONTRAST = 4.5;
export const PAGE_CHECK_LARGE_TEXT_CONTRAST = 3;
export const PAGE_CHECK_LARGE_TEXT_PX = 24;
export const PAGE_CHECK_LARGE_BOLD_TEXT_PX = 18.66;
export const PAGE_CHECK_BOLD_WEIGHT = 700;

// Page Browser lifecycle.
/** A failed install retries after each delay in turn, then stays failed until Retry or a restart. */
export const PAGE_BROWSER_INSTALL_RETRY_DELAYS_MS = [
	10_000, 60_000, 300_000,
] as const;
/** One browser download attempt gives up after this long. */
export const PAGE_BROWSER_DOWNLOAD_TIMEOUT_MS = 900_000;
/** The installer holding the install lock refreshes it this often. */
export const PAGE_BROWSER_INSTALL_LOCK_HEARTBEAT_MS = 5_000;
/**
 * An install lock not refreshed for this long belongs to a hung installer and
 * is taken over. A dead owner's lock is taken over at once.
 */
export const PAGE_BROWSER_INSTALL_LOCK_STALE_MS = 30_000;
/** How often an installer waiting for the install lock looks again. */
export const PAGE_BROWSER_INSTALL_LOCK_POLL_MS = 250;
/**
 * Zip guard caps for the unpacked browser archive. Chrome 159's largest
 * platform has 288 entries, a 226 MB executable and 301 MB in all; the pin
 * script fails if a new version outgrows these.
 */
export const PAGE_BROWSER_ARCHIVE_LIMITS = {
	maxEntries: 1_000,
	maxEntryBytes: 512 * MiB,
	maxTotalBytes: 1024 * MiB,
} as const;
/** The browser closes after this long without a job and starts again on the next one. */
export const PAGE_BROWSER_IDLE_SHUTDOWN_MS = 300_000;
/** A launch, sandbox check included, gives up after this long. Chromium starts in well under a second. */
export const PAGE_BROWSER_LAUNCH_TIMEOUT_MS = 15_000;
/** How long a closing browser gets to exit before its process group is killed. */
export const PAGE_BROWSER_CLOSE_WAIT_MS = 5_000;
/**
 * The Debian and Ubuntu package for each library chrome-headless-shell links
 * outside libc, read from its ELF header on Debian bookworm. On newer releases
 * apt resolves the names that became `t64` packages, except libasound2, which
 * more than one package provides there.
 */
export const PAGE_BROWSER_LIBRARY_PACKAGES: Readonly<Record<string, string>> = {
	"libasound.so.2": "libasound2, or libasound2t64 on newer releases",
	"libatk-1.0.so.0": "libatk1.0-0",
	"libatspi.so.0": "libatspi2.0-0",
	"libdbus-1.so.3": "libdbus-1-3",
	"libexpat.so.1": "libexpat1",
	"libgbm.so.1": "libgbm1",
	"libgio-2.0.so.0": "libglib2.0-0",
	"libglib-2.0.so.0": "libglib2.0-0",
	"libgobject-2.0.so.0": "libglib2.0-0",
	"libnspr4.so": "libnspr4",
	"libnss3.so": "libnss3",
	"libnssutil3.so": "libnss3",
	"libudev.so.1": "libudev1",
	"libX11.so.6": "libx11-6",
	"libxcb.so.1": "libxcb1",
	"libXcomposite.so.1": "libxcomposite1",
	"libXdamage.so.1": "libxdamage1",
	"libXext.so.6": "libxext6",
	"libXfixes.so.3": "libxfixes3",
	"libxkbcommon.so.0": "libxkbcommon0",
	"libXrandr.so.2": "libxrandr2",
};

// Public-only proxy, one per browser launch.
/** Bytes a client may send after CONNECT before the upstream is open. */
export const PAGE_PROXY_MAX_EARLY_BYTES = 64 * KiB;
/** Host names one launch pins; past this the oldest pin is dropped. */
export const PAGE_PROXY_MAX_PINNED_HOSTS = 1024;
/** Refusals queued for a subscriber that has not taken them; newer ones drop. */
export const PAGE_PROXY_MAX_QUEUED_REFUSALS = 1024;
/** Refused endpoints a proxy can still name the reason for. */
export const PAGE_PROXY_MAX_KNOWN_REFUSALS = 64;

/**
 * The page route's policy, which html_preview also applies in the daemon's
 * browser. Scripts, styles, images, fonts and media load only from https:,
 * data: and blob:, plus inline scripts and styles. Eval stays allowed: the
 * author can already run any inline script, and d3, Vega and WebAssembly
 * need it. The sandbox never grants same-origin.
 */
export const PAGE_CSP = [
	"default-src 'none'",
	"script-src https: data: blob: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'",
	"style-src https: data: blob: 'unsafe-inline'",
	"img-src https: data: blob:",
	"font-src https: data: blob:",
	"media-src https: data: blob:",
	"connect-src 'none'",
	"frame-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
	"frame-ancestors 'self'",
	"sandbox allow-scripts allow-forms",
].join("; ");

/** Every response header the page route sets besides its content type. */
export const PAGE_ROUTE_HEADERS = {
	"Content-Security-Policy": PAGE_CSP,
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"Cache-Control": "private, max-age=31536000, immutable",
} as const;

// Browser Tabs. Tabs take no job slots; the Page Browser stays up while a tab
// lives and its idle shutdown starts when the last tab closes.
/** Tabs one session may hold at once. */
export const BROWSER_TABS_PER_SESSION_MAX = 4;
/** Tabs the daemon holds at once, across every session. */
export const BROWSER_TABS_MAX = 20;
/** A tab with no viewer, no Browser Tool call and no input closes after this long. */
export const BROWSER_TAB_IDLE_CLOSE_MS = 30 * 60_000;
/** One Browser Tool action's default deadline; it sits inside the provider timeouts. */
export const BROWSER_ACTION_TIMEOUT_MS = 15_000;
/** The longest browser_wait_for waits. */
export const BROWSER_WAIT_MAX_MS = 60_000;
/** browser_evaluate's JSON result, encoded. */
export const BROWSER_EVALUATE_MAX_RESULT_BYTES = 64 * KiB;
/** browser_snapshot's accessibility snapshot. Provisional until measured on real pages. */
export const BROWSER_SNAPSHOT_MAX_CHARS = 40_000;
/** Console errors and failed or refused requests a tab keeps between snapshots; later ones are only counted. */
export const BROWSER_DIAGNOSTICS_MAX = 50;
/** The screencast's frame rate for a full or mini viewer; a full one gets every paint of a moving page on a link that carries it at once. */
export const BROWSER_STREAM_MAX_FPS = 30;
/** The frame rate for a thumbnail viewer. */
export const BROWSER_THUMBNAIL_FPS = 2;
/** Bytes queued for one viewer; past this it has stopped reading, so the socket cuts it off and it redials. */
export const BROWSER_STREAM_MAX_BUFFERED_BYTES = 8 * MiB;
/** The viewport presets, in CSS pixels. */
export const BROWSER_VIEWPORT_PRESETS = {
	phone: { width: 390, height: 844 },
	tablet: { width: 834, height: 1194 },
	desktop: { width: 1280, height: 800 },
} as const;
/** An explicit viewport's bounds on each side. */
export const BROWSER_VIEWPORT_MIN_PX = 240;
export const BROWSER_VIEWPORT_MAX_PX = 2560;
