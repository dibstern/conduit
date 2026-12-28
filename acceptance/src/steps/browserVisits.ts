import { expect, type Page } from "@playwright/test";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import { CHECKOUT, currentSessionId, FRAME, listTabs } from "./browserView.js";
import { requireDaemonControl, requireRpcControl } from "./shared.js";

const created = PINNED_CLOCK_MS - 10 * 60_000;

/** Six Browser Tool calls on one tab: the docs visit, then the checkout visit it navigated to. */
const CALLS = [
	["visit-docs", "browser_open", { url: "http://localhost:4000/docs" }],
	["visit-docs", "browser_snapshot", { tabId: CHECKOUT }],
	[
		"visit-checkout",
		"browser_navigate",
		{ tabId: CHECKOUT, url: "http://localhost:5173/checkout" },
	],
	["visit-checkout", "browser_snapshot", { tabId: CHECKOUT }],
	[
		"visit-checkout",
		"browser_act",
		{ tabId: CHECKOUT, action: "type", ref: "e12", text: "save10" },
	],
	[
		"visit-checkout",
		"browser_act",
		{ tabId: CHECKOUT, action: "click", ref: "e14" },
	],
] as const;

export const visitRow = (page: Page, name: string) =>
	page
		.getByTestId("browser-visit")
		.filter({ has: page.locator(`button[aria-label^="Browsed ${name},"]`) });

