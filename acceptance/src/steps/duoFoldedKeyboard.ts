import { expect, type Page } from "@playwright/test";
import type { StepHandler } from "../runtime.js";
import { tapAt } from "./composer.js";
import {
	boxOf,
	INTERACTIVE,
	RAIL_LEFT,
	railControls,
	SLOT,
} from "./duoFoldedPortrait.js";

/** The full composer's one row of targets (mockup card 7). */
const ROW_TOP = 254;
const COMPOSER_CONTROLS = [
	"Expand",
	"Attach",
	"Model",
	"Effort",
	"Permissions",
	"Directory",
	"Stop",
	"Send",
];
/** "A, B and C" as [A, B, C]. */
const listed = (text = "") => text.split(/, | and /);

type Glide = {
	name: string;
	delay: number;
	duration: number;
	easing: string;
	keyframes: {
		offset: number;
		opacity: string | undefined;
		transform: string | undefined;
	}[];
};

/** The handoff's running animations, one per control, read off the page. */
function handoffGlides(page: Page): Promise<Glide[]> {
	return page.evaluate((controls) => {
		return (
			document
				.getAnimations()
				// The handoff is scripted; a button's own colour transition is not part of it.
				.filter((animation) => !(animation instanceof CSSTransition))
				.flatMap((animation) => {
					const effect = animation.effect;
					if (!(effect instanceof KeyframeEffect) || !effect.target) return [];
					const target = effect.target;
					const name = Object.entries(controls).find(([, selector]) =>
						target.matches(selector),
					)?.[0];
					if (!name) return [];
					const timing = effect.getTiming();
					return [
						{
							name,
							delay: Number(timing.delay),
							duration: Number(timing.duration),
							easing: String(timing.easing),
							keyframes: effect.getKeyframes().map((frame) => ({
								offset: Number(frame.computedOffset),
								opacity: frame["opacity"] as string | undefined,
								transform: frame["transform"] as string | undefined,
							})),
						},
					];
				})
				.sort((a, b) => a.delay - b.delay)
		);
	}, railControls);
}

/** Wait out every finite animation; spinners run forever and are left alone. */
function settle(page: Page): Promise<void> {
	return page.evaluate(async () => {
		await Promise.all(
			document
				.getAnimations()
				.filter(
					(animation) =>
						typeof animation.effect?.getComputedTiming().endTime === "number" &&
						Number.isFinite(animation.effect.getComputedTiming().endTime),
				)
				.map((animation) => animation.finished.catch(() => undefined)),
		);
	});
}

function translateOf(transform = ""): { x: number; y: number } {
	const [, x = "0", y = "0"] =
		/translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(transform) ?? [];
	return { x: Number(x), y: Number(y) };
}

function glideOf(glides: Glide[], name: string): Glide {
	const glide = glides.find((candidate) => candidate.name === name);
	if (!glide) throw new Error(`${name} does not glide`);
	return glide;
}

/** Where a control's glide starts: its resting corner plus its first offset. */
async function glideStart(
	page: Page,
	glide: Glide,
): Promise<{ x: number; y: number }> {
	const rest = await boxOf(page, railControls[glide.name] ?? "");
	const offset = translateOf(glide.keyframes[0]?.transform);
	return { x: rest.x + offset.x, y: rest.y + offset.y };
}

/**
 * Every interactive element a touch inside the area would land on, found by
 * hit-testing a 4px grid. Hit-testing, not boxes: transcript buttons scrolled
 * out of the message list keep boxes far down the page but take no touch.
 */
function tappablesIn(
	page: Page,
	area: { left: number; top: number; right: number; bottom: number },
): Promise<string[]> {
	return page.evaluate(
		({ area, selector }) => {
			const hits = new Map<Element, string>();
			const bottom = Math.min(area.bottom, innerHeight);
			const right = Math.min(area.right, innerWidth);
			for (let y = area.top + 1; y < bottom; y += 4)
				for (let x = area.left + 1; x < right; x += 4) {
					const hit = document.elementFromPoint(x, y)?.closest(selector);
					if (hit && !hits.has(hit))
						hits.set(hit, `${hit.outerHTML.slice(0, 80)} at x${x} y${y}`);
				}
			return [...hits.values()];
		},
		{ area, selector: INTERACTIVE },
	);
}

