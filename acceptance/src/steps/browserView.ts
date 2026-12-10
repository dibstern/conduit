import { readFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import type { StepHandler } from "../runtime.js";
import { requireRpcControl, setSessionRowStatus } from "./shared.js";

const CHECKOUT = "tab-checkout";
// The harbor checkout from the V1 mockup, as the tab's screencast sends it.
const FRAME = {
	_tag: "frame",
	data: readFileSync(
		new URL(
			"../../../test/fixtures/browser/checkout-frame.jpg",
			import.meta.url,
		),
	).toString("base64"),
	width: 726,
	height: 784,
} as const;
// On the Apply button, where the agent's pointer rests in V1.
const POINTER = { _tag: "agentPointer", x: 352, y: 341 } as const;

/** The tab list the mock last served, so an echo replaces one field of it. */
const listedTabs = new WeakMap<Page, readonly Record<string, unknown>[]>();

const currentSessionId = (page: Page) =>
	new URL(page.url()).pathname.split("/")[2] ?? "";

function listTabs(page: Page, tabs: readonly Record<string, unknown>[]): void {
	listedTabs.set(page, tabs);
	requireRpcControl(page).setDaemonList("SubscribeBrowserTabs", { tabs });
}

function echoOnCheckout(page: Page, fields: Record<string, unknown>): void {
	listTabs(
		page,
		(listedTabs.get(page) ?? []).map((tab) =>
			tab["tabId"] === CHECKOUT ? { ...tab, ...fields } : tab,
		),
	);
}

/** Every payload of one RPC the view has sent for the checkout tab. */
const sent = (page: Page, tag: string) =>
	requireRpcControl(page)
		.getRequests()
		.filter(
			(request) => request.tag === tag && request.payload["tabId"] === CHECKOUT,
		)
		.map((request) => request.payload);

const toggle = (page: Page) => page.getByTestId("browser-driver-toggle");

async function openMenu(page: Page, testId: string, label: string) {
	await page.getByTestId(testId).click();
	// Park the pointer so the trigger's hover cannot leak into a shot.
	await page.mouse.move(0, 0);
	await expect(page.getByRole("menu", { name: label })).toBeVisible();
}

export const browserViewHandlers: StepHandler[] = [
	{
		name: "seed the session's checkout Browser Tab",
		match:
			/^the session's (agent|user) drives its checkout Browser Tab at epoch (\d+)( beside an API docs tab)?$/,
		run: async ({ world, match }) => {
			const sessionId = currentSessionId(world.page);
			expect(sessionId, "A Browser Tab needs an open session").toBeTruthy();
			const tab = {
				projectSlug: "myapp",
				sessionId,
				loading: false,
				appearance: "page",
				viewport: { _tag: "fill" },
			};
			listTabs(world.page, [
				{
					...tab,
					tabId: CHECKOUT,
					visitId: "visit-checkout",
					url: "http://localhost:5173/checkout",
					title: "Checkout · harbor",
					driver: match[1],
					driverEpoch: Number(match[2]),
				},
				...(match[3]
					? [
							{
								...tab,
								tabId: "tab-docs",
								visitId: null,
								url: "http://localhost:5173/docs/api",
								title: "API docs",
								driver: "user",
								driverEpoch: 0,
							},
						]
					: []),
			]);
			const rpc = requireRpcControl(world.page);
			rpc.sendBrowserStream(CHECKOUT, FRAME);
			rpc.sendBrowserStream(CHECKOUT, POINTER);
			rpc.sendBrowserStream(CHECKOUT, {
				_tag: "navigation",
				url: "http://localhost:5173/checkout",
				title: "Checkout · harbor",
				loading: false,
				canGoBack: true,
				canGoForward: false,
			});
			await expect(world.page.getByTestId("views-rail-browser")).toBeVisible();
		},
	},
	{
		name: "start the session's Run",
		match: /^the session's Run (?:is in progress|starts)$/,
		run: async ({ world }) => {
			setSessionRowStatus(world.page, currentSessionId(world.page), "busy");
		},
	},
	{
		name: "open the Browser view",
		match: /^I open the Browser view$/,
		run: async ({ world }) => {
			await world.page.keyboard.press("Alt+Digit6");
			// A shot before the frame decodes would show an empty surface.
			await expect(world.page.getByTestId("browser-frame")).toHaveJSProperty(
				"complete",
				true,
			);
		},
	},
	{
		name: "widen the Browser pane",
		match: /^I widen the Browser pane as far as it goes$/,
		run: async ({ world }) => {
			const handle = world.page.getByRole("separator", {
				name: "Resize Browser pane",
			});
			await handle.press("End");
			// Its focus ring would edge into the pane's shot.
			await handle.blur();
		},
	},
	{
		name: "narrow the Browser pane",
		match: /^I narrow the Browser pane as far as it goes$/,
		run: async ({ world }) => {
			const handle = world.page.getByRole("separator", {
				name: "Resize Browser pane",
			});
			await handle.press("Home");
			await handle.blur();
		},
	},
	{
		name: "assert the tab's controls fit the pane",
		match: /^the tab's controls fit inside the pane$/,
		run: async ({ world }) => {
			const pane = await world.page
				.getByTestId("browser-surface")
				.boundingBox();
			for (const control of [
				toggle(world.page),
				world.page.getByTestId("browser-viewport"),
				world.page.getByTestId("browser-more"),
			]) {
				const box = await control.boundingBox();
				expect(
					box &&
						pane &&
						box.x >= pane.x &&
						box.x + box.width <= pane.x + pane.width,
					`${await control.textContent()} sits inside the pane`,
				).toBe(true);
			}
		},
	},
	{
		name: "assert the Driver toggle",
		match: /^the Driver toggle reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(toggle(world.page)).toHaveText(match[1] ?? "");
		},
	},
	{
		name: "assert the address",
		match: /^the address reads (\S+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("browser-address")).toHaveText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert the Browser tabs",
		match: /^the Browser tabs read (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("browser-tab")).toHaveText(
				(match[1] ?? "").split(", "),
			);
		},
	},
	{
		name: "assert the ring and the agent's pointer",
		match:
			/^(the agent's|your) ring shows on the page (with|without) the agent's pointer$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("browser-ring")).toHaveAttribute(
				"data-driver",
				match[1] === "your" ? "user" : "agent",
			);
			await expect(world.page.getByTestId("browser-agent-pointer")).toHaveCount(
				match[2] === "with" ? 1 : 0,
			);
		},
	},
	{
		name: "click the Driver toggle",
		match: /^I click the Driver toggle$/,
		run: async ({ world }) => {
			await toggle(world.page).click();
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "assert the Driver switches sent",
		match: /^the view has sent Driver switches to (.+)$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					sent(world.page, "SetBrowserDriver").map(
						({ driver, epoch }) => `${driver} at epoch ${epoch}`,
					),
				)
				.toEqual((match[1] ?? "").split(", "));
		},
	},
	{
		name: "echo the Driver on the tab's stream",
		match: /^the tab's stream echoes the Driver (agent|user) at epoch (\d+)$/,
		run: async ({ world, match }) => {
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, {
				_tag: "driver",
				driver: match[1] === "agent" ? "agent" : "user",
				epoch: Number(match[2]),
			});
		},
	},
	{
		name: "echo the Driver on the tab list",
		match: /^the tab list echoes the Driver (agent|user) at epoch (\d+)$/,
		run: async ({ world, match }) => {
			echoOnCheckout(world.page, {
				driver: match[1],
				driverEpoch: Number(match[2]),
			});
		},
	},
	{
		name: "open the tab's ⋯ menu",
		match: /^I open the tab's ⋯ menu$/,
		run: async ({ world }) => {
			await openMenu(world.page, "browser-more", "Tab actions");
		},
	},
	{
		name: "choose an appearance",
		match: /^I choose the appearance (.+)$/,
		run: async ({ world, match }) => {
			await openMenu(world.page, "browser-more", "Tab actions");
			await world.page
				.getByRole("menuitemradio", { name: match[1] ?? "", exact: true })
				.click();
		},
	},
	{
		name: "assert the appearance changes sent",
		match: /^the view has sent one appearance change to (\S+)$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					sent(world.page, "SetBrowserTabAppearance").map(
						({ appearance }) => appearance,
					),
				)
				.toEqual([match[1]]);
		},
	},
	{
		name: "echo the appearance on the tab list",
		match: /^the tab list echoes the appearance (\S+)$/,
		run: async ({ world, match }) => {
			echoOnCheckout(world.page, { appearance: match[1] });
		},
	},
	{
		name: "assert the checked appearance",
		match: /^the ⋯ menu checks the appearance (.+)$/,
		run: async ({ world, match }) => {
			await openMenu(world.page, "browser-more", "Tab actions");
			await expect(
				world.page.getByRole("menuitemradio", { checked: true }),
			).toHaveAccessibleName(match[1] ?? "");
			await world.page.keyboard.press("Escape");
		},
	},
	{
		name: "choose a viewport preset",
		match: /^I choose the (Phone|Tablet|Desktop) viewport$/,
		run: async ({ world, match }) => {
			await openMenu(world.page, "browser-viewport", "Viewport");
			await world.page
				.getByRole("menuitemradio", { name: new RegExp(`^${match[1]}`) })
				.click();
		},
	},
	{
		name: "assert the viewport changes sent",
		match: /^the view has sent one viewport change to the (\S+) preset$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					sent(world.page, "SetBrowserViewport").map(
						({ viewport }) => viewport,
					),
				)
				.toEqual([{ _tag: "preset", preset: match[1] }]);
		},
	},
];
