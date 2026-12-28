import { readFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import { Schema } from "effect";
import { BrowserStreamUp } from "../../../src/lib/contracts/browser.js";
import type { StepHandler } from "../runtime.js";
import {
	requireDaemonControl,
	requireRpcControl,
	setSessionRowStatus,
} from "./shared.js";

export const CHECKOUT = "tab-checkout";
// The harbor checkout from the V1 mockup, as the tab's screencast sends it.
const frame = (file: string, width: number, height: number) =>
	({
		_tag: "frame",
		data: readFileSync(
			new URL(`../../../test/fixtures/browser/${file}`, import.meta.url),
		),
		width,
		height,
		zoom: 1,
		scrollX: 0,
		scrollY: 0,
		seq: 0,
		epoch: 0,
		tier: "sharp",
		codec: "jpeg",
		key: true,
	}) as const;
export const FRAME = frame("checkout-frame.jpg", 726, 784);
// Wider than the phone dock, so filling the dock would crop its sides.
export const LANDSCAPE_FRAME = frame("checkout-landscape-frame.jpg", 726, 400);
// On the Apply button, where the agent's pointer rests in V1.
const POINTER = { _tag: "agentPointer", x: 352, y: 341 } as const;
// The same checkout at the phone's full-view size, from the V9 mockup.
const PHONE_FRAME = frame("checkout-phone-frame.jpg", 393, 754);
// Beside the coupon field, where the agent's pointer rests in V8.
const PHONE_POINTER = { _tag: "agentPointer", x: 124, y: 498 } as const;

/** The tab list the mock last served, so an echo replaces one field of it. */
const listedTabs = new WeakMap<Page, readonly Record<string, unknown>[]>();

export const currentSessionId = (page: Page) =>
	new URL(page.url()).pathname.split("/")[2] ?? "";

export function listTabs(
	page: Page,
	tabs: readonly Record<string, unknown>[],
): void {
	listedTabs.set(page, tabs);
	requireRpcControl(page).setDaemonList("SubscribeBrowserTabs", { tabs });
}

/** Lists one more tab beside the ones the mock already serves. */
export function listTabBeside(
	page: Page,
	tab: Readonly<Record<string, unknown>>,
): void {
	listTabs(page, [...(listedTabs.get(page) ?? []), tab]);
}

export function echoOnCheckout(
	page: Page,
	fields: Record<string, unknown>,
): void {
	listTabs(
		page,
		(listedTabs.get(page) ?? []).map((tab) =>
			tab["tabId"] === CHECKOUT ? { ...tab, ...fields } : tab,
		),
	);
}

/** Every payload of one RPC the view has sent for the checkout tab. */
export const sent = (page: Page, tag: string) =>
	requireRpcControl(page)
		.getRequests()
		.filter(
			(request) => request.tag === tag && request.payload["tabId"] === CHECKOUT,
		)
		.map((request) => request.payload);

/** What the view has sent up the checkout tab's stream, oldest first. */
const sentUp = (page: Page) =>
	requireRpcControl(page)
		.browserUp.filter(({ tabId }) => tabId === CHECKOUT)
		.map(({ message }) => Schema.decodeUnknownSync(BrowserStreamUp)(message));

/** Where a point on a frame `width` page pixels wide shows on screen, and the frame's scale. */
async function onScreen(page: Page, width: number, x: number, y: number) {
	const frameBox = await page.getByTestId("browser-frame").boundingBox();
	if (!frameBox) throw new Error("The page's frame is not showing");
	const scale = frameBox.width / width;
	return { x: frameBox.x + x * scale, y: frameBox.y + y * scale, scale };
}

/** A finger on the page, through CDP touch events the page also sees as pointer events. */
async function touchPage(page: Page, x: number, y: number, rise = 0) {
	await touch(page, await onScreen(page, PHONE_FRAME.width, x, y), -rise);
}

/** Resolves once the view has drawn a frame: its canvas stays blank until a picture decodes. */
export const frameDrawn = (page: Page) =>
	expect
		.poll(() =>
			page
				.getByTestId("browser-frame")
				.evaluate((canvas: HTMLCanvasElement) =>
					canvas.width > 0
						? (canvas
								.getContext("2d")
								?.getImageData(canvas.width / 2, canvas.height / 2, 1, 1)
								.data[3] ?? 0)
						: 0,
				),
		)
		.toBeGreaterThan(0);

/**
 * A finger down at a screen point, moved `dy` pixels down in twelve steps, then lifted. It
 * rests before the lift, as a pan does, so the page moves exactly `dy` with no glide after.
 */
export async function touch(page: Page, at: { x: number; y: number }, dy = 0) {
	const cdp = await page.context().newCDPSession(page);
	try {
		await cdp.send("Input.dispatchTouchEvent", {
			type: "touchStart",
			touchPoints: [{ x: at.x, y: at.y }],
		});
		for (let step = 1; step <= 12 && dy !== 0; step++)
			await cdp.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: [{ x: at.x, y: at.y + (dy * step) / 12 }],
			});
		// test-waits-allow real-wait: the glide reads the finger's speed from real event timestamps.
		if (dy !== 0) await page.waitForTimeout(150);
		await cdp.send("Input.dispatchTouchEvent", {
			type: "touchEnd",
			touchPoints: [],
		});
	} finally {
		await cdp.detach();
	}
}