export const browserVisitHandlers: StepHandler[] = [
	{
		name: "seed the checkout tab on its checkout visit",
		match: /^the session's checkout Browser Tab is on its checkout visit$/,
		run: async ({ world }) => {
			const sessionId = currentSessionId(world.page);
			expect(sessionId, "A Browser Tab needs an open session").toBeTruthy();
			listTabs(world.page, [
				{
					projectSlug: "myapp",
					sessionId,
					loading: false,
					crashed: false,
					appearance: "page",
					viewport: { _tag: "fill" },
					yours: null,
					frameable: false,
					tabId: CHECKOUT,
					visitId: "visit-checkout",
					url: "http://localhost:5173/checkout",
					title: "Checkout · harbor",
					driver: "agent",
					driverEpoch: 3,
				},
			]);
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, FRAME);
		},
	},
	{
		name: "seed a turn that browsed two Page Visits",
		match:
			/^the transcript has a turn that browsed the docs and then the checkout$/,
		run: async ({ world }) => {
			const sessionId = currentSessionId(world.page);
			requireDaemonControl(world.page).sendMessage({
				type: "mock_transcript_snapshot",
				sessionId,
				history: {
					hasMore: false,
					messages: [
						{
							id: "msg-visits-user",
							role: "user",
							time: { created },
							parts: [
								{
									id: "part-visits-user",
									type: "text",
									text: "Check the coupon field",
								},
							],
						},
						{
							id: "msg-visits-agent",
							role: "assistant",
							parentID: "msg-visits-user",
							time: { created: created + 1, completed: created + 60_000 },
							parts: [
								{
									id: "part-visits-dev",
									type: "tool",
									tool: "Bash",
									callID: "call-visits-dev",
									state: {
										status: "completed",
										input: { command: "pnpm dev", description: "pnpm dev" },
										output: "ready",
									},
									time: { start: created + 1000, end: created + 4000 },
								},
								...CALLS.map(([visitId, tool, input], index) => ({
									id: `part-visits-${index}`,
									type: "tool",
									tool,
									callID: `call-visits-${index}`,
									state: {
										status: "completed",
										// Stored events carry a browser tool's arguments as an Unknown tool's raw input.
										input: { tool: "Unknown", name: tool, raw: input },
										// Every result names the docs visit: a row read from text would be wrong.
										output: `Tab ${CHECKOUT} · Page Visit visit-docs`,
										metadata: {
											refs: { _tag: "browserTab", tabId: CHECKOUT, visitId },
										},
									},
									time: {
										start: created + 5000 + 4000 * index,
										end: created + 7000 + 4000 * index,
									},
								})),
								{
									id: "part-visits-reply",
									type: "text",
									text: "Typed save10 into the checkout's coupon field and applied it.",
								},
							],
						},
					],
				},
			});
			await expect(
				world.page.locator("#messages .turn-activity-toggle").first(),
			).toBeVisible();
		},
	},
	{
		name: "assert the turn's Page Visit rows",
		match: /^the turn shows the Page Visits (.+)$/,
		run: async ({ world, match }) => {
			const expected = (match[1] ?? "").split(", ").map((visit) => {
				const parsed = /^(\S+) with (\d+) actions?( live)?$/.exec(visit);
				if (!parsed) throw new Error(`Malformed visit: ${visit}`);
				return {
					page: parsed[1] ?? "",
					actions: parsed[2] ?? "",
					live: !!parsed[3],
				};
			});
			const rows = world.page.getByTestId("browser-visit");
			await expect(rows).toHaveCount(expected.length);
			for (const [index, visit] of expected.entries())
				await expect(
					rows.nth(index).locator("button").first(),
				).toHaveAccessibleName(
					`Browsed ${visit.page}, ${visit.actions} action${visit.actions === "1" ? "" : "s"}${visit.live ? ", live" : ""}`,
				);
		},
	},
	{
		name: "open a Page Visit row",
		match: /^I open the (\S+) visit$/,
		run: async ({ world, match }) => {
			const row = visitRow(world.page, match[1] ?? "");
			const button = row.locator("button").first();
			await button.click();
			await expect(button).toHaveAttribute("aria-expanded", "true");
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "assert a Page Visit's steps",
		match: /^the (\S+) visit lists (.+)$/,
		run: async ({ world, match }) => {
			const steps = visitRow(world.page, match[1] ?? "").getByTestId(
				"browser-visit-step",
			);
			const expected = (match[2] ?? "").split("; ");
			await expect(steps).toHaveCount(expected.length);
			for (const [index, step] of expected.entries())
				await expect
					.poll(async () =>
						(await steps.nth(index).innerText()).replace(/\s+/g, " ").trim(),
					)
					.toBe(step);
		},
	},
	{
		name: "assert a Page Visit's live thumbnail",
		match: /^the (\S+) visit shows the tab's live frame as a thumbnail viewer$/,
		run: async ({ world, match }) => {
			const thumbnail = visitRow(world.page, match[1] ?? "").getByTestId(
				"browser-visit-thumbnail",
			);
			// A shot before the frame decodes would show an empty box.
			await expect(thumbnail.locator("img")).toHaveJSProperty("complete", true);
			const rpc = requireRpcControl(world.page);
			expect(rpc.browserAttaches).toContainEqual({
				tabId: CHECKOUT,
				viewer: "thumbnail",
			});
			// A thumbnail scales the frame and never resizes the tab.
			expect(
				rpc.browserUp.filter(({ viewer }) => viewer === "thumbnail"),
			).toEqual([]);
		},
	},
	{
		name: "assert a Page Visit has no thumbnail",
		match: /^the (\S+) visit shows no thumbnail$/,
		run: async ({ world, match }) => {
			const row = visitRow(world.page, match[1] ?? "");
			await expect(row.getByTestId("browser-visit-step").first()).toBeVisible();
			await expect(row.getByTestId("browser-visit-thumbnail")).toHaveCount(0);
		},
	},
	{
		name: "open a Page Visit's tab",
		match: /^I open the (\S+) visit's tab$/,
		run: async ({ world, match }) => {
			await visitRow(world.page, match[1] ?? "")
				.getByRole("button", { name: "Open tab" })
				.click();
			await world.page
				.getByRole("menuitem", { name: "Open in conduit browser" })
				.click();
		},
	},
	{
		name: "assert the Browser view shows the checkout tab",
		match: /^the Browser view shows (\S+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("browser-address")).toHaveText(
				match[1] ?? "",
			);
			await expect(world.page.getByTestId("browser-frame")).toBeVisible();
		},
	},
];
