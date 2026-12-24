// html_preview's browser work: load a wrapped page in one appearance, let it
// settle, measure it and screenshot it in tiles, then fold the loads into the
// Page Check report under the per-call image caps. html_render runs the same
// check, then measures the page at every width a card can have.
//
// Naming the document page.html, the fonts-then-two-frames settle and the
// height measure are ported from t3code
// (apps/server/src/htmlRender/headlessChrome.ts), MIT License,
// Copyright (c) 2026 T3 Tools Inc.

import { Array as Arr, Clock, Effect, Option, Schema } from "effect";
import type { Page } from "playwright-core";
import {
	type PageAppearance,
	type PageCheckReport,
	type PageLoadCheck,
	PageLoadCheckSchema,
} from "../contracts/page.js";
import {
	PAGE_BROWSER_DENSITY,
	PAGE_CHECK_BOLD_WEIGHT,
	PAGE_CHECK_LARGE_BOLD_TEXT_PX,
	PAGE_CHECK_LARGE_TEXT_CONTRAST,
	PAGE_CHECK_LARGE_TEXT_PX,
	PAGE_CHECK_MIN_TEXT_PX,
	PAGE_CHECK_TEXT_CONTRAST,
	PAGE_DESKTOP_COLUMN_PX,
	PAGE_MEASUREMENT_WIDTHS_PX,
	PAGE_PREVIEW_VIEWPORT_HEIGHT_PX,
	PAGE_REPORT_MAX_BYTES,
	PAGE_REPORT_MAX_LIST_ENTRIES,
	PAGE_ROUTE_HEADERS,
	PAGE_SCREENSHOT_MAX_BYTES,
	PAGE_SCREENSHOT_MAX_TILES_PER_APPEARANCE,
	PAGE_SCREENSHOT_MAX_TILES_PER_CALL,
	PAGE_SCREENSHOT_TILE_MAX_HEIGHT_PX,
	PAGE_SCREENSHOTS_MAX_TOTAL_BYTES,
	PAGE_SETTLE_BUDGET_MS,
	PAGE_SETTLE_STAGE_RESERVE_MS,
} from "../contracts/page-constants.js";
import type {
	PageBrowser,
	PageBrowserJob,
	PageBrowserResult,
} from "../domain/daemon/Services/page-browser.js";
import type { PublicProxyRefusal } from "../domain/daemon/Services/public-proxy.js";
import { wrapPage } from "../page/wrap-page.js";
import { checkDrawing } from "./drawing-check.js";
import { checkLayoutAndLegibility } from "./layout-check.js";
import { clip, type PreparedPage } from "./prepare-page.js";

const PAGE_NAME = "page.html";
const CSP_BINDING = "__conduitPreviewCspViolation";
// Capturing on window sees violations from every element and the document.
const CSP_LISTENER = `addEventListener("securitypolicyviolation",function(e){var f=window[${JSON.stringify(CSP_BINDING)}];if(typeof f==="function")f(String(e.blockedURI),String(e.effectiveDirective));},true);`;
const FONTS_READY = "document.fonts.ready.then(() => true)";
// Finite CSS and Web animations still running; infinite ones never finish.
const FINITE_ANIMATIONS =
	"Promise.all(document.getAnimations().filter((a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity)).map((a) => a.finished.catch(() => undefined))).then(() => true)";
const TWO_FRAMES =
	"new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))";
// scrollHeight is at least the viewport height; a shorter page measures its root box.
const MEASURE =
	"(() => { const root = document.documentElement; return Math.ceil(root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height); })()";

