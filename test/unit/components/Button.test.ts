import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import Button from "../../../src/lib/frontend/components/ui/Button.svelte";
import {
	BUTTON_DISABLED_STYLES,
	BUTTON_HOVER_FILLS,
	BUTTON_TONES,
	BUTTON_VARIANTS,
	buttonClasses,
} from "../../../src/lib/frontend/components/ui/button-recipes.js";

const label = (text: string) =>
	createRawSnippet(() => ({ render: () => `<span>${text}</span>` }));

describe("Button", () => {
	afterEach(cleanup);

	it("renders its label and defaults to the secondary variant", () => {
		const { getByRole } = render(Button, {
			props: { children: label("Cancel") },
		});
		const button = getByRole("button");

		expect(button.textContent).toContain("Cancel");
		expect(button.getAttribute("type")).toBe("button");
		expect(button.className).toContain("border-border");
	});

	it("renders the recipe classes for a disabled customized button", () => {
		const recipe = {
			variant: "toolbar",
			tone: "muted",
			hoverFill: "alt",
			disabledStyle: "faint",
			layout: "baseline",
			align: "between",
			size: "sm",
			iconOnly: false,
			touchTarget: true,
		} as const;
		const className = "ml-2 hover:opacity-80";
		const { getByRole } = render(Button, {
			props: {
				...recipe,
				disabled: true,
				class: className,
				children: label("Go"),
			},
		});

		expect(getByRole("button").className).toBe(
			buttonClasses({ ...recipe, inert: true, className }),
		);
	});

	// The Question strip's options: 24px pills of 12px text that never wrap,
	// coloured by the chip variant alone.
	it('size="chip" draws a 24px pill that keeps its label on one line', () => {
		const { getByRole } = render(Button, {
			props: { variant: "chip", size: "chip", children: label("SQLite") },
		});
		const classes = getByRole("button").className.split(/\s+/);
		for (const token of [
			"h-[24px]",
			"rounded-full",
			"px-[10px]",
			"text-[12px]",
			"font-medium",
			"whitespace-nowrap",
		])
			expect(classes).toContain(token);
		expect(classes).toContain("bg-chip");
	});

	it("merges the consumer class additively while keeping the base classes", () => {
		const { getByRole } = render(Button, {
			props: { class: "w-full", children: label("Wide") },
		});
		const button = getByRole("button");

		// `class` is for additive utilities — assert presence, not cascade order
		// (attribute order does not decide the cascade; see conventions doc).
		expect(button.classList.contains("w-full")).toBe(true);
		expect(button.classList.contains("border-border")).toBe(true);
	});

	it("forwards rest attributes and omits busy state when idle", () => {
		const { getByRole } = render(Button, {
			props: {
				title: "Save now",
				"data-testid": "save-btn",
				children: label("Save"),
			},
		});
		const button = getByRole("button");

		expect(button.getAttribute("title")).toBe("Save now");
		expect(button.getAttribute("data-testid")).toBe("save-btn");
		expect(button.hasAttribute("aria-busy")).toBe(false);
		expect(button.hasAttribute("aria-disabled")).toBe(false);
	});

	it("fires onclick when enabled", async () => {
		const onclick = vi.fn();
		const { getByRole } = render(Button, {
			props: { onclick, children: label("Tap") },
		});

		await fireEvent.click(getByRole("button"));

		expect(onclick).toHaveBeenCalledOnce();
	});

	it("stays focusable and busy while loading, swallowing clicks", async () => {
		const onclick = vi.fn();
		const { getByRole } = render(Button, {
			props: { loading: true, onclick, children: label("Saving") },
		});
		const button = getByRole("button");

		// Not natively disabled — keyboard/SR focus is preserved mid-action.
		expect(button.hasAttribute("disabled")).toBe(false);
		expect(button.getAttribute("aria-disabled")).toBe("true");
		expect(button.getAttribute("aria-busy")).toBe("true");
		expect(button.querySelector('[data-flow-glyph="running"]')).not.toBeNull();

		await fireEvent.click(button);
		expect(onclick).not.toHaveBeenCalled();
	});

	it("reflects the disabled prop", () => {
		const { getByRole } = render(Button, {
			props: { disabled: true, children: label("Nope") },
		});

		expect(getByRole("button").hasAttribute("disabled")).toBe(true);
	});

	it("renders icon-only buttons as an accessible square with no text", () => {
		const { getByRole } = render(Button, {
			props: { iconOnly: true, icon: "settings", ariaLabel: "Settings" },
		});
		const button = getByRole("button");

		expect(button.getAttribute("aria-label")).toBe("Settings");
		expect(button.className).toContain("w-9");
		expect(button.querySelector("svg")).not.toBeNull();
		expect(button.textContent?.trim()).toBe("");
	});

	it("warns in dev when an icon-only button lacks an aria-label", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		// The discriminated union enforces ariaLabel on `iconOnly` at real (template)
		// call sites; this render() path deliberately exercises the runtime backstop
		// for JS/spread callers that bypass the type.
		render(Button, { props: { iconOnly: true, icon: "settings" } });

		expect(warn).toHaveBeenCalledWith(expect.stringContaining("iconOnly"));
		warn.mockRestore();
	});
});

