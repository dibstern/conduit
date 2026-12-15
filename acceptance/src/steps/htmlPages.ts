import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { expect, type Locator, type Page } from "@playwright/test";
import { Schema } from "effect";
import {
	PAGE_HOST_CONTEXT_CHANGED_METHOD,
	PAGE_KEY_DOWN_METHOD,
	PAGE_OPEN_IMAGE_METHOD,
	PAGE_OPEN_LINK_METHOD,
	PAGE_SIZE_CHANGED_METHOD,
	type PageHeightsSchema,
	PagePreviewSchema,
	PublishedPageSchema,
} from "../../../src/lib/contracts/page.js";
import { PAGE_ROUTE_HEADERS } from "../../../src/lib/contracts/page-constants.js";
import { wrapPage } from "../../../src/lib/page/wrap-page.js";
import { MEASURED_PAGE } from "../../../test/fixtures/measured-page.js";
import {
	DESKTOP_VIEWPORT,
	PHONE_VIEWPORT,
	PINNED_CLOCK_MS,
} from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import { requireDaemonControl } from "./shared.js";

const created = PINNED_CLOCK_MS - 10 * 60_000;
const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");

/** A page of a fixed height in conduit's theme, so its card's size is known. */
const chart = (title: string, height: number, bars: number[]) =>
	`<!doctype html><html><body><main style="box-sizing:border-box;height:${height}px;padding:16px 18px;display:flex;flex-direction:column;gap:12px"><h1 style="margin:0;font-size:15px;font-weight:600">${title}</h1><div style="flex:1;display:flex;align-items:flex-end;gap:10px">${bars
		.map(
			(bar) =>
				`<div style="flex:1;height:${bar}%;border-radius:4px 4px 0 0;background:var(--color-accent)"></div>`,
		)
		.join("")}</div></main></body></html>`;

/** A page with links of every kind conduit handles, and an inlined image. */
const releaseNotes = `<!doctype html><html><body><main style="box-sizing:border-box;height:164px;padding:16px 18px;display:flex;gap:16px;align-items:flex-start"><div style="flex:1"><h1 style="margin:0 0 10px;font-size:15px;font-weight:600">Release notes</h1><p style="margin:0;line-height:1.9">${[
	["https://example.com/changelog", "Changelog"],
	["http://localhost:5173/docs?tab=api#intro", "Local docs"],
	["http://localhost:3000/", "Web app"],
	["http://localhost:4000/", "Other server"],
	["mailto:releases@example.com", "Email"],
]
	.map(([href, text]) => `<a href="${href}">${text}</a>`)
	.join(
		" · ",
	)}</p></div><img alt="Release chart" width="160" height="90" src="data:image/svg+xml,${encodeURIComponent(
	'<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" rx="6" fill="#3e63dd"/></svg>',
)}"></main></body></html>`;

/**
 * Every page a scenario can render, by title; how each one is served, and the
 * heights html_render measured for it. A page without them was published
 * before conduit measured pages.
 */
const PAGES: Record<
	string,
	{
		html: string;
		served: "ok" | "failing" | "removed";
		heights?: typeof PageHeightsSchema.Type;
	}
> = {
	"Build times by package": {
		html: chart("Build times by package", 184, [72, 38, 91, 55, 24, 63]),
		served: "ok",
	},
	"Bundle sizes": {
		html: chart("Bundle sizes", 480, [40, 80, 60]),
		served: "ok",
	},
	"Test durations": {
		html: chart("Test durations", 480, [90, 30, 50]),
		served: "ok",
	},
	"Cold start traces": {
		html: chart("Cold start traces", 480, [20, 70, 45]),
		served: "ok",
	},
	"Dependency graph": {
		html: chart("Dependency graph", 1200, [35, 60, 85, 50]),
		served: "ok",
	},
	"Release timeline": {
		html: chart("Release timeline", 1640, [64, 88, 47, 96, 72, 58, 81]),
		served: "ok",
	},
	// Reveals positioned content below its first height two frames after the card sizes the
	// frame to it, once the bridge's resize observers have reported, so only a remeasure after
	// the reveal finds it.
	"Incident log": {
		html: chart("Incident log", 184, [30, 75, 40]).replace(
			"</body>",
			`<script>const reveal=()=>document.body.insertAdjacentHTML("beforeend",'<div style="position:absolute;top:184px;inset-inline:0;height:1456px;background:var(--color-bg-alt)"></div>');addEventListener("resize",()=>requestAnimationFrame(()=>requestAnimationFrame(reveal)),{once:true})</script></body>`,
		),
		served: "ok",
	},
	"Release notes": { html: releaseNotes, served: "ok" },
	[MEASURED_PAGE.title]: {
		html: MEASURED_PAGE.html,
		served: "ok",
		heights: MEASURED_PAGE.heights,
	},
	"Flaky test history": {
		html: chart("Flaky test history", 184, [10, 20]),
		served: "failing",
	},
	"Coverage last week": {
		html: chart("Coverage last week", 184, [80, 81]),
		served: "removed",
	},
};

const pageOf = (title: string) => {
	const page = PAGES[title];
	if (!page) throw new Error(`No page fixture titled ${title}`);
	return { ...page, hash: sha256(page.html), pageId: sha256(`page:${title}`) };
};

/** Hashes the route still answers 502 for, per browser page. */
const failing = new WeakMap<Page, Set<string>>();
/** Settles when the route may answer, per browser page that holds its answers. */
const held = new WeakMap<
	Page,
	{ answered: Promise<void>; answer: () => void }
>();
/** Every change in what a card paints, a frame at a time, oldest first. */
type Painted = { height: number; state: string | undefined };
const paintedOf = (page: Page, title: string) =>
	page.evaluate(
		(pageId) =>
			(window as unknown as { painted?: Record<string, Painted[]> }).painted?.[
				pageId
			] ?? [],
		pageOf(title).pageId,
	);
const HEIGHT_LOG = "test-results/1h0n3-14-measured-heights/height-log.json";
/** The tab Open in new tab opened last, per browser page. */
const tabs = new WeakMap<Page, Page>();

const lastTurn = (page: Page) =>
	page.locator("#messages [data-turn-item]").last();
