import { expect, type Page } from "@playwright/test";
import type { PageDialog } from "../../../src/lib/contracts/browser.js";
import type { StepHandler } from "../runtime.js";
import { CHECKOUT, sentInput } from "./browserView.js";
import { requireRpcControl } from "./shared.js";

// The checkout's selects, in the phone frame's page pixels: Gift note sits at the page's foot.
const FIELDS: Record<
	string,
	{ x: number; y: number; width: number; height: number }
> = {
	Shipping: { x: 16, y: 400, width: 361, height: 40 },
	"Gift note": { x: 16, y: 680, width: 361, height: 40 },
};
const PHONE_FRAME_WIDTH = 393;
const fieldNamed = (name = "") => {
	const field = FIELDS[name];
	if (!field) throw new Error(`No select field ${name}`);
	return field;
};
const DIALOG_ID = "dialog-1";

const menu = (page: Page) => page.getByTestId("browser-select-menu");
const dialog = (page: Page) => page.getByTestId("browser-dialog");
const answers = (page: Page) =>
	dialog(page).getByTestId(/^browser-dialog-(ok|cancel)$/);

/** What the view has sent up the stream of one kind, once a round trip flushes any frame still on its way. */
async function received(page: Page, tag: "selectChoice" | "dialogAnswer") {
	await page.evaluate(() => undefined);
	return sentInput(page).filter((message) => message._tag === tag);
}