const LAYOUT_CHECK_LIMITS = {
	maxEntries: PAGE_REPORT_MAX_LIST_ENTRIES,
	minTextPx: PAGE_CHECK_MIN_TEXT_PX,
	textContrast: PAGE_CHECK_TEXT_CONTRAST,
	largeTextContrast: PAGE_CHECK_LARGE_TEXT_CONTRAST,
	largeTextPx: PAGE_CHECK_LARGE_TEXT_PX,
	largeBoldTextPx: PAGE_CHECK_LARGE_BOLD_TEXT_PX,
	boldWeight: PAGE_CHECK_BOLD_WEIGHT,
};
// The page's script could have tampered with what the check returns.
const decodeLayoutCheck = Schema.decodeUnknownOption(
	Schema.Struct({
		overflowingElements: PageLoadCheckSchema.fields.overflowingElements,
		tinyText: PageLoadCheckSchema.fields.tinyText,
		lowContrast: PageLoadCheckSchema.fields.lowContrast,
	}),
);
const decodeDrawingCheck = Schema.decodeUnknownOption(
	Schema.Struct({
		blankCanvases: PageLoadCheckSchema.fields.blankCanvases,
		emptySvgs: PageLoadCheckSchema.fields.emptySvgs,
		failedFonts: PageLoadCheckSchema.fields.failedFonts,
	}),
);

type Load = PageLoadCheck;
type List<T> = { readonly entries: readonly T[]; readonly dropped: number };
type ConsoleEntry = Load["consoleMessages"]["entries"][number];
type FailedRequest = Load["failedRequests"]["entries"][number];
type Stage = Load["settle"][number]["stage"];
type Appearance = "light" | "dark";

const CONSOLE_LEVELS: Readonly<Record<string, ConsoleEntry["level"]>> = {
	debug: "debug",
	info: "info",
	warning: "warning",
	error: "error",
	assert: "error",
};

/** Distinct entries in first-seen order up to the list cap, counting the rest. */
const collector = <T>(key: (entry: T) => string) => {
	const kept = new Map<string, T>();
	let dropped = 0;
	return {
		add: (entry: T, { replace = false } = {}) => {
			const id = key(entry);
			if (kept.has(id)) {
				if (replace) kept.set(id, entry);
			} else if (kept.size < PAGE_REPORT_MAX_LIST_ENTRIES) kept.set(id, entry);
			else dropped++;
		},
		list: (): List<T> => ({ entries: [...kept.values()], dropped }),
	};
};

/** One appearance as the browser saw it, before the per-call image caps. */
interface LoadedPage
	extends Pick<
		Load,
		| "overflowingElements"
		| "tinyText"
		| "lowContrast"
		| "blankCanvases"
		| "emptySvgs"
		| "failedFonts"
	> {
	readonly contentHeight: number;
	/** Tiles top to bottom; capture stopped at the per-appearance cap or an oversized tile. */
	readonly tiles: ReadonlyArray<{
		readonly png: Buffer;
		readonly height: number;
	}>;
	readonly consoleMessages: List<ConsoleEntry>;
	readonly uncaughtErrors: Load["uncaughtErrors"];
	/** Each with the host it went to, to name the proxy's refusals. */
	readonly failedRequests: List<FailedRequest & { readonly host: string }>;
	readonly settle: Load["settle"];
	/** The page's height at each width the job was asked to measure, after the check. */
	readonly heights: ReadonlyArray<{
		readonly width: number;
		readonly height: number;
	}>;
}

const empty = { entries: [], dropped: 0 } as const;

const clipSelectors = <T extends { readonly selector: string }>({
	entries,
	dropped,
}: List<T>): List<T> => ({
	entries: entries.map((entry) => ({
		...entry,
		selector: clip(entry.selector),
	})),
	dropped,
});

/**
 * Runs each settle stage in turn against one deadline. A stage waits until the
 * deadline less a reserve for each stage after it, so one that times out still
 * leaves the rest their turn.
 */
