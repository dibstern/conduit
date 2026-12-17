import { expect, type Page } from "@playwright/test";
import type { StepHandler } from "../runtime.js";
import {
	CHECKOUT,
	currentSessionId,
	echoOnCheckout,
	listTabs,
	sent,
} from "./browserView.js";
import { requireRpcControl } from "./shared.js";

const statePage = (page: Page) => page.getByTestId("browser-state");

export const browserStatePagesHandlers: StepHandler[] = [
	{
		name: "hold back the checkout tab's first frame",
		match: /^the checkout tab is still loading its first frame$/,
		run: async ({ world }) => {
			const slots = requireRpcControl(world.page).browserSlots.get(CHECKOUT);
			slots?.delete("frame");
			slots?.delete("agentPointer");
			echoOnCheckout(world.page, { loading: true });
		},
	},
	{
		name: "open the Browser view before its first frame",
		match:
			/^I (open the Browser view|choose the Browser view card) to its loading page$/,
		run: async ({ world, match }) => {
			const page = world.page;
			if (match[1] === "open the Browser view")
				await page.keyboard.press("Alt+Digit6");
			else await page.getByTestId("overflow-view-browser").click();
			const loading = page.getByTestId("browser-loading");
			await expect(loading).toBeVisible();
			if (match[1] === "choose the Browser view card")
				// The phone view grows in; shoot only once it has come to rest.
				await expect
					.poll(async () => (await loading.boundingBox())?.width)
					.toBe(page.viewportSize()?.width);
			await page.mouse.move(8, 8);
		},
	},
	{
		name: "close every Browser Tab",
		match: /^the session's Browser Tabs all close$/,
		run: async ({ world }) => {
			listTabs(world.page, []);
		},
	},
	{
		name: "crash the checkout tab",
		match: /^the checkout tab crashes$/,
		run: async ({ world }) => {
			echoOnCheckout(world.page, { crashed: true });
		},
	},
	{
		name: "refuse a navigation on the checkout tab",
		match:
			/^the session network policy refuses the checkout tab's navigation to ([\w.-]+):(\d+) as ([\w-]+)$/,
		run: async ({ world, match }) => {
			const [host = "", port = "", reason = ""] = match.slice(1);
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, {
				_tag: "navigation",
				url: `http://${host}:${port}/`,
				title: "",
				loading: false,
				canGoBack: true,
				canGoForward: false,
				refused: { host, port: Number(port), reason },
			});
		},
	},
	{
		name: "drop the tab's stream socket",
		match: /^the tab's stream drops$/,
		run: async ({ world }) => {
			requireRpcControl(world.page).dropBrowserStream();
		},
	},
	{
		name: "update conduit's stream format",
		match: /^conduit updates to a new stream format$/,
		run: async ({ world }) => {
			requireRpcControl(world.page).updateBrowserStreamFormat();
		},
	},
	{
		name: "let the tab's stream reopen",
		match: /^the tab's stream comes back$/,
		run: async ({ world }) => {
			requireRpcControl(world.page).browserStreamDown = false;
		},
	},
	{
		name: "assert the Browser's state page",
		match:
			/^the Browser's (empty|loading|refused|crashed|reconnecting|stale) page reads (.+)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			if (match[1] === "loading") {
				await expect(statePage(page)).toHaveCount(0);
				await expect(page.getByTestId("browser-loading")).toHaveText(
					match[2] ?? "",
				);
				return;
			}
			await expect(statePage(page)).toHaveAttribute(
				"data-state",
				match[1] ?? "",
			);
			await expect(statePage(page).getByRole("heading")).toHaveText(
				match[2] ?? "",
			);
		},
	},
	{
		name: "assert more of the Browser's state page",
		match: /^the Browser's state page also says (.+)$/,
		run: async ({ world, match }) => {
			await expect(statePage(world.page)).toContainText(match[1] ?? "");
		},
	},
	{
		name: "choose the state page's action",
		match: /^I choose (.+) on the Browser's state page$/,
		run: async ({ world, match }) => {
			await statePage(world.page)
				.getByRole("button", { name: match[1] ?? "", exact: true })
				.click();
		},
	},
	{
		name: "expand the Browser pane",
		match: /^I expand the Browser pane$/,
		run: async ({ world }) => {
			const expand = world.page.locator("#files-pane-expand");
			await expand.click();
			await expect(expand).toHaveAttribute("aria-pressed", "true");
		},
	},
	{
		name: "assert the Terminal took the Browser's place",
		match: /^the Terminal shows in place of the Browser$/,
		run: async ({ world }) => {
			await expect(world.page.locator("#terminal-panel")).toBeVisible();
			await expect(world.page.getByTestId("side-pane-files")).toHaveCount(0);
		},
	},
	{
		name: "assert the tab reopens sent",
		match: /^the view has sent one tab reopen for (\S+)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const reopens = () =>
				requireRpcControl(page)
					.getRequests()
					.filter((request) => request.tag === "OpenBrowserTab")
					.map((request) => request.payload);
			await expect.poll(reopens).toHaveLength(1);
			expect(reopens()[0]).toMatchObject({
				sessionId: currentSessionId(page),
				target: { _tag: "url", url: match[1] },
			});
		},
	},
	{
		name: "assert the Go backs sent",
		match: /^the view has sent one Go back for the checkout tab$/,
		run: async ({ world }) => {
			await expect
				.poll(() =>
					sent(world.page, "NavigateBrowserTab").map(
						({ navigation }) => navigation,
					),
				)
				.toEqual([{ _tag: "back" }]);
		},
	},
	{
		name: "assert the page is back",
		match: /^the page is back with no state page over it$/,
		run: async ({ world }) => {
			const page = world.page;
			await expect(statePage(page)).toHaveCount(0);
			await expect(page.getByTestId("browser-frame")).toHaveJSProperty(
				"complete",
				true,
			);
		},
	},
];