export const duoFoldedKeyboardHandlers: StepHandler[] = [
	{
		name: "focus the composer",
		match: /^I focus the composer$/,
		run: async ({ world }) => {
			await world.page.locator("#input-area textarea").focus();
		},
	},
	{
		// The form bar's tick blurs the field, which is what closes the keyboard.
		name: "close the keyboard",
		match: /^I close the keyboard$/,
		run: async ({ world }) => {
			await world.page.evaluate(() => {
				if (document.activeElement instanceof HTMLElement)
					document.activeElement.blur();
			});
		},
	},
	{
		name: "fold the open composer",
		match: /^I (press Escape|tap the transcript)$/,
		run: async ({ world, match }) => {
			if (match[1] === "press Escape")
				await world.page.keyboard.press("Escape");
			// iOS fires no click for a tap on plain content, so a phone's tap is a bare press.
			else {
				const transcript = world.page.locator("#messages");
				await transcript.dispatchEvent("pointerdown");
				await transcript.dispatchEvent("pointerup");
			}
		},
	},
	{
		name: "composer control focused",
		match: /^the composer's (\w+) control is focused$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.locator(`#input-area ${railControls[match[1] ?? ""]}`),
			).toBeFocused();
		},
	},
	{
		name: "open header rename",
		match: /^I start renaming the session from the header$/,
		run: async ({ world }) => {
			const page = world.page;
			await page.getByTestId("session-bar-island-overflow").click();
			await page.getByTestId("session-ctx-rename").click();
			await expect(
				page.getByRole("textbox", { name: "Session name" }),
			).toBeFocused();
		},
	},
	{
		// Return commits by unmounting the focused field, which fires no focusout.
		name: "commit header rename",
		match: /^I name the session (.+) and press Return$/,
		run: async ({ world, match }) => {
			const field = world.page.getByRole("textbox", { name: "Session name" });
			await field.fill(match[1] ?? "");
			await field.press("Enter");
			await expect(field).toHaveCount(0);
		},
	},
	{
		name: "keyboard state",
		match: /^the keyboard is (open|closed)$/,
		run: async ({ world, match }) => {
			const layout = world.page.locator("#layout");
			if (match[1] === "open")
				await expect(layout).toHaveAttribute("data-keyboard", "open");
			else await expect(layout).not.toHaveAttribute("data-keyboard");
		},
	},
	{
		name: "handoff settles",
		match: /^the handoff settles$/,
		run: async ({ world }) => {
			await settle(world.page);
		},
	},
	{
		name: "screen cannot shift sideways",
		match: /^nothing can scroll the screen sideways$/,
		run: async ({ world }) => {
			// A hit area past the edge overflows the page; a scrollable page then
			// shifts the whole app the moment anything scrolls a control into view.
			const shift = await world.page.evaluate(() => {
				for (const box of [document.documentElement, document.body])
					box.scrollLeft = 50;
				window.scrollTo(50, 0);
				return document.getElementById("layout")?.getBoundingClientRect().left;
			});
			expect(shift).toBe(0);
		},
	},
	{
		name: "full composer row slots",
		match: /^the composer row reads (.+)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await settle(page);
			for (const slot of (match[1] ?? "").split(", ")) {
				const [, name = "", left = "", right] =
					/^(\w+) at (\d+)(?: to (\d+))?$/.exec(slot) ?? [];
				const selector = railControls[name];
				if (!selector) throw new Error(`Unknown composer slot: ${slot}`);
				await expect(page.locator(selector)).toBeVisible();
				const box = await boxOf(page, selector);
				expect({ name, ...box }).toEqual({
					name,
					x: Number(left),
					y: ROW_TOP,
					width: right ? Number(right) - Number(left) : SLOT,
					height: SLOT,
				});
				const reachable = await page.evaluate(
					({ x, y, selector }) =>
						document.elementFromPoint(x, y)?.closest(selector) !== null,
					{ x: box.x + box.width / 2, y: box.y + SLOT / 2, selector },
				);
				expect(reachable, `${name} is covered`).toBe(true);
			}
		},
	},
	{
		name: "context hairline span",
		match: /^the context hairline spans y (\d+) to (\d+)$/,
		run: async ({ world, match }) => {
			const box = await boxOf(world.page, "[data-testid='context-hairline']");
			expect({ top: box.y, bottom: box.y + box.height }).toEqual({
				top: Number(match[1]),
				bottom: Number(match[2]),
			});
		},
	},
	{
		name: "nothing tappable below a line",
		match: /^nothing tappable sits below y (\d+)$/,
		run: async ({ world, match }) => {
			await settle(world.page);
			expect(
				await tappablesIn(world.page, {
					left: 0,
					top: Number(match[1]),
					right: Number.POSITIVE_INFINITY,
					bottom: Number.POSITIVE_INFINITY,
				}),
			).toEqual([]);
		},
	},
	{
		name: "nothing tappable in the rail",
		match: /^nothing tappable sits in the rail$/,
		run: async ({ world }) => {
			await settle(world.page);
			const railLeft = await world.page
				.locator("#duo-rail")
				.evaluate((rail) => rail.getBoundingClientRect().left);
			expect(railLeft).toBeLessThan(RAIL_LEFT);
			expect(
				await tappablesIn(world.page, {
					left: railLeft,
					top: 0,
					right: Number.POSITIVE_INFINITY,
					bottom: Number.POSITIVE_INFINITY,
				}),
			).toEqual([]);
		},
	},
	{
		// Every control glides for the same time, so the last to start, Send, ends the handoff.
		name: "glide order and clock",
		match:
			/^the controls glide in the order (.+), (\d+) ms apart, all done by (\d+) ms, eased (.+)$/,
		run: async ({ world, match }) => {
			const glides = await handoffGlides(world.page);
			const names = (match[1] ?? "").split(", ");
			const step = Number(match[2]);
			const duration = Number(match[3]) - (names.length - 1) * step;
			expect(
				glides.map(({ name, delay, duration, easing }) => ({
					name,
					delay,
					duration,
					easing,
				})),
			).toEqual(
				names.map((name, index) => ({
					name,
					delay: index * step,
					duration,
					easing: match[4],
				})),
			);
		},
	},
	{
		name: "controls bud from or fold into Model",
		match: /^(.+) (bud out of|fold back into) Model$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const glides = await handoffGlides(page);
			await settle(page);
			const opening = match[2] === "bud out of";
			const model = glideOf(glides, "Model");
			const modelPlace = opening
				? await glideStart(page, model)
				: await boxOf(page, railControls["Model"] ?? "");
			for (const name of listed(match[1])) {
				const glide = glideOf(glides, name);
				const small = opening ? glide.keyframes[0] : glide.keyframes.at(-1);
				expect({ name, ...small }).toMatchObject({
					name,
					opacity: "0",
					transform: expect.stringContaining("scale(0.6)"),
				});
				const place = opening
					? await glideStart(page, glide)
					: await boxOf(page, railControls[name] ?? "");
				// On a fractional x the box and the transform's offset part in the fourth decimal.
				expect({ name, x: place.x, y: place.y }).toEqual({
					name,
					x: expect.closeTo(modelPlace.x, 1),
					y: expect.closeTo(modelPlace.y, 1),
				});
			}
		},
	},
	{
		name: "reduced-motion crossfade",
		match: /^the controls crossfade over (\d+) ms without moving$/,
		run: async ({ world, match }) => {
			const glides = await handoffGlides(world.page);
			expect(glides.map(({ name }) => name).sort()).toEqual(
				[
					"Attach",
					"Directory",
					"Effort",
					"Model",
					"Permissions",
					"Send",
				].sort(),
			);
			for (const glide of glides) {
				expect({ name: glide.name, delay: glide.delay }).toEqual({
					name: glide.name,
					delay: 0,
				});
				expect(glide.duration).toBe(Number(match[1]));
				expect(glide.keyframes.some((frame) => frame.opacity === "0")).toBe(
					true,
				);
				// A control may change place only in an instant, while it is invisible.
				const glidesWhileVisible = glide.keyframes
					.slice(1)
					.filter((frame, index) => {
						const previous = glide.keyframes[index];
						return (
							(frame.transform ?? "none") !== (previous?.transform ?? "none") &&
							(frame.offset !== previous?.offset || frame.opacity !== "0")
						);
					});
				expect({ name: glide.name, glidesWhileVisible }).toEqual({
					name: glide.name,
					glidesWhileVisible: [],
				});
			}
		},
	},
	{
		name: "touch a full composer control",
		match: /^I tap the composer's (\w+) control$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const box = await boxOf(page, railControls[match[1] ?? ""] ?? "");
			const cdp = await page.context().newCDPSession(page);
			await cdp.send("Emulation.setTouchEmulationEnabled", {
				enabled: true,
				maxTouchPoints: 1,
			});
			await tapAt(cdp, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
			await cdp.detach();
		},
	},
	{
		name: "no effort or directory in the closed composer",
		match: /^the composer shows no Effort or Directory control$/,
		run: async ({ world }) => {
			for (const name of ["Effort", "Directory"])
				await expect(
					world.page.locator(`#input-area ${railControls[name]}`),
				).toBeHidden();
		},
	},
	{
		name: "model sheet holds rows",
		match: /^the Model sheet holds the (.+) rows$/,
		run: async ({ world, match }) => {
			const sheet = world.page.getByTestId("model-picker");
			for (const name of listed(match[1]))
				await expect(
					sheet.getByTestId(`picker-row-${name.toLowerCase()}`),
				).toBeVisible();
		},
	},
	{
		// Growing sets the sheet's transform origin on its opener; a slide never does.
		name: "model sheet grows out of Model",
		match: /^the Model sheet grows out of Model$/,
		run: async ({ world }) => {
			const page = world.page;
			const model = await boxOf(page, `#input-area ${railControls["Model"]}`);
			const sheet = page.locator("dialog[open] > div:has(#model-picker)");
			// The glide starts a frame after opening: wait for the sheet to rest.
			await expect
				.poll(() =>
					sheet.evaluate(
						(node: HTMLElement) =>
							node.style.transform === "" && node.getAnimations().length === 0,
					),
				)
				.toBe(true);
			// The origin is fixed as it opens, and its rows can still grow it a
			// little after, so it lands somewhere inside Model rather than dead centre.
			const origin = await sheet.evaluate((node: HTMLElement) => {
				const [x = "", y = ""] = node.style.transformOrigin.split(" ");
				const box = node.getBoundingClientRect();
				return {
					x: box.left + Number.parseFloat(x),
					y: box.top + Number.parseFloat(y),
				};
			});
			expect(origin.x).toBeGreaterThanOrEqual(model.x);
			expect(origin.x).toBeLessThanOrEqual(model.x + model.width);
			expect(origin.y).toBeGreaterThanOrEqual(model.y);
			expect(origin.y).toBeLessThanOrEqual(model.y + model.height);
			// The tap that opened it leaves the pointer over a sheet row, hovering it.
			await page.mouse.move(0, 0);
		},
	},
	{
		// Listed left to right; every composer control not listed is hidden. The
		// field is its slot: a long draft's textarea runs on past it, scrolled.
		// A gap limit packs the row: nothing floats with empty space beside it.
		name: "composer row",
		match:
			/^the composer shows (the field above )?(.+) on one row(?:, none more than (\d+) pixels apart)?$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await settle(page);
			const names = listed(match[2]);
			const boxes: Array<{ name: string } & Awaited<ReturnType<typeof boxOf>>> =
				[];
			for (const name of names) {
				const selector = `#input-area ${name === "field" ? "[data-slot='field']" : railControls[name]}`;
				await expect(page.locator(selector)).toBeVisible();
				boxes.push({ name, ...(await boxOf(page, selector)) });
			}
			const middle = ({ y, height }: { y: number; height: number }) =>
				Math.round(y + height / 2);
			const row = middle(boxes[0] ?? { y: 0, height: 0 });
			expect(boxes.map((box) => [box.name, middle(box)])).toEqual(
				names.map((name) => [name, row]),
			);
			const overlaps = boxes.filter(
				(box, index) =>
					index > 0 &&
					box.x < (boxes[index - 1]?.x ?? 0) + (boxes[index - 1]?.width ?? 0),
			);
			expect(
				overlaps.map(({ name }) => name),
				"out of order or overlapping",
			).toEqual([]);
			if (match[3]) {
				const limit = Number(match[3]);
				const gaps = boxes.slice(1).map((box, index) => {
					const before = boxes[index] ?? box;
					const gap = Math.round(box.x - before.x - before.width);
					return { between: `${before.name}, ${box.name}`, gap };
				});
				expect(
					gaps.filter(({ gap }) => gap > limit),
					`gaps wider than ${limit}px`,
				).toEqual([]);
			}
			if (match[1]) {
				const field = await boxOf(page, "#input-area textarea");
				expect(field.y + field.height).toBeLessThanOrEqual(boxes[0]?.y ?? 0);
			}
			for (const name of COMPOSER_CONTROLS.filter(
				(name) => !names.includes(name),
			))
				await expect(
					page.locator(`#input-area ${railControls[name]}`),
				).toBeHidden();
		},
	},
	{
		// No dead space on either side of the field: it takes whatever the
		// controls leave, up to the column gap.
		name: "field fills the row",
		match: /^the field fills the row from (\w+) to (\w+)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await settle(page);
			const before = await boxOf(
				page,
				`#input-area ${railControls[match[1] ?? ""]}`,
			);
			const field = await boxOf(page, "#input-area [data-slot='field']");
			const after = await boxOf(
				page,
				`#input-area ${railControls[match[2] ?? ""]}`,
			);
			expect(field.x - (before.x + before.width)).toBeLessThanOrEqual(8);
			expect(after.x - (field.x + field.width)).toBeLessThanOrEqual(8);
		},
	},
	{
		name: "context hairline under the composer",
		match: /^the context hairline sits under the composer$/,
		run: async ({ world }) => {
			const page = world.page;
			const composer = await boxOf(page, "#input-row");
			const hairline = await boxOf(page, "[data-testid='context-hairline']");
			expect(hairline.y).toBeGreaterThanOrEqual(composer.y + composer.height);
			expect(hairline.y + hairline.height).toBeLessThanOrEqual(
				page.viewportSize()?.height ?? 0,
			);
		},
	},
];