const settle = (page: Page, url: string) =>
	Effect.gen(function* () {
		const deadline = (yield* Clock.currentTimeMillis) + PAGE_SETTLE_BUDGET_MS;
		// Playwright's own timeouts are off: the deadline decides, and the job's
		// context closing ends anything still waiting.
		const stages: ReadonlyArray<readonly [Stage, () => Promise<unknown>]> = [
			["load", () => page.goto(url, { waitUntil: "load", timeout: 0 })],
			["fonts", () => page.evaluate(FONTS_READY)],
			[
				"network-quiet",
				() => page.waitForLoadState("networkidle", { timeout: 0 }),
			],
			["animations", () => page.evaluate(FINITE_ANIMATIONS)],
			["frames", () => page.evaluate(TWO_FRAMES)],
		];
		const ran: Array<Load["settle"][number]> = [];
		for (const [index, [stage, wait]] of stages.entries()) {
			const start = yield* Clock.currentTimeMillis;
			const reserved =
				(stages.length - 1 - index) * PAGE_SETTLE_STAGE_RESERVE_MS;
			// A stage that fails rather than waits has nothing left to wait for.
			const settled = yield* Effect.tryPromise(wait).pipe(
				Effect.ignore,
				Effect.timeoutOption(Math.max(0, deadline - reserved - start)),
				Effect.map(Option.isSome),
			);
			ran.push({
				stage,
				ms: (yield* Clock.currentTimeMillis) - start,
				timedOut: !settled,
			});
		}
		return ran;
	});

/**
 * The job for one appearance: served under the page route's headers, at 1x, in
 * a viewport `width` wide, then resized to each of `measureAt` to measure.
 */
