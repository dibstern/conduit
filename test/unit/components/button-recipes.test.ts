import { describe, expect, it } from "vitest";
import { buttonClasses } from "../../../src/lib/frontend/components/ui/button-recipes.js";

type Recipe = Parameters<typeof buttonClasses>[0];

const base: Recipe = {
	variant: "ghost",
	disabledStyle: "none",
	layout: "flow",
	align: "center",
	size: "md",
	iconOnly: false,
	touchTarget: false,
	inert: false,
};

const classes = (recipe: Partial<Recipe>) =>
	buttonClasses({ ...base, ...recipe });

describe("buttonClasses size slot", () => {
	// With no touch target and no consumer class, the size slot ends the string.
	it.each<[Partial<Recipe>, string]>([
		[{ variant: "settings", size: "sm" }, "h-[26px] gap-[5px] text-[12.5px]"],
		[{ variant: "settings", size: "md" }, "h-[28px] gap-[6px] text-[13px]"],
		[
			{ variant: "settings", size: "composer-action", iconOnly: true },
			"h-[28px] gap-[6px] text-[13px]",
		],
		[
			{ size: "composer-action", iconOnly: true },
			"h-[34px] shrink-0 rounded-full gap-[6px] text-[13px] font-semibold w-[34px]",
		],
		[
			{ size: "composer-action" },
			"h-[34px] shrink-0 rounded-full gap-[6px] text-[13px] font-semibold px-[12px]",
		],
		[
			{ size: "touch-icon", iconOnly: true },
			"min-h-[44px] min-w-[44px] rounded-lg",
		],
		[{ size: "md", iconOnly: true }, "h-9 w-9 rounded-lg font-medium"],
		[{ size: "sm", iconOnly: true }, "h-8 w-8 rounded-lg font-medium"],
		[
			{ size: "sm" },
			"min-h-[25px] px-[10px] py-[4px] text-[11.5px] gap-[5px] rounded-[7px] font-normal",
		],
		[{ size: "md" }, "h-9 px-4 text-sm gap-2 rounded-lg font-medium"],
	])("%o ends with %s", (recipe, size) => {
		expect(classes(recipe).endsWith(` ${size}`)).toBe(true);
	});
});

describe("buttonClasses settings fill", () => {
	const fills = ["bg-error/14", "bg-accent/18", "bg-chip"];
	const fillsIn = (recipe: Partial<Recipe>) =>
		classes(recipe)
			.split(" ")
			.filter((cls) => fills.includes(cls));

	it.each<[Partial<Recipe>, string[]]>([
		[{ variant: "settings", tone: "error" }, ["bg-error/14"]],
		[{ variant: "settings", tone: "accent" }, ["bg-accent/18"]],
		[{ variant: "settings", tone: "muted" }, ["bg-chip"]],
		[{ variant: "settings" }, ["bg-chip"]],
		[{ variant: "ghost", tone: "error" }, []],
	])("%o fills with %o", (recipe, expected) => {
		expect(fillsIn(recipe)).toEqual(expected);
	});
});

describe("buttonClasses slot order", () => {
	it("joins base, layout, off state, align, variant, size, touch target and class in order", () => {
		const touch = classes({ touchTarget: true }).split(" ");
		const always = classes({ touchTarget: "always" }).split(" ");
		expect(touch.at(-1)).toBe("md:before:hidden");
		expect(always).not.toContain("md:before:hidden");
		expect(always.at(-1)).toBe("before:min-w-[44px]");
		expect(classes({ className: "w-full" }).endsWith(" w-full")).toBe(true);
		expect(classes({ layout: "center", align: "between" })).toContain(
			"select-none justify-between",
		);
		expect(classes({ layout: "flow", align: "between" })).not.toContain(
			"justify-between",
		);
	});

	it("keeps the variant's hover step unless inert", () => {
		const hovers = (inert: boolean) =>
			classes({ variant: "settings", inert })
				.split(" ")
				.filter((cls) => cls.startsWith("hover:"));
		expect(hovers(false).length).toBeGreaterThan(0);
		expect(hovers(true)).toEqual([]);
	});
});
