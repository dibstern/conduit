import { expect, type Locator, type Page } from "@playwright/test";
import { BrowserTabId } from "../../../src/lib/contracts/browser.js";
import type { StepHandler } from "../runtime.js";
import { currentSessionId, FRAME, listTabs } from "./browserView.js";
import { visitRow } from "./browserVisits.js";
import { chatLink, serverRow } from "./servers.js";
import { requireRpcControl } from "./shared.js";

const OPENED = BrowserTabId.make("tab-opened");

const openMenu = (page: Page) => page.getByRole("menu", { name: /^Open / });
const choice = (page: Page, name: string) =>
	openMenu(page).getByRole("menuitem", { name });

/** Every target the page has asked the daemon to open a tab on. */
const openedTargets = (page: Page) =>
	requireRpcControl(page)
		.getRequests()
		.filter((request) => request.tag === "OpenBrowserTab")
		.map((request) => request.payload);

/** Clicks what asks where, then parks the pointer so its hover cannot leak into a shot. */
async function askWhere(page: Page, opener: Locator) {
	await opener.click();
	await page.mouse.move(0, 0);
	await expect(openMenu(page)).toBeVisible();
}

export const openAsksWhereHandlers: StepHandler[] = [
	{
		name: "the daemon opens requested tabs",
		match: /^the daemon opens each tab it is asked to open$/,
		run: async ({ world }) => {
			const page = world.page;
			const rpc = requireRpcControl(page);
			rpc.setStubs({
				OpenBrowserTab: ({ sessionId, target }) => {
					const url =
						target._tag === "server"
							? `http://localhost:${target.port}/`
							: target.url;
					listTabs(page, [
						{
							projectSlug: "myapp",
							sessionId,
							tabId: OPENED,
							visitId: null,
							url,
							title: "",
							loading: false,
							crashed: false,
							appearance: "page",
							viewport: { _tag: "fill" },
							yours: null,
							frameable: false,
							driver: "user",
							driverEpoch: 0,
						},
					]);
					rpc.sendBrowserStream(OPENED, FRAME);
					rpc.sendBrowserStream(OPENED, {
						_tag: "navigation",
						url,
						title: "",
						loading: false,
						canGoBack: false,
						canGoForward: false,
					});
					return { tabId: OPENED };
				},
			});
		},
	},
	{
		name: "choose Open on a server",
		match: /^I choose Open on the server on port (\d+)$/,
		run: async ({ world, match }) => {
			await askWhere(
				world.page,
				serverRow(world.page, match[1]).getByRole("button", { name: /^Open / }),
			);
		},
	},
	{
		name: "click a live chip",
		match: /^I click the live chip to (\S+)$/,
		run: async ({ world, match }) => {
			await askWhere(world.page, chatLink(world.page, match[1]));
		},
	},
	{
		name: "choose Open tab on a visit",
		match: /^I choose Open tab on the (\S+) visit$/,
		run: async ({ world, match }) => {
			await askWhere(
				world.page,
				visitRow(world.page, match[1] ?? "").getByRole("button", {
					name: "Open tab",
				}),
			);
		},
	},
	{
		name: "assert the choices on offer",
		match: /^the open (menu|sheet) offers (.+)$/,
		run: async ({ world, match }) => {
			const menu = openMenu(world.page);
			await expect(menu.getByRole("menuitem")).toHaveText(
				(match[2] ?? "").split(", "),
			);
			const sheet = menu.and(world.page.locator("[data-sheet-edge]"));
			await expect(sheet).toHaveCount(match[1] === "sheet" ? 1 : 0);
		},
	},
	{
		name: "assert where a new tab opens",
		match: /^its new tab opens (\S+)$/,
		run: async ({ world, match }) => {
			const newTab = choice(world.page, "Open in new tab");
			await expect(newTab).toHaveAttribute("href", match[1] ?? "");
			await expect(newTab).toHaveAttribute("target", "_blank");
			await expect(newTab).toHaveAttribute("rel", "noopener noreferrer");
		},
	},
	{
		name: "choose where to open",
		match: /^I choose (Open in conduit browser|Copy link)$/,
		run: async ({ world, match }) => {
			await world.page
				.context()
				.grantPermissions(["clipboard-read", "clipboard-write"]);
			await choice(world.page, match[1] ?? "").click();
			await expect(openMenu(world.page)).toBeHidden();
		},
	},
	{
		name: "dismiss the open menu",
		match: /^I dismiss the open menu$/,
		run: async ({ world }) => {
			await world.page.keyboard.press("Escape");
			await expect(openMenu(world.page)).toBeHidden();
		},
	},
	{
		name: "assert one tab opened on a target",
		match:
			/^the daemon is asked once to open a tab on (?:the server on port (\d+)|(\S+))$/,
		run: async ({ world, match }) => {
			const target = match[1]
				? { _tag: "server", port: Number(match[1]) }
				: { _tag: "url", url: match[2] };
			await expect
				.poll(() => openedTargets(world.page))
				.toEqual([
					{
						_tag: "OpenBrowserTab",
						sessionId: currentSessionId(world.page),
						target,
					},
				]);
		},
	},
	{
		name: "assert no tab opened",
		match: /^the daemon is asked to open no tab$/,
		run: async ({ world }) => {
			expect(openedTargets(world.page)).toEqual([]);
		},
	},
];
