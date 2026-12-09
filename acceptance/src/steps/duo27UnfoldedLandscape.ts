import { expect, type Page } from "@playwright/test";
import type { StepHandler } from "../runtime.js";
import { boxOf } from "./duoFoldedPortrait.js";

const MODEL = "[data-testid='model-picker-trigger']";
const MODEL_LABEL = `${MODEL} .model-label`;
const SETTINGS_ICON = `${MODEL} .model-settings-icon`;
const FIELD = "#input-bottom [data-slot='field']";
const ATTACH = "#attach-btn";
/** What the one-row composer folds into its settings button. */
const FOLDED = [
	ATTACH,
	MODEL_LABEL,
	"[data-testid='permission-mode-badge']",
	"[data-testid='composer-checkout']",
	"[data-testid='variant-badge']",
	"[data-testid='composer-words-row']",
];

const middle = (box: { y: number; height: number }) =>
	Math.round(box.y + box.height / 2);

const boxesOf = (page: Page, selectors: string[]) =>
	Promise.all(selectors.map((selector) => boxOf(page, selector)));

export const duo27UnfoldedLandscapeHandlers: StepHandler[] = [
	{
		name: "composer is one row of settings, field and send",
		match:
			/^the composer is one row of the settings button, the field and Send$/,
		run: async ({ world }) => {
			const page = world.page;
			const [settings, field, action] = await boxesOf(page, [
				MODEL,
				FIELD,
				"#send",
			]);
			if (!settings || !field || !action)
				throw new Error("Row is not laid out");
			expect([middle(settings), middle(action)]).toEqual([
				middle(field),
				middle(field),
			]);
			expect(settings.x + settings.width).toBeLessThanOrEqual(field.x);
			expect(field.x + field.width).toBeLessThanOrEqual(action.x);
			await expect(page.locator(SETTINGS_ICON)).toBeVisible();
			for (const hidden of FOLDED)
				await expect(page.locator(hidden)).toBeHidden();
		},
	},
	{
		name: "composer is the stock two-row composer",
		match: /^the composer is the stock two-row composer$/,
		run: async ({ world }) => {
			const page = world.page;
			const [field, model, attach] = await boxesOf(page, [
				FIELD,
				MODEL,
				ATTACH,
			]);
			if (!field || !model || !attach) throw new Error("Rows are not laid out");
			expect(field.y + field.height).toBeLessThanOrEqual(model.y);
			expect(middle(attach)).toBe(middle(model));
			await expect(page.locator(MODEL_LABEL)).toBeVisible();
			await expect(page.locator(SETTINGS_ICON)).toBeHidden();
		},
	},
	{
		name: "composer settings rows",
		match: /^the composer settings hold the (.+) rows$/,
		run: async ({ world, match }) => {
			const picker = world.page.getByTestId("model-picker");
			for (const row of (match[1] ?? "").split(/, | and /))
				await expect(picker.getByTestId(`picker-row-${row}`)).toBeVisible();
		},
	},
];
