import { Schema } from "effect";

/** Palette order matches the `--color-project-N` tokens, so `violet` is `--color-project-1`. */
export const PROJECT_PALETTE = [
	"violet",
	"orange",
	"teal",
	"pink",
	"blue",
	"amber",
	"lime",
	"slate",
] as const;
export type ProjectPaletteColor = (typeof PROJECT_PALETTE)[number];

/** A palette name, or a custom hue in degrees drawn at a fixed lightness so initials stay readable. */
export const ProjectColorSchema = Schema.Union([
	Schema.Literals(PROJECT_PALETTE),
	Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 359 })),
]);
export type ProjectColor = typeof ProjectColorSchema.Type;

/** The colour among `choices` the fewest projects use, earliest on a tie. */
export const leastUsedColor = (
	projects: Iterable<{ readonly color?: ProjectColor | undefined }>,
	choices: readonly ProjectPaletteColor[] = PROJECT_PALETTE,
): ProjectPaletteColor => {
	const counts = choices.map(() => 0);
	for (const { color } of projects) {
		const index = typeof color === "string" ? choices.indexOf(color) : -1;
		if (index >= 0) counts[index] = (counts[index] ?? 0) + 1;
	}
	return choices[counts.indexOf(Math.min(...counts))] ?? "violet";
};