const previewJob = (
	document: string,
	width: number,
	appearance: Appearance,
	measureAt: readonly number[] = [],
): PageBrowserJob<LoadedPage, never> => ({
	viewport: { width, height: PAGE_PREVIEW_VIEWPORT_HEIGHT_PX },
	colorScheme: appearance,
	document: { body: document, headers: PAGE_ROUTE_HEADERS },
	run: (page, url) =>
		Effect.gen(function* () {
			const origin = new URL(url).origin;
			const named = (text: string) => clip(text.replaceAll(url, PAGE_NAME));
			const consoleMessages = collector<ConsoleEntry>(
				({ level, text }) => `${level}\0${text}`,
			);
			const uncaughtErrors = collector<
				Load["uncaughtErrors"]["entries"][number]
			>(({ message, line }) => `${message}\0${line}`);
			const failedRequests = collector<FailedRequest & { host: string }>(
				({ url }) => url,
			);
			const failed = (target: string, reason: string, replace = false) => {
				const parsed = URL.parse(target);
				failedRequests.add(
					{
						url: clip(
							parsed?.origin === origin
								? target.slice(origin.length + 1)
								: target,
						),
						reason,
						host: parsed?.hostname.replace(/^\[(.*)\]$/, "$1") ?? "",
					},
					{ replace },
				);
			};

			page.on("console", (message) =>
				consoleMessages.add({
					level: CONSOLE_LEVELS[message.type()] ?? "log",
					text: named(message.text()),
				}),
			);
			page.on("pageerror", (error) => {
				const stack = error.stack?.replaceAll(url, PAGE_NAME);
				const line = stack?.match(/page\.html:(\d+):\d+/)?.[1];
				uncaughtErrors.add({
					message: named(error.message),
					...(stack ? { stack: clip(stack) } : {}),
					...(line ? { line: Number(line) } : {}),
				});
			});
			page.on("requestfailed", (request) =>
				failed(request.url(), request.failure()?.errorText ?? "failed"),
			);
			page.on("response", (response) => {
				if (response.status() >= 400)
					failed(response.url(), `HTTP ${response.status()}`);
			});
			yield* Effect.promise(async () => {
				await page.exposeFunction(
					CSP_BINDING,
					(blocked: unknown, directive: unknown) => {
						const reason = `blocked by the page's Content Security Policy (${String(directive)})`;
						// Inline code and eval have no URL to name.
						if (typeof blocked === "string" && URL.canParse(blocked))
							failed(blocked, reason, true);
						else
							consoleMessages.add({
								level: "error",
								text: named(`${String(blocked)} ${reason}`),
							});
					},
				);
				await page.addInitScript(CSP_LISTENER);
			});

			// The fragment sets data-conduit-theme, as the card's frame does.
			const settled = yield* settle(page, `${url}#theme=${appearance}`);
			const measure = Effect.promise(() => page.evaluate<number>(MEASURE)).pipe(
				Effect.map((measured) =>
					Number.isFinite(measured) && measured > 0 ? measured : 0,
				),
			);
			const contentHeight = yield* measure;
			// A page that breaks the check, say by replacing a DOM API it uses,
			// gets no findings from it rather than no preview.
			const layout = Option.getOrElse(
				decodeLayoutCheck(
					yield* Effect.promise(() =>
						page
							.evaluate(checkLayoutAndLegibility, LAYOUT_CHECK_LIMITS)
							.catch(() => undefined),
					),
				),
				() => ({
					overflowingElements: empty,
					tinyText: empty,
					lowContrast: empty,
				}),
			);
			const drawing = Option.getOrElse(
				decodeDrawingCheck(
					yield* Effect.promise(() =>
						page
							.evaluate(checkDrawing, PAGE_REPORT_MAX_LIST_ENTRIES)
							.catch(() => undefined),
					),
				),
				() => ({ blankCanvases: empty, emptySvgs: empty, failedFonts: empty }),
			);
			const tiles: Array<{ png: Buffer; height: number }> = [];
			// Not page.screenshot: it waits on document.fonts.ready again with no
			// deadline, so a font still loading after settle would hang capture.
			const cdp = yield* Effect.promise(() =>
				page.context().newCDPSession(page),
			);
			for (
				let y = 0;
				y < contentHeight &&
				tiles.length < PAGE_SCREENSHOT_MAX_TILES_PER_APPEARANCE;
				y += PAGE_SCREENSHOT_TILE_MAX_HEIGHT_PX
			) {
				const height = Math.min(
					PAGE_SCREENSHOT_TILE_MAX_HEIGHT_PX,
					contentHeight - y,
				);
				const { data } = yield* Effect.promise(() =>
					cdp.send("Page.captureScreenshot", {
						format: "png",
						// The browser draws at its own density; this brings a tile back to 1x.
						clip: { x: 0, y, width, height, scale: 1 / PAGE_BROWSER_DENSITY },
						captureBeyondViewport: true,
					}),
				);
				const png = Buffer.from(data, "base64");
				// Later tiles would leave a gap in the capture.
				if (png.byteLength > PAGE_SCREENSHOT_MAX_BYTES) break;
				tiles.push({ png, height });
			}
			const heights: Array<{ width: number; height: number }> = [];
			for (const at of measureAt) {
				yield* Effect.promise(async () => {
					await page.setViewportSize({
						width: at,
						height: PAGE_PREVIEW_VIEWPORT_HEIGHT_PX,
					});
					await page.evaluate(TWO_FRAMES);
				});
				heights.push({ width: at, height: yield* measure });
			}
			return {
				contentHeight,
				tiles,
				consoleMessages: consoleMessages.list(),
				uncaughtErrors: uncaughtErrors.list(),
				failedRequests: failedRequests.list(),
				overflowingElements: clipSelectors(layout.overflowingElements),
				tinyText: clipSelectors(layout.tinyText),
				lowContrast: clipSelectors(layout.lowContrast),
				blankCanvases: clipSelectors(drawing.blankCanvases),
				emptySvgs: clipSelectors(drawing.emptySvgs),
				failedFonts: {
					entries: drawing.failedFonts.entries.map(({ family }) => ({
						family: clip(family),
					})),
					dropped: drawing.failedFonts.dropped,
				},
				settle: settled,
				heights,
			};
		}),
});

