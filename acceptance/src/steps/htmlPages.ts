import { createHash } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { Schema } from "effect";
import {
	PAGE_SIZE_CHANGED_METHOD,
	PublishedPageSchema,
} from "../../../src/lib/contracts/page.js";
import { PAGE_ROUTE_HEADERS } from "../../../src/lib/contracts/page-constants.js";
import { wrapPage } from "../../../src/lib/page/wrap-page.js";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import { requireRelayControl } from "./shared.js";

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

/** Every page a scenario can render, by title; how each one is served. */
const PAGES: Record<
	string,
	{ html: string; served: "ok" | "failing" | "removed" }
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

const lastTurn = (page: Page) =>
	page.locator("#messages [data-turn-item]").last();
const cardOf = (page: Page, title: string) =>
	lastTurn(page).locator(`[data-page-card="${pageOf(title).pageId}"]`);
const frameOf = (page: Page, title: string) =>
	cardOf(page, title).locator("iframe");
const titles = (list: string) => list.split(/, | and /);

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
			// Stands in for the daemon's page route, headers included.
			await page.route(
				(url) => /\/pages\/[0-9a-f]{64}\//.test(url.pathname),
				(route) => {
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
					heights: [],
					stored: call.served !== "removed",
				}),
			);
			requireRelayControl(page).sendMessage({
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
										metadata: { pageId: call.pageId },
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
			const content = await (await frame.elementHandle())?.contentFrame();
			if (!content) throw new Error(`${title} has no frame content`);
			await content.evaluate(() => document.fonts.ready.then(() => undefined));
		},
	},
	{
		name: "assert a frame's title and sandbox",
		match:
			/^the (.+) frame is titled with its page title and allows only scripts and forms$/,
		run: async ({ world, match }) => {
			const title = match[1] ?? "";
			const frame = frameOf(world.page, title);
			await expect(frame).toHaveAttribute("title", title);
			await expect(frame).toHaveAttribute(
				"sandbox",
				"allow-scripts allow-forms",
			);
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
		name: "move the pointer off the transcript",
		match: /^the pointer rests outside the transcript$/,
		run: async ({ world }) => {
			await world.page.mouse.move(0, 0);
		},
	},
];