/**
 * The one rule the whole `tone` / `hoverFill` design exists to keep.
 *
 * Two utilities from the same Tailwind group in one class list do not resolve
 * by class order; they resolve by which one Tailwind emitted LATER in the
 * built stylesheet, which is not alphabetical across groups and is invisible
 * from the call site. A primitive that emits two `text-*` colours has not made
 * a choice, it has made a coin flip -- and the only honest fix is to emit
 * exactly one. These tests assert that property across the FULL cross product
 * rather than for the handful of pairings the app happens to use today, so a
 * new variant or a new tone cannot quietly reintroduce the collision.
 */
describe("Button colour axes", () => {
	afterEach(cleanup);

	const emitted = (props: Record<string, unknown>) => {
		const { getByRole } = render(Button, {
			props: { children: label("x"), ...props },
		});
		return getByRole("button").className.split(/\s+/).filter(Boolean);
	};

	// Unprefixed only. `data-[active]:text-accent` and `hover:text-*` are
	// variant-prefixed, so they never compete with the resting colour.
	const restingText = (classes: string[]) =>
		classes.filter((c) =>
			/^text-(?!xs$|sm$|base$|lg$|left$|center$|right$|\[\d+(?:\.\d+)?px\]$)/.test(
				c,
			),
		);
	const hoverFill = (classes: string[]) =>
		classes.filter((c) => c.startsWith("hover:bg-"));
	// Both prefixes, because Button sets `aria-disabled` for `loading` and for
	// the explain-why case, where a real `disabled` would kill the hover that
	// carries the explanation.
	const offState = (classes: string[], prop: "opacity" | "cursor") =>
		classes.filter((c) =>
			new RegExp(`^(disabled|aria-disabled):${prop}-`).test(c),
		);

	for (const variant of BUTTON_VARIANTS) {
		it(`variant ${variant} emits one resting text colour and at most one hover fill`, () => {
			const classes = emitted({ variant, size: "content" });
			expect(restingText(classes)).toHaveLength(1);
			expect(hoverFill(classes).length).toBeLessThanOrEqual(1);
		});
	}

	it("replaces the variant's tone rather than adding to it", () => {
		const classes = emitted({ variant: "secondary", tone: "muted" });

		expect(restingText(classes)).toEqual(["text-text-muted"]);
		expect(classes).toContain("hover:text-text");
		// `secondary`'s own `text-text-secondary` is gone, not merely outranked.
		expect(classes).not.toContain("text-text-secondary");
		// Non-colour parts of the variant survive.
		expect(classes).toContain("border-border");
	});

	it('hoverFill="none" removes the wash entirely', () => {
		expect(
			hoverFill(emitted({ variant: "secondary", hoverFill: "none" })),
		).toEqual([]);
	});

	it('tone="inherit" emits no resting colour, leaving it to the call site', () => {
		const classes = emitted({ variant: "ghost", tone: "inherit" });

		expect(restingText(classes)).toEqual([]);
		expect(hoverFill(classes)).toEqual(["hover:bg-text/5"]);
	});

	it("defaults the off state to the pair that used to live in BASE_CLASSES", () => {
		const classes = emitted({ variant: "ghost" });

		expect(offState(classes, "opacity")).toEqual([
			"disabled:opacity-50",
			"aria-disabled:opacity-50",
		]);
		expect(offState(classes, "cursor")).toEqual([
			"disabled:cursor-not-allowed",
			"aria-disabled:cursor-not-allowed",
		]);
	});

	it("replaces the off state rather than adding to it", () => {
		const classes = emitted({ variant: "ghost", disabledStyle: "faint" });

		expect(offState(classes, "opacity")).toEqual([
			"disabled:opacity-30",
			"aria-disabled:opacity-30",
		]);
		// The old BASE pair is gone, not merely outranked.
		expect(classes).not.toContain("disabled:opacity-50");
		expect(classes).not.toContain("disabled:cursor-not-allowed");
	});

	it('disabledStyle="undimmed" refuses to dim but still changes the cursor', () => {
		const classes = emitted({
			variant: "ghost",
			disabledStyle: "undimmed",
		});

		expect(offState(classes, "opacity")).toEqual([
			"disabled:opacity-100",
			"aria-disabled:opacity-100",
		]);
		expect(offState(classes, "cursor")).toEqual([
			"disabled:cursor-default",
			"aria-disabled:cursor-default",
		]);
	});

	it("holds across every variant x tone x hoverFill x disabledStyle combination", () => {
		// 20k combinations: collecting failures and asserting once, instead of
		// four expects per combination, keeps the sweep inside its timeout on a
		// loaded machine.
		const broken: string[] = [];
		for (const variant of BUTTON_VARIANTS) {
			for (const tone of BUTTON_TONES) {
				for (const fill of BUTTON_HOVER_FILLS) {
					for (const off of BUTTON_DISABLED_STYLES) {
						const classes = buttonClasses({
							variant,
							tone,
							hoverFill: fill,
							disabledStyle: off,
							size: "content",
							layout: "center",
							align: "center",
							iconOnly: false,
							touchTarget: false,
							inert: false,
						})
							.split(/\s+/)
							.filter(Boolean);
						const counts = {
							resting: restingText(classes).length,
							hover: hoverFill(classes).length,
							opacity: offState(classes, "opacity").length,
							cursor: offState(classes, "cursor").length,
						};
						// One per prefix, never two competing opacities -- or none
						// at all, which is what `disabledStyle="none"` is for.
						const expected = off === "none" ? 0 : 2;
						if (
							counts.resting > 1 ||
							counts.hover > 1 ||
							counts.opacity !== expected ||
							counts.cursor !== expected
						)
							broken.push(
								`${variant}/${tone}/${fill}/${off} ${JSON.stringify(counts)}`,
							);
					}
				}
			}
		}
		expect(broken).toEqual([]);
	});

	// conduit-test-or29: `:hover` keeps matching a disabled button, so a dead
	// control used to light up under the cursor. The drop now has to survive
	// the recipe being assembled from three slots instead of one string.
	it("drops the hover step when inert, whichever slot supplied it", () => {
		const classes = emitted({
			variant: "toolbar",
			tone: "muted",
			hoverFill: "alt",
			disabled: true,
		});

		expect(classes.filter((c) => c.startsWith("hover:"))).toEqual([]);
		expect(classes).toContain("text-text-muted");
	});
});