const toggle = (page: Page) => page.getByTestId("browser-driver-toggle");

/** The input the page has received apart from viewer reports. */
export const sentInput = (page: Page) =>
	sentUp(page).filter(
		({ _tag }) =>
			!["viewerTheme", "viewerSize", "decodes", "wantStats"].includes(_tag),
	);

const thisDevice = (page: Page) =>
	page.getByRole("button", { name: "This device" });
const openInBrowser = (page: Page) =>
	page.getByRole("link", { name: "Open in browser" });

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
			/^the session's (agent|user) drives its (phone )?checkout Browser Tab at epoch (\d+)( beside an API docs tab)?$/,
		run: async ({ world, match }) => {
			const sessionId = currentSessionId(world.page);
			expect(sessionId, "A Browser Tab needs an open session").toBeTruthy();
			const tab = {
				projectSlug: "myapp",
				sessionId,
				loading: false,
				crashed: false,
				appearance: "page",
				viewport: { _tag: "fill" },
				yours: null,
				frameable: false,
			};
			listTabs(world.page, [
				{
					...tab,
					tabId: CHECKOUT,
					visitId: "visit-checkout",
					url: "http://localhost:5173/checkout",
					title: "Checkout · harbor",
					driver: match[1],
					driverEpoch: Number(match[3]),
				},
				...(match[4]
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
			const phone = match[2] !== undefined;
			const rpc = requireRpcControl(world.page);
			rpc.sendBrowserStream(CHECKOUT, phone ? PHONE_FRAME : FRAME);
			rpc.sendBrowserStream(CHECKOUT, phone ? PHONE_POINTER : POINTER);
			rpc.sendBrowserStream(CHECKOUT, {
				_tag: "navigation",
				url: "http://localhost:5173/checkout",
				title: "Checkout · harbor",
				loading: false,
				canGoBack: true,
				canGoForward: false,
			});
			// The phone has no rail; its views sheet shows Browser once the tab lands.
			if (!phone)
				await expect(
					world.page.getByTestId("views-rail-browser"),
				).toBeVisible();
		},
	},
	{
		name: "choose the Browser view card",
		match: /^I choose the Browser view card$/,
		run: async ({ world }) => {
			await world.page.getByTestId("overflow-view-browser").click();
			await frameDrawn(world.page);
			// The view grows in; measure and tap only once it has come to rest.
			await expect
				.poll(
					async () =>
						(await world.page.getByTestId("browser-frame").boundingBox())
							?.width,
				)
				.toBe(world.page.viewportSize()?.width);
			// The tap leaves the pointer over the page; park it on the title.
			await world.page.mouse.move(8, 8);
		},
	},
	{
		name: "assert the phone Browser header",
		match:
			/^the phone header reads Browser, then the 44px Driver toggle, then the tab count (\d+), then close$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const count = page.getByTestId("browser-tab-count");
			await expect(count).toHaveText(match[1] ?? "");
			const boxes = [];
			for (const part of [
				page.getByRole("heading", { name: "Browser", exact: true }),
				toggle(page),
				count,
				page.getByTestId("browser-close"),
			]) {
				const box = await part.boundingBox();
				if (!box) throw new Error("A header part is not showing");
				boxes.push(box);
			}
			expect(boxes[1]?.height).toBe(44);
			const width = page.viewportSize()?.width ?? 0;
			for (const [i, box] of boxes.entries()) {
				expect(
					box.x + box.width,
					"Each part fits on the phone",
				).toBeLessThanOrEqual(width);
				const next = boxes[i + 1];
				if (next)
					expect(
						box.x + box.width,
						"The parts run left to right",
					).toBeLessThanOrEqual(next.x);
			}
		},
	},
	{
		name: "assert the tab count",
		match: /^the tab count reads (\d+)$/,
		run: async ({ world, match }) => {
			// The strip it stands in for has no room.
			await expect(
				world.page.getByRole("tablist", { name: "Browser tabs" }),
			).toBeHidden();
			await expect(world.page.getByTestId("browser-tab-count")).toHaveText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "choose a tab from the tab count",
		match: /^I choose the tab (.+) from the tab count$/,
		run: async ({ world, match }) => {
			await openMenu(world.page, "browser-tab-count", "Browser tabs");
			await world.page
				.getByRole("menuitemradio", { name: match[1] ?? "", exact: true })
				.click();
		},
	},
	{
		name: "close the tab from the tab count",
		match: /^I close the tab from the tab count$/,
		run: async ({ world }) => {
			await openMenu(world.page, "browser-tab-count", "Browser tabs");
			await world.page.getByRole("menuitem", { name: "Close tab" }).click();
		},
	},
	{
		name: "assert the checkout tab was closed",
		match: /^the checkout tab is closed$/,
		run: async ({ world }) => {
			await expect
				.poll(() => sent(world.page, "CloseBrowserTab"))
				.toEqual([{ _tag: "CloseBrowserTab", tabId: CHECKOUT }]);
		},
	},
	{
		name: "close the phone Browser",
		match: /^I close the phone Browser$/,
		run: async ({ world }) => {
			await world.page.getByTestId("browser-close").click();
		},
	},
	{
		name: "assert chat is back with Browser still offered",
		match: /^the chat shows again and the Browser view card is still offered$/,
		run: async ({ world }) => {
			await expect(world.page.locator("#right-pane")).toHaveCount(0);
			await expect(world.page.locator("#input")).toBeFocused();
			await world.page.getByTestId("session-bar-island-overflow").click();
			await expect(
				world.page.getByTestId("overflow-view-browser"),
			).toBeVisible();
			await expect(
				requireRpcControl(world.page)
					.getRequests()
					.filter((request) => request.tag === "CloseBrowserTab"),
			).toEqual([]);
		},
	},
	{
		name: "tap the page",
		match: /^I tap the page at (\d+), (\d+)$/,
		run: async ({ world, match }) => {
			await touchPage(world.page, Number(match[1]), Number(match[2]));
		},
	},
	{
		name: "tap the page as iOS does",
		match:
			/^I tap the page at (\d+), (\d+), and iOS follows the tap with mouse events$/,
		run: async ({ world, match }) => {
			const at = await onScreen(
				world.page,
				PHONE_FRAME.width,
				Number(match[1]),
				Number(match[2]),
			);
			await touch(world.page, at);
			// iOS sends these even after a prevented pointerdown; Chromium does not, so the test does.
			await world.page
				.getByTestId("browser-surface")
				.evaluate((surface, { x, y }) => {
					for (const [type, buttons] of [
						["mousemove", 0],
						["mousedown", 1],
						["mouseup", 0],
					] as const)
						surface.dispatchEvent(
							new MouseEvent(type, {
								bubbles: true,
								cancelable: true,
								clientX: x,
								clientY: y,
								button: 0,
								buttons,
								detail: 1,
							}),
						);
				}, at);
		},
	},
	{
		name: "pan the page",
		match: /^I pan the page up by (\d+) pixels$/,
		run: async ({ world, match }) => {
			await touchPage(world.page, 196, 300, Number(match[1]));
		},
	},
	{
		name: "assert the input sent to the page",
		match:
			/^the page has received one click (at|within a screen pixel of) (\d+), (\d+)(?:, then wheel scrolling down by (\d+) pixels)?$/,
		run: async ({ world, match }) => {
			const [clickX, clickY] = [Number(match[2]), Number(match[3])];
			// A mouse lands on whole screen pixels, each 1 / scale page pixels wide.
			const slack =
				match[1] === "at"
					? 0.5
					: 1 / (await onScreen(world.page, FRAME.width, 0, 0)).scale;
			const near = (value: number, target: number) =>
				Math.abs(value - target) <= slack ? target : value;
			// Consecutive wheel messages add up to one scroll.
			const summary = () => {
				const lines: string[] = [];
				for (const message of sentUp(world.page)) {
					if (message._tag === "pointer")
						lines.push(
							`${message.kind} ${message.button} ${near(message.x, clickX)}, ${near(message.y, clickY)}`,
						);
					if (message._tag !== "wheel") continue;
					const last = lines.at(-1)?.match(/^wheel (-?\d+), (-?\d+)$/);
					const [x, y] = last ? [Number(last[1]), Number(last[2])] : [0, 0];
					if (last) lines.pop();
					lines.push(
						`wheel ${Math.round(x + message.deltaX)}, ${Math.round(y + message.deltaY)}`,
					);
				}
				return lines;
			};
			const at = `${clickX}, ${clickY}`;
			await expect
				.poll(summary)
				.toEqual([
					`move none ${at}`,
					`down left ${at}`,
					`up left ${at}`,
					...(match[4] ? [`wheel 0, ${match[4]}`] : []),
				]);
		},
	},
	{
		name: "report the page's field focus on the stream",
		match: /^the tab's stream reports the page's field (focused|blurred)$/,
		run: async ({ world, match }) => {
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, {
				_tag: "editableFocus",
				focused: match[1] === "focused",
			});
		},
	},
	{
		name: "assert the keyboard input's focus",
		match: /^the keyboard input (has|does not have) focus$/,
		run: async ({ world, match }) => {
			const input = world.page.getByTestId("browser-keyboard");
			if (match[1] === "has") await expect(input).toBeFocused();
			else await expect(input).not.toBeFocused();
		},
	},
	{
		name: "assert the field above the keyboard",
		match:
			/^the field at (\d+) shows above the keyboard, and the driving frame runs on under it$/,
		run: async ({ world, match }) => {
			const fieldY = Number(match[1]);
			const read = () =>
				world.page.evaluate(
					([y, width]) => {
						const ring = document.querySelector('[data-testid="browser-ring"]');
						const frame = document.querySelector(
							'[data-testid="browser-frame"]',
						);
						const surface = document.querySelector(
							'[data-testid="browser-surface"]',
						);
						const viewport = window.visualViewport;
						if (!ring || !frame || !surface || !viewport) return undefined;
						const keyboardTop = viewport.offsetTop + viewport.height;
						const box = frame.getBoundingClientRect();
						const page = surface.getBoundingClientRect();
						const field = box.top + (y * box.width) / width;
						// iOS's see-through keyboard bar shows the page below the keyboard top, so a frame
						// ending there reads as a box around the field.
						const ringBottom = ring.getBoundingClientRect().bottom;
						return {
							frameRunsUnderKeyboard:
								ringBottom > keyboardTop &&
								Math.abs(ringBottom - page.bottom) <= 1,
							fieldAboveKeyboard: field < keyboardTop,
							fieldBelowTop: field > page.top,
						};
					},
					[fieldY, PHONE_FRAME.width] as const,
				);
			await expect.poll(read).toEqual({
				frameRunsUnderKeyboard: true,
				fieldAboveKeyboard: true,
				fieldBelowTop: true,
			});
		},
	},
	{
		name: "assert the reported viewer sizes",
		match: /^the view has only ever reported the size (\d+) × (\d+)$/,
		run: async ({ world, match }) => {
			const sizes = sentUp(world.page).flatMap((message) =>
				message._tag === "viewerSize"
					? [`${message.width} × ${message.height}`]
					: [],
			);
			expect(new Set(sizes)).toEqual(new Set([`${match[1]} × ${match[2]}`]));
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
			await frameDrawn(world.page);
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
		name: "choose Fill and assert the pane's size goes again",
		match: /^choosing Fill the pane sends it, with this pane's size again$/,
		run: async ({ world }) => {
			const sizes = () =>
				sentUp(world.page).filter((message) => message._tag === "viewerSize")
					.length;
			await expect.poll(sizes).toBeGreaterThan(0);
			const before = sizes();
			await openMenu(world.page, "browser-viewport", "Viewport");
			await world.page
				.getByRole("menuitemradio", { name: /^Fill the pane/ })
				.click();
			await expect
				.poll(() =>
					sent(world.page, "SetBrowserViewport").map(
						({ viewport }) => viewport,
					),
				)
				.toEqual([{ _tag: "fill" }]);
			await expect.poll(sizes).toBe(before + 1);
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
	{
		name: "assert the page is drawn smaller than its own size",
		match: /^the page is drawn smaller than its own (\d+) pixel width$/,
		run: async ({ world, match }) => {
			const { scale } = await onScreen(world.page, Number(match[1]), 0, 0);
			expect(scale).toBeLessThan(1);
		},
	},
	{
		name: "click the page",
		match: /^I click the page at (\d+), (\d+)$/,
		run: async ({ world, match }) => {
			const at = await onScreen(
				world.page,
				FRAME.width,
				Number(match[1]),
				Number(match[2]),
			);
			await world.page.mouse.click(at.x, at.y);
		},
	},
	{
		name: "scroll the page with the wheel",
		match: /^I scroll the page down by (\d+) pixels with the wheel$/,
		run: async ({ world, match }) => {
			// The wheel turns by screen pixels; the page scrolls by its own.
			const { scale } = await onScreen(world.page, FRAME.width, 0, 0);
			await world.page.mouse.wheel(0, Number(match[1]) * scale);
		},
	},
	{
		name: "type into the page",
		match: /^I type (\S+) into the page$/,
		run: async ({ world, match }) => {
			await world.page.keyboard.type(match[1] ?? "");
		},
	},
	{
		name: "press a key",
		match: /^I press (\S+) in the page$/,
		run: async ({ world, match }) => {
			await world.page.keyboard.press(match[1] ?? "");
		},
	},
	{
		name: "compose text with an IME",
		match: /^I compose (\S+) with an IME$/,
		run: async ({ world, match }) => {
			const text = match[1] ?? "";
			const cdp = await world.page.context().newCDPSession(world.page);
			try {
				await cdp.send("Input.imeSetComposition", {
					text,
					selectionStart: text.length,
					selectionEnd: text.length,
				});
				await cdp.send("Input.insertText", { text });
			} finally {
				await cdp.detach();
			}
		},
	},
	{
		name: "paste into the page",
		match: /^I paste (\S+) into the page$/,
		run: async ({ world, match }) => {
			await world.page
				.context()
				.grantPermissions(["clipboard-read", "clipboard-write"]);
			await world.page.evaluate(
				(text) => navigator.clipboard.writeText(text),
				match[1] ?? "",
			);
			await world.page.keyboard.press("ControlOrMeta+V");
		},
	},
	{
		name: "copy from the page",
		match: /^I copy from the page$/,
		run: async ({ world }) => {
			await world.page
				.context()
				.grantPermissions(["clipboard-read", "clipboard-write"]);
			await world.page.keyboard.press("ControlOrMeta+C");
		},
	},
	{
		name: "answer the copy on the stream",
		match: /^the tab's stream answers the copy with (\S+)$/,
		run: async ({ world, match }) => {
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, {
				_tag: "copied",
				text: match[1] ?? "",
			});
		},
	},
	{
		name: "assert the clipboard",
		match: /^the clipboard holds (\S+)$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() => world.page.evaluate(() => navigator.clipboard.readText()))
				.toBe(match[1]);
		},
	},
	{
		name: "assert the keys and text sent to the page",
		match: /^the page's fields have received (.+)$/,
		run: async ({ world, match }) => {
			// What reaches the page's fields: a composition's start and updates only preview it, a key's
			// release follows its press, and a modifier's own press differs by platform (Control or Meta)
			// while the keys it modifies carry it.
			const received = () =>
				sentInput(world.page).flatMap((message) => {
					switch (message._tag) {
						case "text":
						case "paste":
							return [`${message._tag} ${message.text}`];
						case "key":
							return message.kind === "down" &&
								!["Alt", "Control", "Meta", "Shift"].includes(message.key)
								? [`key ${message.modifiers.alt ? "Alt+" : ""}${message.key}`]
								: [];
						case "composition":
							return message.kind === "end"
								? [`composition ${message.text}`]
								: [];
						case "copy":
							return ["copy"];
						default:
							return [];
					}
				});
			await expect.poll(received).toEqual((match[1] ?? "").split(", "));
		},
	},
	{
		name: "assert nothing reached the page",
		match: /^the page has received no input$/,
		run: async ({ world }) => {
			// A socket frame the page already sent reaches the mock before the
			// answer to a later evaluate, so one round trip flushes any stray one.
			await world.page.evaluate(() => undefined);
			expect(sentInput(world.page)).toEqual([]);
		},
	},
	{
		name: "assert the keys stayed with the page",
		match: /^the Browser view still shows$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("browser-surface")).toBeVisible();
		},
	},
	{
		name: "assert the hint on the page",
		match: /^the page says (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("browser-hint")).toHaveText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "enter an address",
		match: /^I enter the address (\S+)$/,
		run: async ({ world, match }) => {
			await world.page.getByRole("button", { name: "Address" }).click();
			const field = world.page.getByRole("textbox", { name: "Address" });
			await field.fill(match[1] ?? "");
			await field.press("Enter");
		},
	},
	{
		name: "click a navigation button",
		match: /^I click (Back|Forward|Reload)$/,
		run: async ({ world, match }) => {
			await world.page
				.getByRole("button", { name: match[1] ?? "", exact: true })
				.click();
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "report the page's history on the stream",
		match: /^the tab's stream reports the page can go back and forward$/,
		run: async ({ world }) => {
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, {
				_tag: "navigation",
				url: "http://localhost:5173/checkout",
				title: "Checkout · harbor",
				loading: false,
				canGoBack: true,
				canGoForward: true,
			});
		},
	},
	{
		name: "assert the navigations sent",
		match: /^the view has sent the navigations (.+)$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					sent(world.page, "NavigateBrowserTab").map(({ navigation }) => {
						const target = navigation as { _tag: string; url?: string };
						return target.url ?? target._tag;
					}),
				)
				.toEqual((match[1] ?? "").split(", "));
		},
	},
	{
		name: "assert no navigation or Driver switch was sent",
		match: /^the view has sent no navigation and no Driver switch$/,
		run: async ({ world }) => {
			await world.page.evaluate(() => undefined);
			expect(sent(world.page, "NavigateBrowserTab")).toEqual([]);
			expect(sent(world.page, "SetBrowserDriver")).toEqual([]);
		},
	},
	{
		name: "serve the app's page through the Preview Gate",
		match: /^the (?:app|page) at (\S+) reads (.+)$/,
		run: async ({ world, match }) => {
			await world.page.route(match[1] ?? "", (route) =>
				route.fulfill({
					contentType: "text/html",
					body: `<body style="margin:0;padding:24px;font:600 20px system-ui;background:#fff;color:#111">${match[2]}</body>`,
				}),
			);
		},
	},
	{
		name: "seed a Browser Tab by who opened it and whether conduit may frame it",
		match:
			/^I (opened|took over) the (?:agent's )?Browser Tab at (\S+), which conduit (may|may not) frame$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const url = match[2] ?? "";
			const frameable = match[3] === "may";
			listTabs(page, [
				{
					projectSlug: "myapp",
					sessionId: currentSessionId(page),
					tabId: CHECKOUT,
					visitId: null,
					url,
					title: "Harbor",
					loading: false,
					crashed: false,
					appearance: "page",
					viewport: { _tag: "fill" },
					driver: "user",
					driverEpoch: 0,
					frameable,
					yours:
						match[1] === "opened"
							? { sentUrl: url, landed: { url, frameable } }
							: null,
				},
			]);
			const rpc = requireRpcControl(page);
			rpc.sendBrowserStream(CHECKOUT, FRAME);
			rpc.sendBrowserStream(CHECKOUT, {
				_tag: "navigation",
				url,
				title: "Harbor",
				loading: false,
				canGoBack: true,
				canGoForward: true,
			});
			// The phone has no rail; its views sheet shows Browser once the tab lands.
			if ((page.viewportSize()?.width ?? 0) > 768)
				await expect(page.getByTestId("views-rail-browser")).toBeVisible();
		},
	},
	{
		name: "open the Browser view to the page itself",
		match:
			/^I (open the Browser view|choose the Browser view card) to the page itself$/,
		run: async ({ world, match }) => {
			const page = world.page;
			if (match[1] === "open the Browser view")
				await page.keyboard.press("Alt+Digit6");
			else await page.getByTestId("overflow-view-browser").click();
			const device = page.getByTestId("browser-device");
			await expect(device).toBeVisible();
			if (match[1] === "choose the Browser view card")
				// The phone view grows in; shoot only once it has come to rest.
				await expect
					.poll(async () => (await device.boundingBox())?.width)
					.toBe(page.viewportSize()?.width);
			await page.mouse.move(8, 8);
		},
	},
	{
		name: "the agent uses the tab",
		match: /^the agent uses the tab$/,
		run: async ({ world }) => {
			listTabs(
				world.page,
				(listedTabs.get(world.page) ?? []).map((tab) => ({
					...tab,
					yours: null,
					driver: "agent",
					driverEpoch: 1,
				})),
			);
		},
	},
	{
		// Any other name for this machine will do: its localhost is then not the servers' own.
		name: "open conduit from another device",
		match: /^conduit is open on another device$/,
		run: async ({ world }) => {
			const daemon = requireDaemonControl(world.page);
			const connections = daemon.connections;
			const app = new URL(world.page.url());
			app.hostname = "devbox.localhost";
			await world.page.goto(app.toString());
			await expect.poll(() => daemon.connections).toBeGreaterThan(connections);
		},
	},
	{
		// A link in the stream moves the tab, not where you sent it.
		name: "the page moves on by its own link",
		match: /^the tab moves on to (\S+), which conduit may frame$/,
		run: async ({ world, match }) => {
			listTabs(
				world.page,
				(listedTabs.get(world.page) ?? []).map((tab) => ({
					...tab,
					url: match[1] ?? "",
					frameable: true,
				})),
			);
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, {
				_tag: "navigation",
				url: match[1] ?? "",
				title: "Harbor",
				loading: false,
				canGoBack: true,
				canGoForward: false,
			});
		},
	},
	{
		name: "the address you opened redirects",
		match: /^its page redirects to (\S+), which conduit may not frame$/,
		run: async ({ world, match }) => {
			const url = match[1] ?? "";
			listTabs(
				world.page,
				(listedTabs.get(world.page) ?? []).map(({ yours, ...tab }) => ({
					...tab,
					url,
					frameable: false,
					yours: yours && { ...yours, landed: { url, frameable: false } },
				})),
			);
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, {
				_tag: "navigation",
				url,
				title: "Harbor",
				loading: false,
				canGoBack: false,
				canGoForward: false,
			});
		},
	},
	{
		name: "assert the Open in browser link",
		match: /^Open in browser links to (\S+)$/,
		run: async ({ world, match }) => {
			await expect(openInBrowser(world.page)).toHaveAttribute(
				"href",
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert a page conduit may not frame",
		match: /^the Browser streams the page with no This device$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("browser-frame")).toBeVisible();
			await expect(world.page.getByTestId("browser-device")).toHaveCount(0);
			await expect(thisDevice(world.page)).toHaveCount(0);
		},
	},
	{
		name: "assert the stream offers This device",
		match: /^This device is offered while the Browser streams$/,
		run: async ({ world }) => {
			await expect(thisDevice(world.page)).toHaveAttribute(
				"aria-pressed",
				"false",
			);
			await expect(world.page.getByTestId("browser-frame")).toBeVisible();
			await expect(world.page.getByTestId("browser-device")).toHaveCount(0);
		},
	},
	{
		name: "assert This device is offered",
		match: /^This device is off, and Open in browser links to (\S+)$/,
		run: async ({ world, match }) => {
			await expect(thisDevice(world.page)).toHaveAttribute(
				"aria-pressed",
				"false",
			);
			await expect(openInBrowser(world.page)).toHaveAttribute(
				"href",
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert This device waits for Tailscale serve",
		match:
			/^This device is dimmed, reading (.+), with no Open in browser link$/,
		run: async ({ world, match }) => {
			await expect(thisDevice(world.page)).toHaveAttribute(
				"title",
				match[1] ?? "",
			);
			await expect(thisDevice(world.page)).toHaveCSS("opacity", "0.45");
			await expect(openInBrowser(world.page)).toHaveCount(0);
		},
	},
	{
		name: "assert neither This device nor Open in browser",
		match: /^the Browser offers neither This device nor Open in browser$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("browser-frame")).toBeVisible();
			await expect(thisDevice(world.page)).toHaveCount(0);
			await expect(openInBrowser(world.page)).toHaveCount(0);
		},
	},
	{
		name: "tap This device",
		match: /^I tap This device$/,
		run: async ({ world }) => {
			await thisDevice(world.page).click();
			// Park the pointer so the toggle's hover cannot leak into a shot.
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "assert the Browser shows the app itself",
		match: /^the Browser shows (\S+) itself, reading (.+)$/,
		run: async ({ world, match }) => {
			await expect(thisDevice(world.page)).toHaveAttribute(
				"aria-pressed",
				"true",
			);
			await expect(world.page.getByTestId("browser-device")).toHaveAttribute(
				"src",
				match[1] ?? "",
			);
			await expect(world.page.getByTestId("browser-frame")).toHaveCount(0);
			await expect(
				world.page
					.frameLocator('[data-testid="browser-device"]')
					.locator("body"),
			).toHaveText(match[2] ?? "");
		},
	},
	{
		name: "assert the Browser shows the tab's stream",
		match: /^the Browser (?:still )?shows the tab's stream(?: again)?$/,
		run: async ({ world }) => {
			await expect(thisDevice(world.page)).toHaveAttribute(
				"aria-pressed",
				"false",
			);
			await expect(world.page.getByTestId("browser-device")).toHaveCount(0);
			await expect(world.page.getByTestId("browser-frame")).toBeVisible();
		},
	},
];
