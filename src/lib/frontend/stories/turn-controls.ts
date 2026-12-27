import { expect, userEvent, within } from "storybook/test";
import { type ShowStop, STOPS } from "../utils/turn-stops.js";

type ShowChoice = ShowStop | "qa" | "tasks";

const CHOICES: Record<ShowChoice, { short: string | RegExp; menu: string }> = {
	...STOPS,
	// A lone log stop (Jev off) is labelled Log rather than Full log.
	log: { short: /^(Full log|Log)$/, menu: STOPS.log.menu },
	qa: { short: "Q&A", menu: "Q&A" },
	// The badge follows the name.
	tasks: { short: /^Tasks/, menu: "Tasks" },
};

/** Opens a collapsed turn the way a reader would, by its head. */
export async function expandTurn(canvasElement: HTMLElement): Promise<void> {
	const head = canvasElement.querySelector<HTMLButtonElement>(
		".turn-activity-toggle",
	);
	await expect(head).not.toBeNull();
	if (head?.getAttribute("aria-expanded") === "false")
		await userEvent.click(head);
	head?.blur();
}

/** Phones pick a Show stop from the footer menu; wider panels use the footer tabs. */
export async function showTurnStop(
	canvasElement: HTMLElement,
	choice: ShowChoice,
): Promise<void> {
	const canvas = within(canvasElement);
	const trigger = canvas.queryByRole("button", { name: "Show messages" });
	if (!trigger) {
		await userEvent.click(
			canvas.getByRole("tab", { name: CHOICES[choice].short }),
		);
		return;
	}
	await userEvent.click(trigger);
	const menu = within(canvasElement.ownerDocument.body).getByRole("menu", {
		name: "Show, least to most",
	});
	await userEvent.click(
		within(menu).getByRole("menuitemradio", {
			name: CHOICES[choice].menu,
		}),
	);
}

export async function expectTurnStop(
	canvasElement: HTMLElement,
	choice: ShowChoice,
): Promise<void> {
	const canvas = within(canvasElement);
	const trigger = canvas.queryByRole("button", { name: "Show messages" });
	if (trigger)
		await expect(trigger).toHaveTextContent(`Show · ${CHOICES[choice].menu}`);
	else
		await expect(
			canvas.getByRole("tab", { name: CHOICES[choice].short }),
		).toHaveAttribute("aria-selected", "true");
}

/** A selected pin takes the primary number, a 22% category tint and a ring, as in design E. */
export async function expectSelectedPin(pin: Element): Promise<void> {
	const probe = pin.ownerDocument.createElement("span");
	probe.style.color = "var(--color-text)";
	probe.style.backgroundColor =
		"color-mix(in srgb, var(--surface-colour, var(--color-text-secondary)) 22%, var(--color-turn-bg))";
	probe.style.borderColor =
		"var(--surface-colour, var(--color-text-secondary))";
	pin.append(probe);
	const { color, backgroundColor, borderTopColor } = getComputedStyle(probe);
	probe.remove();
	const paint = getComputedStyle(pin);
	await expect(paint.color).toBe(color);
	await expect(paint.backgroundColor).toBe(backgroundColor);
	await expect(paint.boxShadow).toBe(`${borderTopColor} 0px 0px 0px 1px inset`);
}
