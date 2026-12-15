import { expect, type Page } from "@playwright/test";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import {
	CHECKOUT,
	currentSessionId,
	FRAME,
	LANDSCAPE_FRAME,
	listTabBeside,
	sentInput,
	touch,
} from "./browserView.js";
import { requireRpcControl } from "./shared.js";

const player = (page: Page) => page.getByTestId("browser-player");
const dock = (page: Page) => page.getByTestId("browser-dock");

/** Where a page point shows in the dock, which fits the frame's width to its page area from the top. */
async function onDock(page: Page, x: number, y: number) {
	const area = await dock(page).getByTestId("browser-dock-page").boundingBox();
	const naturalWidth = await dock(page)
		.getByTestId("browser-player-frame")
		.evaluate((img: HTMLImageElement) => img.naturalWidth);
	if (!area) throw new Error("The dock's page is not showing");
	const scale = area.width / naturalWidth;
	return { x: area.x + x * scale, y: area.y + y * scale, scale };
}

/** Waits for the player's frame to decode, so a shot never catches an empty viewport. */
async function playerShows(page: Page, title: string) {
	await expect(player(page)).toBeVisible();
	await expect(
		player(page).getByTestId("browser-player-frame"),
	).toHaveJSProperty("complete", true);
	await expect(
		player(page).getByTestId("browser-player-frame"),
	).toHaveAttribute("alt", title);
}