const cardOf = (page: Page, title: string) =>
	lastTurn(page).locator(`[data-page-card="${pageOf(title).pageId}"]`);
/** The media viewer's page mode, which Full screen opens. */
const viewerOf = (page: Page) => page.locator("[data-page-viewer]");
/** A page's frame in its card, or in the viewer once Full screen opened it. */
const frameOf = (page: Page, title: string, fullScreen = false) =>
	(fullScreen ? viewerOf(page) : cardOf(page, title)).locator("iframe");
const titles = (list: string) => list.split(/, | and /);
const contentOf = async (page: Page, title: string, fullScreen = false) => {
	const content = await (
		await frameOf(page, title, fullScreen).elementHandle()
	)?.contentFrame();
	if (!content) throw new Error(`${title} has no frame content`);
	return content;
};
const rootBackground = () =>
	getComputedStyle(document.documentElement).backgroundColor;
/** The frame's clip box, fade and expand chip, and the card's title strip. */
const clipOf = (page: Page, title: string) => {
	const card = cardOf(page, title);
	return {
		box: frameOf(page, title).locator("xpath=.."),
		fade: card.locator("[data-page-fade]"),
		chip: card.getByRole("button", { name: /^Show (full page|less)$/ }),
		strip: card.locator(":scope > div").first(),
	};
};
const heightOf = (box: Locator) =>
	box.evaluate((element) => element.getBoundingClientRect().height);
/** Records the tabs conduit asks for in place of opening them. */
const recordTabs = (page: Page) =>
	page.evaluate(() => {
		const recorder = window as unknown as { opened?: unknown[] };
		if (recorder.opened) return;
		const opened: unknown[] = [];
		recorder.opened = opened;
		window.open = (url, target, features) => {
			opened.push({ url: String(url), target, features });
			return null;
		};
	});
const openedTabs = (page: Page) =>
	page.evaluate(() => (window as unknown as { opened?: unknown[] }).opened);
const isFocused = (frame: Locator) =>
	frame.evaluate((element) => element.ownerDocument.activeElement === element);
const ringOf = (card: Locator) =>
	card.evaluate((element) => getComputedStyle(element).outlineStyle);

/** Each theme's screenshot of a latency chart, as the daemon stored it. */
const shotOf = (theme: string) => {
	const bytes = readFileSync(
		new URL(
			`../../../test/fixtures/attachments/preview-latency-${theme}.png`,
			import.meta.url,
		),
	);
	return { bytes, hash: createHash("sha256").update(bytes).digest("hex") };
};

const none = { entries: [], dropped: 0 };
const one = (entry: object) => ({ entries: [entry], dropped: 0 });
/** A load that settled in 0.6 s and found nothing, unless told otherwise. */
const load = (found: object = {}) => ({
	contentHeight: 352,
	capturedHeight: 352,
	cut: false,
	consoleMessages: none,
	uncaughtErrors: none,
	failedRequests: none,
	overflowingElements: none,
	tinyText: none,
	lowContrast: none,
	blankCanvases: none,
	emptySvgs: none,
	failedFonts: none,
	settle: [
		{ stage: "load", ms: 180, timedOut: false },
		{ stage: "fonts", ms: 40, timedOut: false },
		{ stage: "network-quiet", ms: 320, timedOut: false },
		{ stage: "animations", ms: 0, timedOut: false },
		{ stage: "frames", ms: 60, timedOut: false },
	],
	...found,
});
const uncaught = one({
	message: "Cannot read properties of undefined (reading 'p95')",
	stack:
		"TypeError: Cannot read properties of undefined (reading 'p95')\n    at render (page.html:88:21)",
	line: 88,
});
const overflow = one({ selector: ".kpis", overflowPx: 24 });

/** Every page a scenario can preview, by name, with what its Page Check found. */
const PREVIEWS: Record<
	string,
	{
		title: string;
		width: number;
		appearance: "light" | "dark" | "both";
		loads: object;
	}
> = {
	"a broken page": {
		title: "p95 latency by endpoint",
		width: 714,
		appearance: "both",
		loads: {
			light: load({ uncaughtErrors: uncaught, overflowingElements: overflow }),
			dark: load({
				uncaughtErrors: uncaught,
				overflowingElements: overflow,
				lowContrast: one({ selector: ".legend span", ratio: 2.9, needs: 4.5 }),
			}),
		},
	},
	"a cut page": {
		title: "Slow requests by trace",
		width: 714,
		appearance: "light",
		loads: {
			light: load({
				contentHeight: 9600,
				capturedHeight: 4800,
				cut: true,
				tinyText: one({ selector: "td.meta", px: 9 }),
			}),
		},
	},
	"a clean page": {
		title: "p95 latency by endpoint",
		width: 362,
		appearance: "dark",
		loads: { dark: load({ contentHeight: 520, capturedHeight: 520 }) },
	},
};

const previewOf = (name: string) => {
	const preview = PREVIEWS[name];
	if (!preview) throw new Error(`No preview fixture named ${name}`);
	return {
		...preview,
		previewId: sha256(`preview:${name}`),
		callId: `call-preview-${name.replaceAll(" ", "-")}`,
	};
};
/** The provider's echo of the result, which the row must never show as its report. */
const PREVIEW_TOOL_TEXT = "1 error, 2 warnings (provider echo)";
const previewRow = (page: Page, name: string) =>
	lastTurn(page).locator(
		`.tool-item[data-tool-id="${previewOf(name).callId}"]`,
	);
const previewDetail = (page: Page) =>
	lastTurn(page).getByTestId("preview-detail");

