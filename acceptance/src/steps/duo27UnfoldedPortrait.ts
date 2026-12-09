import { expect } from "@playwright/test";
import type { StepHandler } from "../runtime.js";
import { settleTransitions } from "./shared.js";

type Box = { text: string; left: number; right: number; middle: number };

/** No truncating box inside the target cuts its text, and the label sits
 *  inside its button. A string so the page can define it: tsx would name the
 *  function with a helper the page does not have. */
const IS_WHOLE = `window.isWhole = (target) => {
	const button = target.closest("button");
	if (button && button !== target) {
		const inner = target.getBoundingClientRect();
		const outer = button.getBoundingClientRect();
		if (inner.left < outer.left - 1 || inner.right > outer.right + 1) return false;
	}
	return [target, ...target.querySelectorAll(".truncate")].every(
		(box) => box.scrollWidth <= box.clientWidth + 1,
	);
}`;
declare function isWhole(target: Element): boolean;

export const duo27UnfoldedPortraitHandlers: StepHandler[] = [
	{
		// What a sighted user reads along the header row, left to right: each
		// target whole, on More's line, and clear of the next one.
		name: "header row reads",
		match: /^the header row ends with (.+), side by side$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await settleTransitions(page);
			await page.evaluate(IS_WHOLE);
			const boxes = await page
				.locator(
					"#duo-chips button, #session-bar-settle-label, #session-bar-more",
				)
				.evaluateAll((targets) =>
					targets
						.filter((target) => target.getClientRects().length > 0)
						.map((target): Box => {
							const { left, right, top, bottom } =
								target.getBoundingClientRect();
							// More is an icon, so it has no text to cut.
							const text =
								target.id === "session-bar-more"
									? "More"
									: (target as HTMLElement).innerText
											.replace(/\s+/g, " ")
											.trim();
							return {
								text:
									text === "More" || isWhole(target)
										? text
										: `${text} (clipped)`,
								left: Math.round(left),
								right: Math.round(right),
								middle: Math.round((top + bottom) / 2),
							};
						})
						.sort((a, b) => a.left - b.left),
				);
			expect(boxes.map((box) => box.text)).toEqual(
				(match[1] ?? "").split(", "),
			);
			const line = boxes.at(-1)?.middle;
			const width = page.viewportSize()?.width ?? 0;
			expect(
				boxes.map(({ text, middle }, index) => ({
					text,
					middle,
					clear: boxes[index + 1]?.left ?? width,
				})),
			).toEqual(
				boxes.map(({ text, right }, index) => ({
					text,
					middle: line,
					clear: Math.max(right, boxes[index + 1]?.left ?? width),
				})),
			);
		},
	},
	{
		// The desktop composer: the field on top, a row of whole controls under it.
		name: "desktop composer rows",
		match: /^the composer's second row reads (.+) and (.+) in full$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await settleTransitions(page);
			await page.evaluate(IS_WHOLE);
			const read = (selector: string) =>
				page.locator(selector).evaluate((element) => {
					const { top, bottom } = element.getBoundingClientRect();
					return {
						text: (element as HTMLElement).innerText
							.replace(/\s+/g, " ")
							.trim(),
						whole: isWhole(element),
						top: Math.round(top),
						bottom: Math.round(bottom),
					};
				});
			const [field, model, checkout] = await Promise.all([
				read("#input-area textarea"),
				read("[data-testid='model-picker-trigger'] .model-label"),
				read("[data-testid='composer-checkout']"),
			]);
			expect({ model: model.text, checkout: checkout.text }).toEqual({
				model: match[1],
				checkout: match[2],
			});
			expect({ model: model.whole, checkout: checkout.whole }).toEqual({
				model: true,
				checkout: true,
			});
			expect(model.top).toBeGreaterThanOrEqual(field.bottom);
			expect(checkout.top).toBeGreaterThanOrEqual(field.bottom);
		},
	},
];