export const browserPlayerHandlers: StepHandler[] = [
	{
		name: "choose a view from the desktop rail",
		match: /^I choose (Terminal|Files) from the views rail$/,
		run: async ({ world, match }) => {
			await world.page
				.getByTestId(`views-rail-${(match[1] ?? "").toLowerCase()}`)
				.click();
		},
	},
	{
		name: "assert the Terminal and the mini-player",
		match:
			/^the Terminal shows and the mini-player floats the checkout over chat$/,
		run: async ({ world }) => {
			await expect(world.page.locator("#terminal-panel")).toBeVisible();
			await expect(world.page.getByTestId("side-pane-files")).toHaveCount(0);
			await playerShows(world.page, "Checkout · harbor");
			await expect(player(world.page)).toContainText("Checkout · harbor");
			await expect(
				player(world.page).getByTestId("browser-driver-toggle"),
			).toHaveText(/Claude is driving\s*·\s*Take control/);
			// Park the pointer off the player, so the shot shows no hover.
			await world.page.mouse.move(8, 8);
		},
	},
	{
		name: "choose the player's panel button",
		match: /^I choose the player's panel button$/,
		run: async ({ world }) => {
			await player(world.page).getByTestId("browser-player-open").click();
		},
	},
	{
		name: "assert the Browser is back in the pane",
		match: /^the Browser shows in the pane and no player floats$/,
		run: async ({ world }) => {
			await expect(
				world.page.getByTestId("views-rail-browser"),
			).toHaveAttribute("data-state", "on");
			await expect(world.page.getByTestId("browser-frame")).toHaveJSProperty(
				"complete",
				true,
			);
			await expect(player(world.page)).toHaveCount(0);
		},
	},
	{
		name: "assert the player's viewer kind",
		match:
			/^the player attached to the checkout as a mini viewer and never reported a size$/,
		run: async ({ world }) => {
			const rpc = requireRpcControl(world.page);
			await expect
				.poll(
					() =>
						rpc.browserAttaches.filter(
							({ tabId, viewer }) => tabId === CHECKOUT && viewer === "mini",
						).length,
				)
				.toBe(1);
			expect(
				rpc.browserAttaches.filter(({ viewer }) => viewer === "full"),
			).toEqual([]);
			const sizes = rpc.browserUp.filter(
				({ message }) =>
					typeof message === "object" &&
					message !== null &&
					"_tag" in message &&
					message._tag === "viewerSize",
			);
			expect(sizes).toEqual([]);
		},
	},
	{
		name: "the agent opens another tab",
		match: /^the session's agent opens a search results tab$/,
		run: async ({ world }) => {
			listTabBeside(world.page, {
				tabId: "tab-search",
				projectSlug: "myapp",
				sessionId: currentSessionId(world.page),
				visitId: "visit-search",
				url: "http://localhost:5173/search?q=mug",
				title: "Search · harbor",
				loading: false,
				crashed: false,
				appearance: "page",
				viewport: { _tag: "fill" },
				driver: "agent",
				driverEpoch: 0,
			});
			requireRpcControl(world.page).sendBrowserStream("tab-search", FRAME);
		},
	},
	{
		name: "assert the player shows a tab",
		match: /^the player shows (.+)$/,
		run: async ({ world, match }) => {
			await expect(
				player(world.page).getByTestId("browser-player-frame"),
			).toHaveAttribute("alt", match[1] ?? "");
		},
	},
	{
		name: "assert the pane kept its view",
		match: /^the pane still shows Files$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("views-rail-files")).toHaveAttribute(
				"data-state",
				"on",
			);
			await expect(
				world.page.getByTestId("views-rail-browser"),
			).not.toHaveAttribute("data-state", "on");
		},
	},
	{
		name: "drag the player to a corner",
		match: /^I drag the player toward the (top|bottom) (left|right)$/,
		run: async ({ world, match }) => {
			const { page } = world;
			const box = await player(page).boundingBox();
			const area = await page.locator("#messages").boundingBox();
			expect(
				box && area,
				"The player and the transcript are on screen",
			).toBeTruthy();
			if (!box || !area) return;
			// The desktop player drags by its header; the phone's by any part of it.
			const from = { x: box.x + box.width / 2, y: box.y + 10 };
			const to = {
				x: match[2] === "left" ? area.x + 40 : area.x + area.width - 40,
				y: match[1] === "top" ? area.y + 40 : area.y + area.height - 40,
			};
			await page.mouse.move(from.x, from.y);
			await page.mouse.down();
			await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, {
				steps: 4,
			});
			await page.mouse.move(to.x, to.y, { steps: 4 });
			await page.mouse.up();
		},
	},
	{
		name: "assert the player's corner",
		match: /^the player sits in the (top|bottom) (left|right) corner$/,
		run: async ({ world, match }) => {
			await expect(player(world.page)).toHaveAttribute(
				"data-corner",
				`${match[1]}-${match[2]}`,
			);
		},
	},
	{
		name: "assert the phone's floating player",
		match: /^the floating player shows the checkout over chat$/,
		run: async ({ world }) => {
			await playerShows(world.page, "Checkout · harbor");
			await expect(
				player(world.page).getByTestId("browser-player-driver"),
			).toHaveText("Claude");
			await expect(world.page.locator("#input")).toBeVisible();
		},
	},
	{
		name: "minimise the player",
		match: /^I minimise the player$/,
		run: async ({ world }) => {
			await player(world.page).getByTestId("browser-player-minimise").click();
		},
	},
	{
		name: "assert no player floats",
		match: /^no player floats$/,
		run: async ({ world }) => {
			await expect(player(world.page)).toHaveCount(0);
		},
	},
	{
		name: "tap the phone player",
		match: /^I tap the player$/,
		run: async ({ world }) => {
			await player(world.page).getByTestId("browser-player-open").click();
			// Left on the dock, the pointer's hover goes with the next touch and moves the dock mid-tap.
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "stream a landscape frame",
		match: /^the checkout streams a landscape frame$/,
		run: async ({ world }) => {
			requireRpcControl(world.page).sendBrowserStream(
				CHECKOUT,
				LANDSCAPE_FRAME,
			);
		},
	},
	{
		name: "assert the dock shows the page's full width",
		match: /^the dock shows the page's full width, from its top$/,
		run: async ({ world }) => {
			const frame = dock(world.page).getByTestId("browser-player-frame");
			await expect(frame).toHaveJSProperty(
				"naturalWidth",
				LANDSCAPE_FRAME.width,
			);
			const [area, shown] = await Promise.all([
				dock(world.page).getByTestId("browser-dock-page").boundingBox(),
				frame.boundingBox(),
			]);
			if (!area || !shown) throw new Error("The dock's page is not showing");
			const height =
				(area.width * LANDSCAPE_FRAME.height) / LANDSCAPE_FRAME.width;
			expect(shown.x).toBeCloseTo(area.x, 0);
			expect(shown.y).toBeCloseTo(area.y, 0);
			expect(shown.width).toBeCloseTo(area.width, 0);
			expect(shown.height).toBeCloseTo(height, 0);
		},
	},
	{
		name: "assert the dock",
		match: /^the dock shows the checkout above the composer$/,
		run: async ({ world }) => {
			const { page } = world;
			await expect(dock(page)).toBeVisible();
			await expect(
				dock(page).getByTestId("browser-player-frame"),
			).toHaveJSProperty("complete", true);
			await expect(player(page)).toHaveCount(0);
			const [dockBox, composer] = await Promise.all([
				dock(page).boundingBox(),
				page.locator("#input-area").boundingBox(),
			]);
			expect(
				dockBox && composer,
				"The dock and the composer show",
			).toBeTruthy();
			if (!dockBox || !composer) return;
			expect(dockBox.y + dockBox.height).toBeLessThanOrEqual(composer.y);
			expect(composer.y - (dockBox.y + dockBox.height)).toBeLessThan(16);
		},
	},
	{
		name: "tap the docked page",
		match: /^I tap the docked page at (\d+), (\d+)$/,
		run: async ({ world, match }) => {
			await touch(
				world.page,
				await onDock(world.page, Number(match[1]), Number(match[2])),
			);
		},
	},
	{
		name: "pan the docked page",
		match:
			/^I pan the docked page (?:(up|down) by (\d+) pixels|up to the bottom of the tab's screen)$/,
		run: async ({ world, match }) => {
			const [area, frame] = await Promise.all([
				dock(world.page).getByTestId("browser-dock-page").boundingBox(),
				dock(world.page).getByTestId("browser-player-frame").boundingBox(),
			]);
			if (!area || !frame) throw new Error("The dock's page is not showing");
			// Up to the bottom pans exactly as far as the tab's screen reaches below the dock.
			const rise = match[2]
				? Number(match[2]) * (match[1] === "up" ? -1 : 1)
				: area.y + area.height - (frame.y + frame.height);
			// From the middle of the page area, so a pan either way stays on it.
			await touch(
				world.page,
				{ x: area.x + area.width / 2, y: area.y + area.height / 2 },
				rise,
			);
		},
	},
	{
		name: "assert where the dock's slice of the tab starts",
		match: /^the dock shows the tab's screen from (\d+) pixels down$/,
		run: async ({ world, match }) => {
			const top = async () => {
				const [area, frame] = await Promise.all([
					dock(world.page).getByTestId("browser-dock-page").boundingBox(),
					dock(world.page).getByTestId("browser-player-frame").boundingBox(),
				]);
				return area && frame ? Math.round(area.y - frame.y) : undefined;
			};
			await expect.poll(top).toBe(Number(match[1]));
		},
	},
	{
		name: "assert the dock's pans scrolled the page",
		match:
			/^the page has received wheel scrolling down by (\d+) screen pixels$/,
		run: async ({ world, match }) => {
			const { scale } = await onDock(world.page, 0, 0);
			// Consecutive wheel messages one way add up to one scroll, in screen pixels.
			const scrolls = () => {
				const totals: number[] = [];
				for (const message of sentInput(world.page)) {
					if (message._tag !== "wheel") return [message._tag];
					const last = totals.at(-1);
					if (
						last !== undefined &&
						Math.sign(last) === Math.sign(message.deltaY)
					)
						totals[totals.length - 1] = last + message.deltaY;
					else totals.push(message.deltaY);
				}
				return totals.map((total) => Math.round(total * scale));
			};
			await expect.poll(scrolls).toEqual([Number(match[1])]);
		},
	},
	{
		name: "assert the dock's hint",
		match: /^the dock says (.+)$/,
		run: async ({ world, match }) => {
			await expect(
				dock(world.page).getByTestId("browser-dock-hint"),
			).toHaveText(match[1] ?? "");
		},
	},
	{
		name: "assert the dock's tap reached the page",
		match:
			/^the page has received one tap within a screen pixel of (\d+), (\d+)$/,
		run: async ({ world, match }) => {
			const [x, y] = [Number(match[1]), Number(match[2])];
			const { scale } = await onDock(world.page, 0, 0);
			const near = (value: number, target: number) =>
				Math.abs(value - target) <= 1 / scale ? target : value;
			await expect
				.poll(() =>
					sentInput(world.page).map((message) =>
						message._tag === "pointer"
							? `${message.kind} ${message.button} ${near(message.x, x)}, ${near(message.y, y)}`
							: message._tag,
					),
				)
				.toEqual([
					`move none ${x}, ${y}`,
					`down left ${x}, ${y}`,
					`up left ${x}, ${y}`,
				]);
		},
	},
	{
		name: "expand the dock",
		match: /^I expand the dock$/,
		run: async ({ world }) => {
			await dock(world.page).getByTestId("browser-dock-expand").click();
		},
	},
	{
		name: "swipe the dock down",
		match: /^I swipe the dock down$/,
		run: async ({ world }) => {
			const box = await dock(world.page).boundingBox();
			if (!box) throw new Error("The dock is not showing");
			// From the title, clear of the header's buttons and above the page.
			await touch(world.page, { x: box.x + 40, y: box.y + 34 }, 120);
		},
	},
	{
		name: "assert the phone full view",
		match: /^the phone Browser shows the checkout full screen$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("browser-close")).toBeVisible();
			await expect(world.page.getByTestId("browser-frame")).toHaveJSProperty(
				"complete",
				true,
			);
			await expect(player(world.page)).toHaveCount(0);
		},
	},
	{
		name: "list another session in the sidebar",
		match: /^another session "([^"]+)" is listed in the sidebar$/,
		run: async ({ world, match }) => {
			requireRpcControl(world.page).upsertShellRow({
				id: "sess-other",
				title: match[1] ?? "",
				accountId: "claude",
				status: "idle",
				updatedAt: PINNED_CLOCK_MS,
			});
			await expect(
				world.page.locator("#session-list .session-item-title", {
					hasText: match[1] ?? "",
				}),
			).toBeVisible();
		},
	},
];