export const browserStandInsHandlers: StepHandler[] = [
	{
		name: "open a select menu on the tab's stream",
		match: /^the tab's stream opens the (Shipping|Gift note) select menu$/,
		run: async ({ world, match }) => {
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, {
				_tag: "selectMenu",
				menu: {
					selectId: "select-shipping",
					multiple: false,
					anchor: fieldNamed(match[1]),
					options: [
						{
							value: "standard",
							label: "Standard · 3–5 days",
							selected: true,
							disabled: false,
						},
						{
							value: "express",
							label: "Express · 1–2 days",
							selected: false,
							disabled: false,
						},
						{
							value: "pickup",
							label: "Pick up in store",
							selected: false,
							disabled: false,
						},
					],
				},
			});
		},
	},
	{
		name: "close the select menu on the tab's stream",
		match: /^the tab's stream closes the select menu$/,
		run: async ({ world }) => {
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, {
				_tag: "selectMenu",
				menu: null,
			});
		},
	},
	{
		name: "assert the select menu's options",
		match: /^the select menu reads (.+)$/,
		run: async ({ world, match }) => {
			const options = menu(world.page).getByTestId("browser-select-option");
			await expect
				.poll(async () =>
					Promise.all(
						(await options.all()).map(async (option) => {
							const label = (await option.innerText()).trim();
							return (await option.getAttribute("aria-selected")) === "true"
								? `${label} (chosen)`
								: label;
						}),
					),
				)
				.toEqual((match[1] ?? "").split(", "));
		},
	},
	{
		name: "assert the select menu sits under its field",
		match:
			/^the select menu sits 6 pixels (under|over) the (Shipping|Gift note) field, as wide as it$/,
		run: async ({ world, match }) => {
			const field = fieldNamed(match[2]);
			const frame = await world.page.getByTestId("browser-frame").boundingBox();
			const box = await menu(world.page).boundingBox();
			if (!frame || !box)
				throw new Error("The page or its select menu is not showing");
			const scale = frame.width / PHONE_FRAME_WIDTH;
			expect(box.x).toBeCloseTo(frame.x + field.x * scale, 0);
			if (match[1] === "under")
				expect(box.y).toBeCloseTo(
					frame.y + (field.y + field.height) * scale + 6,
					0,
				);
			else
				expect(box.y + box.height).toBeCloseTo(
					frame.y + field.y * scale - 6,
					0,
				);
			expect(box.width).toBeCloseTo(field.width * scale, 0);
		},
	},
	{
		name: "choose an option from the select menu",
		match: /^I choose (.+) from the select menu$/,
		run: async ({ world, match }) => {
			await menu(world.page)
				.getByTestId("browser-select-option")
				.filter({ hasText: match[1] ?? "" })
				.click();
		},
	},
	{
		name: "assert which select option has focus",
		match: /^the select option (.+) has focus$/,
		run: async ({ world, match }) => {
			await expect(
				menu(world.page)
					.getByTestId("browser-select-option")
					.filter({ hasText: match[1] ?? "" }),
			).toBeFocused();
		},
	},
	{
		name: "press keys in a stand-in",
		match: /^I press (.+) in the (?:select menu|page dialog)$/,
		run: async ({ world, match }) => {
			for (const key of (match[1] ?? "").split(", "))
				await world.page.keyboard.press(key);
		},
	},
	{
		name: "report the page's field focused, once the view has it",
		match: /^the page reports its field focused, and the view has heard$/,
		run: async ({ world }) => {
			// The stream keeps its order, so once a later message shows, the view has the focus too.
			const heard = "Checkout · a field has focus";
			const rpc = requireRpcControl(world.page);
			rpc.sendBrowserStream(CHECKOUT, { _tag: "editableFocus", focused: true });
			rpc.sendBrowserStream(CHECKOUT, {
				_tag: "navigation",
				url: "http://localhost:5173/checkout",
				title: heard,
				loading: false,
				canGoBack: false,
				canGoForward: false,
			});
			await expect(world.page.getByTestId("browser-frame")).toHaveAttribute(
				"aria-label",
				heard,
			);
		},
	},
	{
		name: "assert how Space reached the page",
		match: /^the page has received Space as (.+)$/,
		run: async ({ world, match }) => {
			const spaces = () =>
				sentInput(world.page).flatMap((message) => {
					if (message._tag === "text" && message.text === " ") return ["text"];
					return message._tag === "key" &&
						message.kind === "down" &&
						message.key === " "
						? ["a key press"]
						: [];
				});
			await expect.poll(spaces).toEqual((match[1] ?? "").split(", then as "));
		},
	},
	{
		name: "assert no select menu shows",
		match: /^no select menu shows$/,
		run: async ({ world }) => {
			await expect(menu(world.page)).toHaveCount(0);
		},
	},
	{
		name: "assert the select choices the page received",
		match: /^the page has received the select choices (.+)$/,
		run: async ({ world, match }) => {
			const choices = (await received(world.page, "selectChoice")).map(
				(message) =>
					message._tag === "selectChoice" &&
					message.selectId === "select-shipping"
						? (message.values?.join(" ") ?? "none")
						: `a choice for ${JSON.stringify(message)}`,
			);
			// Nothing else reached the page, so a press that closed the menu clicked nothing.
			expect(sentInput(world.page).map(({ _tag }) => _tag)).toEqual(
				choices.map(() => "selectChoice"),
			);
			expect(choices).toEqual((match[1] ?? "").split(", "));
		},
	},
	{
		name: "open a page dialog on the tab's stream",
		match:
			/^the tab's stream opens the page's (alert|confirm|prompt|httpAuth) (.+)$/,
		run: async ({ world, match }) => {
			requireRpcControl(world.page).sendBrowserStream(CHECKOUT, {
				_tag: "dialog",
				dialog: {
					dialogId: DIALOG_ID,
					kind: match[1] as PageDialog["kind"],
					message: match[2] ?? "",
				},
			});
			await expect(dialog(world.page)).toBeVisible();
		},
	},
	{
		name: "assert the page dialog's words",
		match: /^the page dialog reads (.+)$/,
		run: async ({ world, match }) => {
			const shown = dialog(world.page);
			await expect
				.poll(async () => [
					await shown.getByTestId("browser-dialog-from").innerText(),
					await shown.locator("p").innerText(),
					...(await answers(world.page).allInnerTexts()),
				])
				.toEqual((match[1] ?? "").split(", "));
		},
	},
	{
		name: "assert the page dialog is pinned to the top of the page",
		match:
			/^the page dialog is pinned to the top of the page, with the page below it$/,
		run: async ({ world }) => {
			const surface = await world.page
				.getByTestId("browser-surface")
				.boundingBox();
			const box = await dialog(world.page).boundingBox();
			if (!surface || !box)
				throw new Error("The page or its dialog is not showing");
			expect(box.y - surface.y).toBeCloseTo(8, 0);
			expect(box.x - surface.x).toBeCloseTo(8, 0);
			expect(box.y + box.height).toBeLessThan(surface.y + surface.height / 2);
			await expect(world.page.getByTestId("browser-frame")).toBeVisible();
		},
	},
	{
		name: "fill the page dialog",
		match: /^I fill the page dialog with (nothing|\S+|\S+ \S+)$/,
		run: async ({ world, match }) => {
			const fields = match[1] === "nothing" ? [] : (match[1] ?? "").split(" ");
			const shown = dialog(world.page);
			if (fields.length === 1)
				await shown.getByTestId("browser-dialog-input").fill(fields[0] ?? "");
			if (fields.length === 2) {
				await shown
					.getByTestId("browser-dialog-username")
					.fill(fields[0] ?? "");
				await shown
					.getByTestId("browser-dialog-password")
					.fill(fields[1] ?? "");
			}
		},
	},
	{
		name: "click a page dialog button",
		match: /^I click (.+) in the page dialog$/,
		run: async ({ world, match }) => {
			await dialog(world.page)
				.getByRole("button", { name: match[1] ?? "", exact: true })
				.click();
		},
	},
	{
		name: "click a page dialog's message",
		match: /^I click the page dialog's message$/,
		run: async ({ world }) => {
			await dialog(world.page).getByRole("paragraph").click();
		},
	},
	{
		name: "assert the dialog answers the page received",
		match: /^the page has received the dialog answers (.+)$/,
		run: async ({ world, match }) => {
			const words = (await received(world.page, "dialogAnswer")).map(
				(message) => {
					if (message._tag !== "dialogAnswer" || message.dialogId !== DIALOG_ID)
						return `an answer to ${JSON.stringify(message)}`;
					if (!message.accept) return "cancel";
					if (message.signIn)
						return `sign in as ${message.signIn.username}:${message.signIn.password}`;
					return message.promptText === undefined
						? "accept"
						: `accept with ${message.promptText}`;
				},
			);
			expect(words).toEqual((match[1] ?? "").split(", "));
		},
	},
	{
		name: "assert the agent answers the page dialog",
		match:
			/^the page dialog says (.+) with Take control, and its answers are disabled$/,
		run: async ({ world, match }) => {
			const shown = dialog(world.page);
			await expect(shown.getByTestId("browser-dialog-agent")).toContainText(
				match[1] ?? "",
			);
			await expect(
				shown.getByTestId("browser-dialog-take-control"),
			).toBeVisible();
			for (const answer of await answers(world.page).all())
				await expect(answer).toBeDisabled();
		},
	},
	{
		name: "assert the page dialog is yours to answer",
		match: /^the page dialog's answers are enabled$/,
		run: async ({ world }) => {
			await expect(
				dialog(world.page).getByTestId("browser-dialog-agent"),
			).toHaveCount(0);
			for (const answer of await answers(world.page).all())
				await expect(answer).toBeEnabled();
		},
	},
];
