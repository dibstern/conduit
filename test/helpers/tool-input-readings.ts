// Readings of one tool call, generated, and what its stored row must hold after them.
//
// `inputAfter` states the rule as a property of the whole sequence. The product folds one reading
// at a time, so the two share no code and no shape.
import fc from "fast-check";
import type { CanonicalToolInput } from "../../src/lib/contracts/stored-event.js";
import { isRecord } from "../../src/lib/utils.js";

/** One reading of a call, in the words every provider's normalizer takes. */
export interface ToolReading {
	readonly name: "Bash" | "Edit" | "AskUserQuestion" | "mcp__db__query";
	readonly args: Record<string, unknown>;
}

const word = fc.constantFrom("one", "two", "three");
const blank = fc.constantFrom<unknown>("", " \n", null, [], {}, { note: "" });
const anything = fc.oneof(
	{ weight: 5, arbitrary: word },
	{ weight: 4, arbitrary: blank },
	{
		weight: 3,
		arbitrary: fc.constantFrom<unknown>(0, 7, false, true, ["x"], ["y", ""]),
	},
);
const nested = fc.oneof(
	{ weight: 2, arbitrary: anything },
	{
		weight: 3,
		arbitrary: fc.dictionary(
			fc.constantFrom("a", "b"),
			fc.oneof(
				{ weight: 2, arbitrary: anything },
				{
					weight: 1,
					arbitrary: fc.dictionary(fc.constantFrom("a", "b"), anything, {
						maxKeys: 2,
					}),
				},
			),
			{ maxKeys: 2 },
		),
	},
);

const args = (name: ToolReading["name"]): fc.Arbitrary<ToolReading["args"]> => {
	switch (name) {
		case "Bash":
			return fc.record(
				{
					command: anything,
					description: anything,
					timeout: fc.oneof(fc.constantFrom(0, 5000), anything),
				},
				{ requiredKeys: [] },
			);
		case "Edit":
			return fc.record(
				{
					filePath: anything,
					oldString: anything,
					newString: anything,
					replaceAll: fc.oneof(fc.boolean(), anything),
				},
				{ requiredKeys: [] },
			);
		case "AskUserQuestion":
			return fc.record({ questions: nested }, { requiredKeys: [] });
		case "mcp__db__query":
			return fc.record(
				{ sql: anything, options: nested },
				{ requiredKeys: [] },
			);
	}
};

const readingOf = (name: ToolReading["name"]): fc.Arbitrary<ToolReading> =>
	args(name).map((read) => ({ name, args: read }));

const names = fc.constantFrom<ToolReading["name"]>(
	"Bash",
	"Edit",
	"AskUserQuestion",
	"mcp__db__query",
);

/** Readings of one call: mostly by one tool, now and then by another. */
export const callOf = <Call>(
	calls: (reading: fc.Arbitrary<ToolReading>) => fc.Arbitrary<Call>,
): fc.Arbitrary<Call> =>
	fc
		.tuple(names, names)
		.chain(([main, other]) =>
			calls(
				fc.oneof(
					{ weight: 8, arbitrary: readingOf(main) },
					{ weight: 1, arbitrary: readingOf(other) },
				),
			),
		);

const saysNothing = (value: unknown): boolean =>
	value === null ||
	value === undefined ||
	(typeof value === "string" && /^\s*$/.test(value)) ||
	(Array.isArray(value) && value.length === 0) ||
	(isRecord(value) && Object.values(value).every(saysNothing));

const jsonType = (value: unknown) =>
	Array.isArray(value) ? "array" : value === null ? "null" : typeof value;

/**
 * What a field holds after `readings` of it. The first usable reading settles its type; from there
 * the last usable one of that type stands, or for an object, each of its fields by this same rule.
 * `held` says whether the first reading was the row's own, which stands until a usable one comes.
 */
function fieldAfter(
	readings: readonly unknown[],
	held: boolean,
): { readonly value: unknown } | undefined {
	const usable = readings.filter((value) => !saysNothing(value));
	const [settled] = usable;
	if (settled === undefined) return held ? { value: readings[0] } : undefined;
	const same = usable.filter((value) => jsonType(value) === jsonType(settled));
	if (!isRecord(settled)) return { value: same.at(-1) };
	const [first] = readings;
	const objects = (
		held && isRecord(first) && first !== settled ? [first, ...same] : same
	).filter(isRecord);
	const keys = new Set(objects.flatMap((object) => Object.keys(object)));
	return {
		value: Object.fromEntries(
			[...keys].flatMap((key) => {
				const field = fieldAfter(
					objects.flatMap((object) =>
						Object.hasOwn(object, key) ? [object[key]] : [],
					),
					objects[0] !== undefined && Object.hasOwn(objects[0], key),
				);
				return field ? [[key, field.value]] : [];
			}),
		),
	};
}

const toolOf = (input: CanonicalToolInput) =>
	input.tool === "Unknown" ? `Unknown ${input.name}` : input.tool;

/** The input a call's row holds after the store accepted `readings` of it, in order. */
export function inputAfter(readings: readonly CanonicalToolInput[]): unknown {
	const stored = readings.map(
		(input): CanonicalToolInput => JSON.parse(JSON.stringify(input)),
	);
	// A reading of another tool starts over if it says anything, and is no reading of this one if not.
	const run = stored.reduce<CanonicalToolInput[]>((ofTool, input) => {
		const [first] = ofTool;
		if (!first || toolOf(first) === toolOf(input)) return ofTool.concat(input);
		const said =
			input.tool === "Unknown"
				? input.raw
				: Object.entries(input).flatMap(([key, value]) =>
						key === "tool" ? [] : [value],
					);
		return Object.values(said).every(saysNothing) ? ofTool : [input];
	}, []);
	return fieldAfter(run, true)?.value;
}