export const htmlPagesHandlers: StepHandler[] = [
	{
		name: "seed a turn that rendered pages",
		match:
			/^the transcript has a turn that rendered (.+) and (replied|did not reply)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const sessionId = new URL(page.url()).pathname.split("/")[2];
			if (!sessionId) throw new Error("Pages require an open session");
			const calls = titles(match[1] ?? "").map((title) => ({
				title,
				...pageOf(title),
			}));
			const served = new Map(calls.map((call) => [call.hash, call]));
			failing.set(
				page,
				new Set(
					calls.filter((call) => call.served === "failing").map((c) => c.hash),
				),
			);
			// Stands in for the daemon's page route, headers included, for a new tab too.
			await page.context().route(
				(url) => /\/pages\/[0-9a-f]{64}\//.test(url.pathname),
				async (route) => {
					await held.get(page)?.answered;
					const hash = new URL(route.request().url()).pathname.split("/")[4];
					const call = hash === undefined ? undefined : served.get(hash);
					if (!call || failing.get(page)?.has(call.hash))
						return route.fulfill({ status: 502, body: "Bad gateway" });
					return route.fulfill({
						contentType: "text/html; charset=utf-8",
						headers: PAGE_ROUTE_HEADERS,
						body: wrapPage(call.html),
					});
				},
			);
			const pages = [...served.values()].map((call) =>
				Schema.decodeUnknownSync(PublishedPageSchema)({
					pageId: call.pageId,
					page: { attachmentHash: call.hash, mime: "text/html" },
					title: call.title,
					heights: call.heights ?? [],
					stored: call.served !== "removed",
				}),
			);
			requireDaemonControl(page).sendMessage({
				type: "mock_transcript_snapshot",
				sessionId,
				pages,
				history: {
					hasMore: false,
					messages: [
						{
							id: "msg-pages-user",
							role: "user",
							time: { created },
							parts: [
								{ id: "part-pages-user", type: "text", text: "Chart it" },
							],
						},
						{
							id: "msg-pages-agent",
							role: "assistant",
							parentID: "msg-pages-user",
							time: { created: created + 1, completed: created + 60_000 },
							parts: [
								...calls.map((call, index) => ({
									id: `part-pages-${index}`,
									type: "tool",
									tool: "html_render",
									callID: `call-pages-${index}`,
									state: {
										status: "completed",
										input: { title: call.title, html: call.html },
										output: "Rendered.",
										metadata: {
											refs: { _tag: "page", pageId: call.pageId },
										},
									},
									time: {
										start: created + 1000 * (index + 1),
										end: created + 1000 * (index + 1) + 500,
									},
								})),
								...(match[2] === "replied"
									? [
											{
												id: "part-pages-reply",
												type: "text",
												text: "The relay package is the slowest to build.",
											},
										]
									: []),
							],
						},
					],
				},
			});
			await expect(
				lastTurn(page).locator("[data-page-card]").first(),
			).toBeVisible();
		},
	},
	{
		name: "assert the turn's cards in order",
		match: /^the pages show as cards in the order (.+)$/,
		run: async ({ world, match }) => {
			const expected = titles(match[1] ?? "");
			const cards = lastTurn(world.page).locator("[data-page-card]");
			await expect(cards).toHaveCount(expected.length);
			for (const [index, title] of expected.entries()) {
				const card = cards.nth(index);
				await expect(card).toHaveAttribute(
					"data-page-card",
					pageOf(title).pageId,
				);
				// A lazy frame loads near the viewport, and a load changes its height.
				await card.scrollIntoViewIfNeeded();
				await expect(card).not.toHaveAttribute("data-page-state", "loading");
			}
		},
	},
	{
		name: "assert the gap between cards",
		match: /^the cards are (\d+) pixels apart$/,
		run: async ({ world, match }) => {
			const gaps = await lastTurn(world.page)
				.locator("[data-page-card]")
				.evaluateAll((cards) =>
					cards
						.slice(1)
						.map(
							(card, index) =>
								card.getBoundingClientRect().top -
								(cards[index]?.getBoundingClientRect().bottom ?? 0),
						),
				);
			expect(gaps.length).toBeGreaterThan(0);
			for (const gap of gaps) expect(gap).toBe(Number(match[1]));
		},
	},
	{
		name: "assert a card loaded at its page's height",
		match: /^the (.+) card (loads and is|is still) (\d+) pixels tall$/,
		run: async ({ world, match }) => {
			const title = match[1] ?? "";
			await expect(cardOf(world.page, title)).toHaveAttribute(
				"data-page-state",
				"loaded",
			);
			const frame = frameOf(world.page, title);
			await expect(frame).toHaveCSS("height", `${match[3]}px`);
			await expect(frame).toBeVisible();
			// Its fonts are data URLs, but still load after the frame does.
			const content = await contentOf(world.page, title);
			await content.evaluate(() => document.fonts.ready.then(() => undefined));
		},
	},
	{
		name: "hold the page route's answers",
		match: /^the pages route holds its answers$/,
		run: ({ world }) => {
			let answer = () => {};
			const answered = new Promise<void>((resolve) => {
				answer = resolve;
			});
			held.set(world.page, { answered, answer });
		},
	},
	{
		name: "let the page route answer",
		match: /^the pages route answers$/,
		run: ({ world }) => held.get(world.page)?.answer(),
	},
	{
		name: "record what the cards paint",
		match: /^I record the heights the cards paint$/,
		run: async ({ world }) => {
			// Each reading follows an animation frame's callbacks and comes before
			// its paint, after whatever changed the DOM, so it is what that frame
			// shows. No named functions: the page cannot see the bundler's helpers.
			await world.page.evaluate(() => {
				const painted: Record<string, Painted[]> = {};
				(window as unknown as { painted: typeof painted }).painted = painted;
				void (async () => {
					for (;;) {
						await new Promise((resolve) => requestAnimationFrame(resolve));
						for (const card of document.querySelectorAll<HTMLElement>(
							"[data-page-card]",
						)) {
							const box = card.querySelector("iframe")?.parentElement;
							if (!box) continue;
							const now = {
								height: box.getBoundingClientRect().height,
								state: card.dataset["pageState"],
							};
							const timeline = (painted[card.dataset["pageCard"] ?? ""] ??= []);
							const last = timeline.at(-1);
							if (last?.height !== now.height || last.state !== now.state)
								timeline.push(now);
						}
					}
				})();
			});
		},
	},
	{
		name: "assert a card's width",
		match: /^the (.+) card is (\d+) pixels wide( and still loading)?$/,
		run: async ({ world, match }) => {
			const card = cardOf(world.page, match[1] ?? "");
			await expect
				.poll(() => card.evaluate((element) => element.clientWidth))
				.toBe(Number(match[2]));
			if (match[3])
				await expect(card).toHaveAttribute("data-page-state", "loading");
		},
	},
	{
		name: "assert a card opened at its measured height, then followed its page",
		match:
			/^the (.+) card first paints the (\d+) pixels stored for (\d+) pixels wide, then the (\d+) pixels its page reports$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const title = match[1] ?? "";
			const [stored, row, live] = [match[2], match[3], match[4]].map(Number);
			const theme = (await page.locator("html").getAttribute("class"))?.match(
				/\bdark-theme\b/,
			)
				? "dark"
				: "light";
			// The scenario names the row the seed stored, not a height of its own.
			expect(
				pageOf(title).heights?.find((height) => height.width === row)?.[theme],
			).toBe(stored);
			const card = cardOf(page, title);
			await expect(card).toHaveAttribute("data-page-state", "loaded");
			await expect(frameOf(page, title)).toHaveCSS("height", `${live}px`);
			await expect
				.poll(async () => (await paintedOf(page, title)).at(-1))
				.toEqual({ height: live, state: "loaded" });
			const timeline = await paintedOf(page, title);
			expect({
				first: timeline[0],
				heights: timeline
					.map(({ height }) => height)
					.filter((height, index, all) => height !== all[index - 1]),
			}).toEqual({
				first: { height: stored, state: "loading" },
				heights: stored === live ? [stored] : [stored, live],
			});
			const content = await contentOf(page, title);
			await content.evaluate(() => document.fonts.ready.then(() => undefined));
			const cardWidth = await card.evaluate((element) => element.clientWidth);
			const log: Record<string, unknown> = await readFile(
				HEIGHT_LOG,
				"utf8",
			).then(
				(text) => JSON.parse(text),
				() => ({}),
			);
			log[`${theme}, ${cardWidth} px card`] = {
				title,
				viewport: page.viewportSize(),
				cardWidth,
				theme,
				storedRow: row,
				storedHeight: stored,
				firstPainted: timeline[0]?.height,
				afterSizeMessage: timeline.at(-1)?.height,
				timeline,
			};
			await mkdir("test-results/1h0n3-14-measured-heights", {
				recursive: true,
			});
			await writeFile(HEIGHT_LOG, `${JSON.stringify(log, null, "\t")}\n`);
			world.artifacts.push(HEIGHT_LOG);
		},
	},
	{
		name: "assert a frame's title and sandbox",
		match:
			/^the (full screen )?(.+) frame is titled with its page title, allows only scripts and forms, and sends no referrer$/,
		run: async ({ world, match }) => {
			const title = match[2] ?? "";
			const frame = frameOf(world.page, title, match[1] !== undefined);
			await expect(frame).toHaveAttribute("title", title);
			await expect(frame).toHaveAttribute(
				"sandbox",
				"allow-scripts allow-forms",
			);
			await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
		},
	},
	{
		name: "assert where the cards sit in the turn",
		match:
			/^the cards sit after the turn's steps and (before its reply|in place of its reply)$/,
		run: async ({ world, match }) => {
			const turn = lastTurn(world.page);
			const cards = turn.locator("[data-page-card]");
			// Outside the activity, so they show while it is collapsed.
			await expect(turn.locator(".turn-activity [data-page-card]")).toHaveCount(
				0,
			);
			await expect(cards.first()).toBeVisible();
			const replies = turn.locator(".msg-assistant");
			await expect(replies).toHaveCount(
				match[1] === "before its reply" ? 1 : 0,
			);
			// No named functions inside evaluate: tsx wraps them in a helper the page lacks.
			const order = await turn.evaluate((element) => {
				const cards = [...element.querySelectorAll("[data-page-card]")];
				const activity = element.querySelector(".turn-activity");
				const reply = element.querySelector(".msg-assistant");
				const follows = Node.DOCUMENT_POSITION_FOLLOWING;
				return {
					afterSteps:
						activity !== null &&
						cards.every(
							(card) =>
								(activity.compareDocumentPosition(card) & follows) !== 0,
						),
					beforeReply:
						reply === null ||
						cards.every(
							(card) => (card.compareDocumentPosition(reply) & follows) !== 0,
						),
				};
			});
			expect(order).toEqual({ afterSteps: true, beforeReply: true });
		},
	},
	{
		name: "assert the turn's work counts",
		match: /^the turn's summary counts (.+)$/,
		run: async ({ world, match }) => {
			await expect(
				lastTurn(world.page).locator(".turn-activity-head"),
			).toContainText(match[1] ?? "");
		},
	},
	{
		name: "assert a placeholder card",
		match: /^the (.+) card is (failed|removed) and reads (.+)$/,
		run: async ({ world, match }) => {
			const card = cardOf(world.page, match[1] ?? "");
			await expect(card).toHaveAttribute("data-page-state", match[2] ?? "");
			await expect(card).toContainText(match[3] ?? "");
			await expect(card.locator("iframe")).toHaveCount(0);
		},
	},
	{
		name: "let a failing page load",
		match: /^the (.+) page loads from now on$/,
		run: async ({ world, match }) => {
			failing.get(world.page)?.delete(pageOf(match[1] ?? "").hash);
		},
	},
	{
		name: "retry a failed card",
		match: /^I retry the (.+) card$/,
		run: async ({ world, match }) => {
			await cardOf(world.page, match[1] ?? "")
				.getByRole("button", { name: "Retry" })
				.click();
		},
	},
	{
		name: "assert a step links to its card",
		match: /^the step that rendered (.+) links to its card$/,
		run: async ({ world, match }) => {
			const row = lastTurn(world.page)
				.getByRole("button", { name: `Rendered ${match[1]}, go to the page` })
				.first();
			await expect(row).toBeVisible();
			await expect(row).not.toHaveAttribute("aria-expanded");
		},
	},
	{
		name: "follow a step to its card",
		match: /^I follow the step that rendered (.+) to its card$/,
		run: async ({ world, match }) => {
			const title = match[1] ?? "";
			const row = lastTurn(world.page)
				.getByRole("button", { name: `Rendered ${title}, go to the page` })
				.first();
			await row.scrollIntoViewIfNeeded();
			await expect(cardOf(world.page, title)).not.toBeInViewport();
			await row.click();
		},
	},
	{
		name: "assert a card is in view",
		match: /^the (.+) card is in view$/,
		run: async ({ world, match }) => {
			await expect(cardOf(world.page, match[1] ?? "")).toBeInViewport();
		},
	},
	{
		name: "forge a size change from other frames",
		match:
			/^the chat itself and another frame post the (.+) card a (\d+) pixel size change$/,
		run: async ({ world, match }) => {
			await expect(cardOf(world.page, match[1] ?? "")).toHaveAttribute(
				"data-page-state",
				"loaded",
			);
			await world.page.evaluate(
				async ({ method, height }) => {
					const forged = { jsonrpc: "2.0", method, params: { height } };
					const other = document.createElement("iframe");
					other.setAttribute("sandbox", "allow-scripts");
					other.srcdoc = `<script>parent.postMessage(${JSON.stringify(forged)},"*");parent.postMessage("forged","*");</script>`;
					// Messages from one source arrive in order, so once both markers
					// arrive every card has already seen both forgeries.
					let markers = 0;
					await new Promise<void>((resolve) => {
						window.addEventListener("message", (event) => {
							if (event.data === "forged" && ++markers === 2) resolve();
						});
						window.postMessage(forged, "*");
						window.postMessage("forged", "*");
						document.body.append(other);
					});
					other.remove();
				},
				{ method: PAGE_SIZE_CHANGED_METHOD, height: Number(match[2]) },
			);
		},
	},
	{
		name: "set a viewport that fits a whole tall turn",
		match: /^the viewport is a tall (desktop|phone)$/,
		run: async ({ world, match }) => {
			// A turn shot cannot reach past the transcript's own scroll box.
			const { width } =
				match[1] === "phone" ? PHONE_VIEWPORT : DESKTOP_VIEWPORT;
			await world.driver.setViewport(world.page, {
				name: `${width}x2400`,
				width,
				height: 2400,
			});
		},
	},
	{
		name: "assert a tall card is clipped",
		match:
			/^the (.+) card is clipped at (\d+) pixels with a fade and a Show full page chip$/,
		run: async ({ world, match }) => {
			const clip = clipOf(world.page, match[1] ?? "");
			await expect.poll(() => heightOf(clip.box)).toBe(Number(match[2]));
			await expect(clip.fade).toBeVisible();
			await expect(clip.chip).toHaveText("Show full page");
			await expect(clip.chip).toHaveAttribute("aria-expanded", "false");
		},
	},
	{
		name: "assert a card shows its whole page",
		match:
			/^the (.+) card shows all (\d+) pixels (with a Show less chip|with no fade or chip)$/,
		run: async ({ world, match }) => {
			const clip = clipOf(world.page, match[1] ?? "");
			await expect.poll(() => heightOf(clip.box)).toBe(Number(match[2]));
			await expect(clip.fade).toHaveCount(0);
			if (match[3] === "with no fade or chip")
				return expect(clip.chip).toHaveCount(0);
			await expect(clip.chip).toHaveText("Show less");
			await expect(clip.chip).toHaveAttribute("aria-expanded", "true");
		},
	},
	{
		name: "expand or collapse a tall card",
		match: /^I show (the full|less of the) (.+) page$/,
		run: async ({ world, match }) => {
			const clip = clipOf(world.page, match[2] ?? "");
			if (match[1] === "less of the") {
				// The reader is down at the chip, well past the card's top.
				await clip.chip.scrollIntoViewIfNeeded();
				await expect(clip.strip).not.toBeInViewport();
			}
			await clip.chip.click();
		},
	},
	{
		name: "assert a card's top is in view",
		match: /^the (.+) card's top is in view$/,
		run: async ({ world, match }) => {
			// Scrolling lands on whole pixels, so a fractional layout can clip a sliver.
			await expect(clipOf(world.page, match[1] ?? "").strip).toBeInViewport({
				ratio: 0.95,
			});
		},
	},
	{
		name: "assert a page never scrolls inside its frame",
		match: /^the (.+) page never scrolls inside its frame$/,
		run: async ({ world, match }) => {
			const title = match[1] ?? "";
			const page = world.page;
			const content = await contentOf(page, title);
			const inside = () =>
				content.evaluate(() => ({
					scrollY,
					overflow: document.documentElement.scrollHeight - innerHeight,
				}));
			await content.evaluate(() => scrollTo(0, 10_000));
			expect(await inside()).toEqual({ scrollY: 0, overflow: 0 });
			// A wheel over the page scrolls the transcript, not the page.
			await cardOf(page, title).evaluate((card) =>
				card.scrollIntoView({ block: "start" }),
			);
			const box = await frameOf(page, title).boundingBox();
			if (!box) throw new Error(`${title} has no frame box`);
			const transcript = page.locator("#messages");
			const before = await transcript.evaluate((element) => element.scrollTop);
			await page.mouse.move(box.x + box.width / 2, box.y + 120);
			await page.mouse.wheel(0, 300);
			await expect
				.poll(() => transcript.evaluate((element) => element.scrollTop))
				.toBeGreaterThan(before);
			expect(await inside()).toEqual({ scrollY: 0, overflow: 0 });
		},
	},
	{
		name: "assert a page's theme",
		match: /^the (full screen )?(.+) page shows the (light|dark) theme$/,
		run: async ({ world, match }) => {
			await expect(world.page.locator("html")).toHaveClass(
				new RegExp(`\\b${match[3]}-theme\\b`),
			);
			const app = await world.page.evaluate(rootBackground);
			const content = await contentOf(
				world.page,
				match[2] ?? "",
				match[1] !== undefined,
			);
			await expect.poll(() => content.evaluate(rootBackground)).toBe(app);
		},
	},
	{
		name: "forge a theme change from other frames",
		match:
			/^another frame and the page itself post the (.+) page the (light|dark) theme$/,
		run: async ({ world, match }) => {
			const title = match[1] ?? "";
			const content = await contentOf(world.page, title);
			const forged = {
				jsonrpc: "2.0",
				method: PAGE_HOST_CONTEXT_CHANGED_METHOD,
				params: { theme: match[2] },
			};
			// Messages from one source arrive in order, so once both markers
			// arrive the page has already seen both forgeries.
			await content.evaluate(() => {
				let markers = 0;
				(window as unknown as { forged: Promise<void> }).forged = new Promise(
					(resolve) => {
						window.addEventListener("message", (event) => {
							if (event.data === "forged" && ++markers === 2) resolve();
						});
					},
				);
			});
			await content.evaluate((message) => {
				window.postMessage(message, "*");
				window.postMessage("forged", "*");
			}, forged);
			await frameOf(world.page, title).evaluate((target, message) => {
				const index = [...document.querySelectorAll("iframe")].indexOf(
					target as HTMLIFrameElement,
				);
				const other = document.createElement("iframe");
				other.setAttribute("sandbox", "allow-scripts");
				other.srcdoc = `<script>const page=parent.frames[${index}];page.postMessage(${JSON.stringify(message)},"*");page.postMessage("forged","*");</script>`;
				document.body.append(other);
			}, forged);
			await content.evaluate(
				() => (window as unknown as { forged: Promise<void> }).forged,
			);
			await world.page
				.locator("body > iframe[srcdoc]")
				.evaluate((other) => other.remove());
		},
	},
	{
		name: "open a page full screen",
		match: /^I open the (.+) page full screen$/,
		run: async ({ world, match }) => {
			await cardOf(world.page, match[1] ?? "")
				.getByRole("button", { name: "Full screen", exact: true })
				.click();
		},
	},
	{
		name: "assert the full screen page loaded its card's route at the viewer's width",
		match:
			/^the full screen (.+) page loads its card's route laid out (\d+) by (\d+) pixels$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const title = match[1] ?? "";
			await expect(viewerOf(page)).toHaveAttribute("data-page-state", "loaded");
			// A fresh frame of the same route: only the theme fragment may differ.
			const route = async (fullScreen: boolean) =>
				(await frameOf(page, title, fullScreen).getAttribute("src"))?.split(
					"#",
				)[0];
			expect(await route(true)).toBe(await route(false));
			const content = await contentOf(page, title, true);
			await content.evaluate(() => document.fonts.ready.then(() => undefined));
			expect(await content.evaluate(() => [innerWidth, innerHeight])).toEqual([
				Number(match[2]),
				Number(match[3]),
			]);
		},
	},
	{
		name: "zoom the full screen page",
		match: /^I zoom the full screen page (in|out) (\d+) times?$/,
		run: async ({ world, match }) => {
			const button = viewerOf(world.page).getByRole("button", {
				name: `Zoom ${match[1]}`,
				exact: true,
			});
			for (let step = 0; step < Number(match[2]); step++) await button.click();
		},
	},
	{
		name: "assert the full screen page's zoom",
		match:
			/^the full screen (.+) page is zoomed to (\d+) percent, still laid out (\d+) by (\d+) pixels$/,
		run: async ({ world, match }) => {
			const scale = Number(match[2]) / 100;
			const [width, height] = [Number(match[3]), Number(match[4])];
			const viewer = viewerOf(world.page);
			await expect(viewer.locator("[data-page-zoom]")).toHaveText(
				`${match[2]}%`,
			);
			// Zoom scales the page's layout on screen; it never lays it out again.
			const shown = await viewer.locator("iframe").evaluate((frame) => {
				const rect = frame.getBoundingClientRect();
				return [rect.width, rect.height];
			});
			expect(shown[0]).toBeCloseTo(width * scale, 0);
			expect(shown[1]).toBeCloseTo(height * scale, 0);
			const content = await contentOf(world.page, match[1] ?? "", true);
			expect(await content.evaluate(() => [innerWidth, innerHeight])).toEqual([
				width,
				height,
			]);
		},
	},
	{
		name: "assert the full screen page's zoom is at a bound",
		match: /^the full screen page cannot zoom (in|out) any further$/,
		run: async ({ world, match }) => {
			await expect(
				viewerOf(world.page).getByRole("button", {
					name: `Zoom ${match[1]}`,
					exact: true,
				}),
			).toBeDisabled();
		},
	},
	{
		name: "assert focus went back to a card's Full screen button",
		match: /^focus is back on the (.+) card's Full screen button$/,
		run: async ({ world, match }) => {
			await expect(viewerOf(world.page)).toHaveCount(0);
			await expect(
				cardOf(world.page, match[1] ?? "").getByRole("button", {
					name: "Full screen",
					exact: true,
				}),
			).toBeFocused();
		},
	},
	{
		name: "open a page in a new tab",
		match: /^I open the (.+) page in a new tab from (its card|full screen)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const from =
				match[2] === "its card" ? cardOf(page, match[1] ?? "") : viewerOf(page);
			const [tab] = await Promise.all([
				page.context().waitForEvent("page"),
				from
					.getByRole("link", { name: "Open in new tab", exact: true })
					.click(),
			]);
			await tab.waitForLoadState();
			tabs.set(page, tab);
		},
	},
	{
		name: "assert the new tab loaded a page's route at top level",
		match:
			/^the new tab shows the (.+) page from its route at top level in the (light|dark) theme$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const title = match[1] ?? "";
			const tab = tabs.get(page);
			if (!tab) throw new Error("No tab was opened");
			const route = (await frameOf(page, title).getAttribute("src"))?.split(
				"#",
			)[0];
			expect(route).toMatch(
				new RegExp(`^/p/[^/]+/pages/${pageOf(title).hash}/[^/]+$`),
			);
			expect(tab.url()).toBe(
				`${new URL(page.url()).origin}${route}#theme=${match[2]}`,
			);
			await expect(tab.getByRole("heading", { name: title })).toBeVisible();
			// At top level no host posts a theme: the fragment alone sets it.
			const app = await page.evaluate(rootBackground);
			await expect.poll(() => tab.evaluate(rootBackground)).toBe(app);
		},
	},
	{
		name: "assert the new tab has no opener or referrer",
		match: /^the new tab has no opener and no referrer$/,
		run: async ({ world }) => {
			const tab = tabs.get(world.page);
			if (!tab) throw new Error("No tab was opened");
			expect(
				await tab.evaluate(() => ({
					opener: window.opener,
					referrer: document.referrer,
				})),
			).toEqual({ opener: null, referrer: "" });
		},
	},
	{
		name: "move the pointer off the transcript",
		match: /^the pointer rests outside the transcript$/,
		run: async ({ world }) => {
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "click a link in a page",
		match: /^I click the (.+) link in the (full screen )?(.+) page$/,
		run: async ({ world, match }) => {
			await recordTabs(world.page);
			const content = await contentOf(world.page, match[3] ?? "", !!match[2]);
			await content
				.getByRole("link", { name: match[1] ?? "", exact: true })
				.click();
		},
	},
	{
		name: "assert the tab conduit opened",
		match: /^conduit opens (\S+) in a new tab with no opener$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() => openedTabs(world.page))
				.toEqual([
					{
						url: match[1],
						target: "_blank",
						features: "noopener,noreferrer",
					},
				]);
		},
	},
	{
		name: "assert conduit opened no tab",
		match: /^conduit opens no tab$/,
		run: async ({ world }) => {
			const page = world.page;
			// Messages from one source arrive in order, so once the fence arrives
			// conduit has handled everything the page posted before it.
			await page.evaluate(() => {
				(window as unknown as { fenced: Promise<void> }).fenced = new Promise(
					(resolve) => {
						window.addEventListener("message", (event) => {
							if (event.data === "fence") resolve();
						});
					},
				);
			});
			const frame = await lastTurn(page)
				.locator("[data-page-card] iframe")
				.first()
				.elementHandle();
			await (await frame?.contentFrame())?.evaluate(() =>
				parent.postMessage("fence", "*"),
			);
			await page.evaluate(
				() => (window as unknown as { fenced: Promise<void> }).fenced,
			);
			expect(await openedTabs(page)).toEqual([]);
		},
	},
	{
		name: "post a page's opens by script, with no click or key",
		match:
			/^the (.+) page has focus and, with no click or key, posts its (.+) link, its image and Control\+K$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const title = match[1] ?? "";
			await recordTabs(page);
			// Playwright delivers each mocked RPC frame by evaluating in conduit as
			// a user gesture, and the client pings every 5 seconds, so conduit here
			// never loses activation. Stand in for a reader who did nothing.
			await frameOf(page, title).evaluate((frame) => {
				Object.defineProperty(navigator.userActivation, "isActive", {
					value: false,
				});
				(frame as HTMLIFrameElement).focus();
			});
			const content = await contentOf(page, title);
			const url = await content
				.getByRole("link", { name: match[2] ?? "", exact: true })
				.evaluate((link) => (link as HTMLAnchorElement).href);
			const src = await content
				.locator("img")
				.evaluate((image) => (image as HTMLImageElement).currentSrc);
			const message = (method: string, params: object) => ({
				jsonrpc: "2.0",
				method,
				params,
			});
			await content.evaluate(
				(messages) => {
					for (const message of messages) parent.postMessage(message, "*");
				},
				[
					message(PAGE_OPEN_LINK_METHOD, { url }),
					message(PAGE_OPEN_IMAGE_METHOD, { src }),
					message(PAGE_KEY_DOWN_METHOD, {
						key: "k",
						code: "KeyK",
						metaKey: false,
						ctrlKey: true,
						shiftKey: false,
						altKey: false,
						repeat: false,
					}),
				],
			);
			expect(await isFocused(frameOf(page, title))).toBe(true);
		},
	},
	{
		name: "assert neither the media viewer nor session search opened",
		match: /^neither the media viewer nor session search opens$/,
		run: async ({ world }) => {
			await expect(world.page.getByRole("dialog")).toHaveCount(0);
		},
	},
	{
		name: "click a page's image",
		match: /^I click the image in the (full screen )?(.+) page$/,
		run: async ({ world, match }) => {
			const content = await contentOf(world.page, match[2] ?? "", !!match[1]);
			await content.locator("img").click();
		},
	},
	{
		name: "assert the media viewer shows a page's image",
		match: /^the media viewer shows the (.+) page's image$/,
		run: async ({ world, match }) => {
			const content = await contentOf(world.page, match[1] ?? "");
			const src = await content
				.locator("img")
				.evaluate((image) => (image as HTMLImageElement).currentSrc);
			const dialog = world.page.getByRole("dialog", { name: "Expanded image" });
			await expect(dialog).toBeVisible();
			await expect(
				dialog
					.getByRole("img", { name: "Preview", exact: true })
					.locator("image"),
			).toHaveAttribute("href", src);
		},
	},
	{
		name: "click inside a page",
		match: /^I click inside the (full screen )?(.+) page$/,
		run: async ({ world, match }) => {
			await frameOf(world.page, match[2] ?? "", !!match[1]).click();
		},
	},
	{
		name: "press Escape in a page",
		match: /^I press Escape in the (full screen )?(.+) page$/,
		run: async ({ world, match }) => {
			expect(
				await isFocused(frameOf(world.page, match[2] ?? "", !!match[1])),
			).toBe(true);
			await world.page.keyboard.press("Escape");
		},
	},
	{
		name: "press Tab",
		match: /^I press Tab$/,
		run: ({ world }) => world.page.keyboard.press("Tab"),
	},
	{
		name: "assert a page has focus",
		match:
			/^the (full screen )?(.+) page has focus( and its card shows the focus ring)?$/,
		run: async ({ world, match }) => {
			const title = match[2] ?? "";
			await expect
				.poll(() => isFocused(frameOf(world.page, title, !!match[1])))
				.toBe(true);
			if (match[3])
				await expect
					.poll(() => ringOf(cardOf(world.page, title)))
					.toBe("solid");
		},
	},
	{
		name: "assert a card has focus",
		match: /^the (.+) card has focus$/,
		run: ({ world, match }) =>
			expect(cardOf(world.page, match[1] ?? "")).toBeFocused(),
	},
	{
		name: "assert focus is on a card's title strip action",
		match:
			/^focus is on the (.+) card's (Full screen|Open in new tab) (button|link)$/,
		run: ({ world, match }) =>
			expect(
				cardOf(world.page, match[1] ?? "").getByRole(
					match[3] === "link" ? "link" : "button",
					{ name: match[2] ?? "", exact: true },
				),
			).toBeFocused(),
	},
	{
		name: "assert focus left a page",
		match: /^focus has left the (.+) page and its card shows no focus ring$/,
		run: async ({ world, match }) => {
			const title = match[1] ?? "";
			await expect
				.poll(() => isFocused(frameOf(world.page, title)))
				.toBe(false);
			await expect(cardOf(world.page, title)).not.toBeFocused();
			await expect.poll(() => ringOf(cardOf(world.page, title))).toBe("none");
		},
	},
	{
		name: "assert session search is open",
		match: /^session search is open$/,
		run: async ({ world }) => {
			const search = world.page.getByRole("dialog", {
				name: "Search every session",
			});
			await expect(search).toBeVisible();
			await expect(search.locator("input").first()).toBeFocused();
		},
	},
	{
		name: "seed a turn that previewed pages",
		match: /^the transcript has a turn that previewed (.+) and replied$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const sessionId = new URL(page.url()).pathname.split("/")[2];
			if (!sessionId) throw new Error("Previews require an open session");
			const stored = new Map(
				["light", "dark"].map(shotOf).map((shot) => [shot.hash, shot.bytes]),
			);
			// Stands in for the daemon's attachment route.
			await page.route(
				(url) => /\/attachments\/[0-9a-f]{64}$/.test(url.pathname),
				(route) => {
					const hash = new URL(route.request().url()).pathname.split("/").pop();
					const bytes = hash === undefined ? undefined : stored.get(hash);
					return bytes
						? route.fulfill({ contentType: "image/png", body: bytes })
						: route.fulfill({ status: 404, body: "Not found" });
				},
			);
			const calls = titles(match[1] ?? "").map(previewOf);
			const previews = calls.map((call) =>
				Schema.decodeUnknownSync(PagePreviewSchema)({
					previewId: call.previewId,
					width: call.width,
					appearance: call.appearance,
					screenshots: Object.fromEntries(
						Object.keys(call.loads).map((theme) => [
							theme,
							[{ attachmentHash: shotOf(theme).hash, mime: "image/png" }],
						]),
					),
					check: {
						width: call.width,
						missingImages: none,
						layoutFindings: none,
						loads: call.loads,
					},
				}),
			);
			requireDaemonControl(page).sendMessage({
				type: "mock_transcript_snapshot",
				sessionId,
				previews,
				history: {
					hasMore: false,
					messages: [
						{
							id: "msg-previews-user",
							role: "user",
							time: { created },
							parts: [
								{
									id: "part-previews-user",
									type: "text",
									text: "Check the latency page",
								},
							],
						},
						{
							id: "msg-previews-agent",
							role: "assistant",
							parentID: "msg-previews-user",
							time: { created: created + 1, completed: created + 60_000 },
							parts: [
								...calls.map((call, index) => ({
									id: `part-previews-${index}`,
									type: "tool",
									tool: "html_preview",
									callID: call.callId,
									state: {
										status: "completed",
										input: {
											html: `<!doctype html><main>${call.title}</main>`,
											title: call.title,
											width: call.width,
											appearance: call.appearance,
										},
										output: PREVIEW_TOOL_TEXT,
										metadata: {
											refs: { _tag: "preview", previewId: call.previewId },
										},
									},
									time: {
										start: created + 4000 * (index + 1),
										end: created + 4000 * (index + 1) + 3000,
									},
								})),
								{
									id: "part-previews-reply",
									type: "text",
									text: "The chart throws before it draws its bars.",
								},
							],
						},
					],
				},
			});
			await expect(lastTurn(page).locator(".msg-assistant")).toContainText(
				"throws before it draws",
			);
		},
	},
	{
		name: "assert a preview row's chips",
		match: /^the preview of (.+) reads (.+)$/,
		run: async ({ world, match }) => {
			const name = match[1] ?? "";
			const chips = titles(match[2] ?? "");
			const row = previewRow(world.page, name).getByRole("button").first();
			await expect(row).toHaveAccessibleName(
				[
					`Previewed ${previewOf(name).title} · ${previewOf(name).width} px`,
					...chips,
				].join(", "),
			);
			for (const chip of chips)
				await expect(row.getByText(chip, { exact: true })).toBeVisible();
		},
	},
	{
		name: "open a preview row",
		match: /^I open the preview of (.+)$/,
		run: async ({ world, match }) => {
			const row = previewRow(world.page, match[1] ?? "")
				.getByRole("button")
				.first();
			await row.click();
			await expect(row).toHaveAttribute("aria-expanded", "true");
		},
	},
	{
		name: "assert a preview's screenshots and report",
		match: /^its detail shows the (.+) screenshots? and reports (.+)$/,
		run: async ({ world, match }) => {
			const detail = previewDetail(world.page);
			await expect(detail).toHaveCount(1);
			for (const theme of titles(match[1] ?? "")) {
				const image = detail
					.getByRole("button", {
						name: `View the ${theme} screenshot`,
						exact: true,
					})
					.locator("img");
				await expect(image).toHaveAttribute(
					"src",
					new RegExp(`/attachments/${shotOf(theme).hash}$`),
				);
				await expect
					.poll(() =>
						image.evaluate((img) =>
							img instanceof HTMLImageElement && img.complete
								? img.naturalWidth
								: 0,
						),
					)
					.toBe(714);
			}
			await expect(detail.locator(".preview-item .font-medium")).toHaveText(
				titles(match[2] ?? ""),
			);
			// The report comes from the stored preview, never the provider's echo.
			await expect(lastTurn(world.page)).not.toContainText(PREVIEW_TOOL_TEXT);
		},
	},
	{
		name: "assert a preview finding's detail",
		match: /^its (.+) finding reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(
				previewDetail(world.page)
					.locator(".preview-item")
					.filter({
						has: world.page.locator(".font-medium", {
							hasText: new RegExp(`^${match[1]}$`),
						}),
					})
					.locator(".preview-value"),
			).toHaveText(match[2] ?? "");
		},
	},
	{
		name: "open a preview screenshot",
		match: /^I open the (light|dark) screenshot$/,
		run: async ({ world, match }) => {
			await previewDetail(world.page)
				.getByRole("button", {
					name: `View the ${match[1]} screenshot`,
					exact: true,
				})
				.click();
		},
	},
	{
		name: "assert the media viewer shows a preview screenshot",
		match: /^the media viewer shows the (light|dark) screenshot$/,
		run: async ({ world, match }) => {
			const image = world.page
				.getByRole("dialog")
				.getByRole("img", { name: "Preview", exact: true });
			await expect(image).toBeVisible();
			await expect(image.locator("image")).toHaveAttribute(
				"href",
				new RegExp(`/attachments/${shotOf(match[1] ?? "").hash}$`),
			);
		},
	},
];