const REFUSALS: Readonly<Record<PublicProxyRefusal["reason"], string>> = {
	unspecified: "an unspecified address",
	loopback: "a loopback address",
	private: "a private address",
	"link-local": "a link-local address",
	cgnat: "a carrier-grade NAT address",
	multicast: "a multicast address",
	broadcast: "a broadcast address",
	benchmarking: "a benchmarking address, which fake-IP DNS proxies answer from",
	reserved: "a reserved address",
	"own-address": "one of this machine's own addresses",
	invalid: "an invalid address",
	"dns-failed": "a host name that did not resolve",
	"unsupported-request": "an unsupported request",
};

const refused = ({ reason, address }: PublicProxyRefusal) =>
	`refused by conduit's public-only network policy: ${REFUSALS[reason]}${address ? ` (${address})` : ""}`;

const capList = <T>({ entries, dropped }: List<T>, cap: number): List<T> =>
	entries.length <= cap
		? { entries, dropped }
		: {
				entries: entries.slice(0, cap),
				dropped: dropped + entries.length - cap,
			};

const capLoad = (load: Load, cap: number): Load => ({
	...load,
	consoleMessages: capList(load.consoleMessages, cap),
	uncaughtErrors: capList(load.uncaughtErrors, cap),
	failedRequests: capList(load.failedRequests, cap),
	overflowingElements: capList(load.overflowingElements, cap),
	tinyText: capList(load.tinyText, cap),
	lowContrast: capList(load.lowContrast, cap),
	blankCanvases: capList(load.blankCanvases, cap),
	emptySvgs: capList(load.emptySvgs, cap),
	failedFonts: capList(load.failedFonts, cap),
});

/** Shortens every list alike until the report fits its byte cap. */
const fitted = (report: PageCheckReport): PageCheckReport => {
	for (let cap = PAGE_REPORT_MAX_LIST_ENTRIES; ; cap--) {
		const shortened: PageCheckReport = {
			width: report.width,
			missingImages: capList(report.missingImages, cap),
			layoutFindings: capList(report.layoutFindings, cap),
			loads: {
				...(report.loads.light && {
					light: capLoad(report.loads.light, cap),
				}),
				...(report.loads.dark && { dark: capLoad(report.loads.dark, cap) }),
			},
		};
		if (
			cap === 0 ||
			Buffer.byteLength(JSON.stringify(shortened)) <= PAGE_REPORT_MAX_BYTES
		)
			return shortened;
	}
};

/**
 * The Page Check report and the screenshots kept for each appearance. Tiles
 * are kept top-down, alternating appearances, until a per-call cap; an
 * appearance stops at its first tile that does not fit, so a capture never
 * skips part of the page.
 */