// The box slot. Before conduit-test-87oi these four utilities were welded into
// BASE_CLASSES, and because a consumer cannot out-rank any of them (`.hidden`
// is emitted at byte 22357, before `.inline-flex` at 22436; `.items-baseline`
// at 29708, before `.items-center` at 29745) a whole category of control could
// not adopt the primitive at all.
describe("Button layout axis", () => {
	afterEach(cleanup);

	const emitted = (props: Record<string, unknown>) => {
		const { getByRole } = render(Button, {
			props: { children: label("x"), ...props },
		});
		return getByRole("button").className.split(/\s+/).filter(Boolean);
	};

	const BOX = ["inline-flex", "whitespace-nowrap", "select-none"];

	it("defaults to the box that used to live in BASE_CLASSES", () => {
		const classes = emitted({ variant: "ghost", size: "content" });

		for (const c of [...BOX, "items-center", "justify-center"]) {
			expect(classes).toContain(c);
		}
	});

	it('layout="baseline" swaps only the cross-axis alignment', () => {
		const classes = emitted({ variant: "ghost", layout: "baseline" });

		expect(classes).toContain("items-baseline");
		expect(classes).not.toContain("items-center");
		for (const c of BOX) expect(classes).toContain(c);
	});

	it('layout="flow" hands the whole box back to the call site', () => {
		const classes = emitted({ variant: "ghost", layout: "flow" });

		for (const c of [...BOX, "items-center", "items-baseline", "flex"]) {
			expect(classes).not.toContain(c);
		}
	});

	// `justify-content` does nothing outside a flex or grid container, so
	// emitting it under `flow` would be dead-token theatre -- and it would beat
	// a call site that wanted its own.
	it('layout="flow" suppresses align even when one is asked for', () => {
		const classes = emitted({
			variant: "ghost",
			layout: "flow",
			align: "between",
		});

		expect(classes.filter((c) => c.startsWith("justify-"))).toEqual([]);
	});
});
