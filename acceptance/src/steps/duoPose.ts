import { expect, type Page } from "@playwright/test";
import type { Viewport } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";

/** Measured on the device (Duo Probe, iOS 27, standalone, dpr 3). */
const DUO_POSES = {
	"folded portrait": { width: 466, height: 657, top: 0, right: 84 },
	"folded landscape": { width: 678, height: 445, top: 0, right: 84 },
	"unfolded landscape": { width: 951, height: 648, top: 0, right: 84 },
	"unfolded portrait": { width: 669, height: 930, top: 61, right: 0 },
};

/** Measured on iOS 27.2 (standalone, dpr 3): no strip, side insets 0, bottom 34. */
const DUO27_POSES = {
	"folded portrait": { width: 382, height: 678 },
	"folded landscape": { width: 594, height: 466 },
	"unfolded landscape": { width: 867, height: 669 },
	"unfolded portrait": { width: 669, height: 869 },
};

/**
 * The only stub in the pose path: Chromium cannot emulate (display-mode:
 * standalone), so the page gets iOS's navigator.standalone instead. The init
 * script covers later navigations, the evaluate the page already loaded. A
 * string, because tsx names functions with a helper the page does not have.
 */
export async function installAsPwa(page: Page): Promise<void> {
	const stub =
		'Object.defineProperty(Navigator.prototype, "standalone", { get: () => true, configurable: true })';
	await page.addInitScript(stub);
	await page.evaluate(stub);
}

export const duoPoseHandlers: StepHandler[] = [
	{
		name: "set a measured Duo pose",
		match:
			/^the viewport is a duo (folded portrait|folded landscape|unfolded landscape|unfolded portrait)( in a Safari tab)?$/,
		run: async ({ world, match }) => {
			const pose = match[1] as keyof typeof DUO_POSES;
			const { width, height, top, right } = DUO_POSES[pose];
			if (!match[2]) await installAsPwa(world.page);
			await world.driver.setViewport(world.page, {
				name: `duo-${pose.replace(" ", "-")}`,
				width,
				height,
				insets: { top, right, bottom: 34, left: 0 },
			} satisfies Viewport);
		},
	},
	{
		name: "set a measured iOS 27.2 Duo pose",
		match:
			/^the viewport is a duo (folded portrait|folded landscape|unfolded landscape|unfolded portrait) on iOS 27\.2( in a Safari tab| with a (\d+)x(\d+) screen)?$/,
		run: async ({ world, match }) => {
			const pose = match[1] as keyof typeof DUO27_POSES;
			const { width, height } = DUO27_POSES[pose];
			if (match[2] !== " in a Safari tab") await installAsPwa(world.page);
			// The device reports its screen as either order; the poses cover both.
			const screen = match[3]
				? { width: Number(match[3]), height: Number(match[4]) }
				: width > height
					? { width: 678, height: 466 }
					: { width: 466, height: 678 };
			await world.driver.setViewport(world.page, {
				name: `duo27-${pose.replace(" ", "-")}`,
				width,
				height,
				insets: { top: 0, right: 0, bottom: 34, left: 0 },
				screen,
			} satisfies Viewport);
		},
	},
	{
		name: "set an installed landscape iPhone",
		match:
			/^the viewport is an installed landscape iPhone with (\d+)pt side insets$/,
		run: async ({ world, match }) => {
			const side = Number(match[1]);
			await installAsPwa(world.page);
			await world.driver.setViewport(world.page, {
				name: "iphone-landscape",
				width: 852,
				height: 393,
				insets: { top: 0, right: side, bottom: 21, left: side },
			});
		},
	},
	{
		name: "open the keyboard",
		match: /^the keyboard opens, taking (\d+) pixels of the visual viewport$/,
		run: async ({ world, match }) => {
			// iOS shrinks only the visual viewport for the keyboard. Chromium cannot
			// shorten it alone, so zoom in until it is that much shorter: the layout
			// viewport stays put and visualViewport fires resize, as on the device.
			const page = world.page;
			const height = await page.evaluate(() => innerHeight);
			const cdp = await page.context().newCDPSession(page);
			await cdp.send("Emulation.setPageScaleFactor", {
				pageScaleFactor: height / (height - Number(match[1])),
			});
			await expect
				.poll(() =>
					page.evaluate(() => Math.round(visualViewport?.height ?? 0)),
				)
				.toBe(height - Number(match[1]));
		},
	},
	{
		// Chromium stands in for WebKit: Floating UI detects WebKit by
		// `-webkit-backdrop-filter` support and only then reads the visual
		// viewport's offsets into its positions.
		name: "report a stale WebKit visual viewport offset",
		match: /^WebKit reports the visual viewport (\d+)px above the page$/,
		run: async ({ world, match }) => {
			// A string, because tsx wraps the stub functions in a __name helper
			// the page lacks.
			await world.page.evaluate(`{
				const supports = CSS.supports.bind(CSS);
				CSS.supports = (property, value) =>
					property === "-webkit-backdrop-filter" ||
					(value === undefined ? supports(property) : supports(property, value));
				Object.defineProperty(window.visualViewport, "offsetTop", { value: -${Number(match[1])} });
			}`);
		},
	},
	{
		name: "assert the layout pose",
		match: /^the layout pose is ([a-z0-9-]+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.locator("#layout")).toHaveAttribute(
				"data-pose",
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert no strip rail",
		match: /^the strip rail is absent and Send or Stop sits in the composer$/,
		run: async ({ world }) => {
			const page = world.page;
			await expect(page.locator("#duo-rail")).toBeHidden();
			const [send, composer] = await Promise.all([
				page.locator(":is(#send, #stop)").first().boundingBox(),
				page.locator("#input-area").boundingBox(),
			]);
			if (!send || !composer)
				throw new Error("Send, Stop or the composer is not shown");
			expect(send.x + send.width).toBeLessThanOrEqual(
				composer.x + composer.width,
			);
			expect(send.y + send.height).toBeLessThanOrEqual(
				composer.y + composer.height,
			);
		},
	},
	{
		name: "assert compact layout",
		match: /^the layout is (compact|wide)$/,
		run: async ({ world, match }) => {
			const layout = world.page.locator("#layout");
			if (match[1] === "compact")
				await expect(layout).toHaveClass(/\blayout-compact\b/);
			else await expect(layout).not.toHaveClass(/\blayout-compact\b/);
		},
	},
	{
		name: "assert the composer's gap above the bottom edge",
		match: /^the composer ends (\d+) pixels above the bottom of the screen$/,
		run: async ({ world, match }) => {
			// The bottom padding changes 250ms after a blur, so a first reading can
			// predate it: measure once the composer's transitions have finished.
			const gap = await world.page.evaluate(async () => {
				const area = document.getElementById("input-area");
				const wrapper = document.getElementById("input-wrapper");
				if (!area || !wrapper) return null;
				await Promise.all(area.getAnimations().map((a) => a.finished));
				return Math.round(innerHeight - wrapper.getBoundingClientRect().bottom);
			});
			expect(gap).toBe(Number(match[1]));
		},
	},
];