const previewReport = (
	width: number,
	prepared: Pick<PreparedPage, "missingImages" | "layoutFindings">,
	loads: Partial<Record<Appearance, PageBrowserResult<LoadedPage>>>,
): {
	readonly check: PageCheckReport;
	readonly screenshots: Partial<Record<Appearance, readonly Buffer[]>>;
} => {
	const appearances = (["light", "dark"] as const).filter(
		(appearance) => loads[appearance] !== undefined,
	);
	const kept: Record<Appearance, Array<{ png: Buffer; height: number }>> = {
		light: [],
		dark: [],
	};
	const open = new Set(appearances);
	let count = 0;
	let bytes = 0;
	for (let index = 0; open.size > 0; index++)
		for (const appearance of appearances) {
			const tile = loads[appearance]?.value.tiles[index];
			if (!open.has(appearance)) continue;
			if (
				tile === undefined ||
				count >= PAGE_SCREENSHOT_MAX_TILES_PER_CALL ||
				bytes + tile.png.byteLength > PAGE_SCREENSHOTS_MAX_TOTAL_BYTES
			) {
				open.delete(appearance);
				continue;
			}
			kept[appearance].push(tile);
			count++;
			bytes += tile.png.byteLength;
		}

	// prepare already named the local images it could not inline.
	const missing = new Set(
		prepared.missingImages.entries.map(({ reference }) =>
			reference.replace(/^\.?\//, ""),
		),
	);
	const check = (appearance: Appearance): Load | undefined => {
		const load = loads[appearance];
		if (load === undefined) return undefined;
		const { value, refusals } = load;
		const failures = value.failedRequests.entries
			.filter(({ url }) => !missing.has(url) && !missing.has(safeDecode(url)))
			.map(({ url, reason, host }) => {
				const refusal = refusals.find((refusal) => refusal.host === host);
				return { url, reason: refusal ? refused(refusal) : reason };
			});
		const unmatched = refusals
			.filter(
				({ host }) =>
					!value.failedRequests.entries.some((entry) => entry.host === host),
			)
			.map((refusal) => ({
				url: clip(`${refusal.host}:${refusal.port}`),
				reason: refused(refusal),
			}));
		const capturedHeight = kept[appearance].reduce(
			(sum, { height }) => sum + height,
			0,
		);
		return {
			contentHeight: value.contentHeight,
			capturedHeight,
			cut: capturedHeight < value.contentHeight,
			consoleMessages: value.consoleMessages,
			uncaughtErrors: value.uncaughtErrors,
			failedRequests: capList(
				{
					entries: [...failures, ...unmatched],
					dropped: value.failedRequests.dropped,
				},
				PAGE_REPORT_MAX_LIST_ENTRIES,
			),
			overflowingElements: value.overflowingElements,
			tinyText: value.tinyText,
			lowContrast: value.lowContrast,
			blankCanvases: value.blankCanvases,
			emptySvgs: value.emptySvgs,
			failedFonts: value.failedFonts,
			settle: value.settle,
		};
	};
	const light = check("light");
	const dark = check("dark");
	return {
		check: fitted({
			width,
			missingImages: prepared.missingImages,
			layoutFindings: prepared.layoutFindings,
			loads: { ...(light && { light }), ...(dark && { dark }) },
		}),
		screenshots: Object.fromEntries(
			appearances.map((appearance) => [
				appearance,
				kept[appearance].map(({ png }) => png),
			]),
		),
	};
};

const safeDecode = (text: string) => {
	try {
		return decodeURI(text);
	} catch {
		return text;
	}
};

/**
 * Load a prepared page in the browser at a width, in one appearance or both
 * at once so they share the call's deadline, and report on the loads.
 */
export const previewPage = (
	browser: PageBrowser["Service"],
	prepared: PreparedPage,
	width: number,
	appearance: PageAppearance,
) => {
	const document = wrapPage(prepared.html);
	return Effect.forEach(
		appearance === "both" ? (["light", "dark"] as const) : [appearance],
		(one) =>
			browser
				.run(previewJob(document, width, one))
				.pipe(Effect.map((load) => [one, load] as const)),
		{ concurrency: "unbounded" },
	).pipe(
		Effect.map((loads) =>
			previewReport(width, prepared, Object.fromEntries(loads)),
		),
	);
};

/**
 * html_render's Page Check: the page in both appearances at the desktop
 * column, then its height in each at every measurement width, for a card to
 * open at before the page reports its own.
 */
export const checkPage = (
	browser: PageBrowser["Service"],
	prepared: PreparedPage,
) => {
	const document = wrapPage(prepared.html);
	const load = (appearance: Appearance) =>
		browser.run(
			previewJob(
				document,
				PAGE_DESKTOP_COLUMN_PX,
				appearance,
				PAGE_MEASUREMENT_WIDTHS_PX,
			),
		);
	return Effect.all(
		{ light: load("light"), dark: load("dark") },
		{ concurrency: "unbounded" },
	).pipe(
		Effect.map((loads) => ({
			check: previewReport(PAGE_DESKTOP_COLUMN_PX, prepared, loads).check,
			heights: Arr.zipWith(
				loads.light.value.heights,
				loads.dark.value.heights,
				(light, dark) => ({
					width: light.width,
					light: light.height,
					dark: dark.height,
				}),
			),
		})),
	);
};
