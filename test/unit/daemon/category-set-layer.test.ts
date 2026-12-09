// Failure modes: a set that duplicates or edits Routine, changes a built-in's
// presentation, deletes a built-in, adds a retired or non-custom category, adds
// a custom id not derived from its label, or activates more than 20 categories
// is saved; a renamed existing custom category is refused; a stale or exhausted
// version saves; a failed write still publishes; an unreadable file is lost
// instead of quarantined, or a missing one is quarantined; verdict criteria for
// an old version are forgotten across a restart.

import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
	BUILTIN_CATEGORIES,
	type Category,
	categoryCriteriaKey,
	DEFAULT_CATEGORY_SET,
} from "../../../src/lib/contracts/category-set.js";
import {
	CategorySetLive,
	validateCategories,
} from "../../../src/lib/domain/daemon/Layers/category-set-layer.js";
import { CategorySet } from "../../../src/lib/domain/daemon/Services/category-set.js";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) {
		chmodSync(join(directory, "surfacing"), 0o700);
		rmSync(directory, { recursive: true, force: true });
	}
});
const configDir = () => {
	const directory = mkdtempSync(join(tmpdir(), "conduit-category-set-"));
	mkdirSync(join(directory, "surfacing"));
	directories.push(directory);
	return directory;
};
const fileOf = (directory: string) =>
	join(directory, "surfacing", "categories.json");

const custom = (label: string, fields: Partial<Category> = {}): Category => ({
	id: label.toLowerCase().replaceAll(" ", "-"),
	origin: "custom",
	label,
	glyph: "R",
	colour: "#123456",
	weight: 50,
	retired: false,
	criteria: { what: `about ${label}` },
	...fields,
});

const withSet = <A, E>(
	directory: string,
	use: (set: CategorySet["Service"]) => Effect.Effect<A, E>,
) =>
	Effect.flatMap(CategorySet, use).pipe(
		Effect.provide(CategorySetLive(directory)),
	);

const rejection = (
	directory: string,
	categories: readonly Category[],
	version = 1,
) =>
	withSet(directory, (set) =>
		set.replace(version, { categories }).pipe(Effect.flip),
	);

describe("category set layer", () => {
	it.effect("starts from the shipped defaults and writes them", () =>
		Effect.gen(function* () {
			const directory = configDir();
			const current = yield* withSet(directory, (set) => set.current());
			expect(current).toEqual(DEFAULT_CATEGORY_SET);
			expect(JSON.parse(readFileSync(fileOf(directory), "utf8"))).toEqual({
				...DEFAULT_CATEGORY_SET,
				criteriaVersions: { [categoryCriteriaKey(DEFAULT_CATEGORY_SET)]: [1] },
			});
		}),
	);

	it.effect("refuses invalid sets with the reason", () =>
		Effect.gen(function* () {
			const directory = configDir();
			const builtins = [...BUILTIN_CATEGORIES];
			const [first, ...others] = builtins;
			if (first === undefined) throw new Error("no built-ins");
			const cases: [readonly Category[], string][] = [
				[[...builtins, first], `Duplicate category id: ${first.id}`],
				[
					[...builtins, custom("Routine")],
					"Routine is implicit and cannot be edited",
				],
				[
					[{ ...first, label: "Renamed" }, ...others],
					`Built-in identity and presentation are immutable: ${first.id}`,
				],
				[
					[{ ...first, glyph: "!" }, ...others],
					`Built-in identity and presentation are immutable: ${first.id}`,
				],
				[
					[{ ...first, colour: "#000000" }, ...others],
					`Built-in identity and presentation are immutable: ${first.id}`,
				],
				[
					[{ ...first, origin: "custom" }, ...others],
					`Built-in identity and presentation are immutable: ${first.id}`,
				],
				[
					[...builtins, custom("Review", { origin: "builtin" })],
					"Custom categories must be active and have custom origin",
				],
				[
					[...builtins, custom("Review", { retired: true })],
					"Custom categories must be active and have custom origin",
				],
				[
					[...builtins, custom("Review", { id: "other" })],
					"New category id must be derived from its label: other",
				],
				[others, `Built-in category cannot be deleted: ${first.id}`],
				[
					[
						...builtins,
						...Array.from({ length: 21 - builtins.length }, (_, index) =>
							custom(`Extra ${index}`),
						),
					],
					"At most 20 categories may be active",
				],
			];
			for (const [categories, message] of cases)
				expect(yield* rejection(directory, categories)).toMatchObject({
					_tag: "CategorySetRejected",
					reason: "invalid_set",
					message,
					currentVersion: 1,
				});
			const malformed = yield* rejection(directory, [
				...builtins,
				custom("Review", { colour: "red" }),
			]);
			expect(malformed).toMatchObject({ reason: "invalid_set" });
			expect(malformed.message).toContain("colour");
			expect(yield* withSet(directory, (set) => set.current())).toEqual(
				DEFAULT_CATEGORY_SET,
			);
		}),
	);

	it.effect("allows exactly 20 active categories and retired built-ins", () =>
		Effect.gen(function* () {
			const directory = configDir();
			const builtins = BUILTIN_CATEGORIES.map((category, index) =>
				index === 0 ? { ...category, retired: true } : category,
			);
			const categories = [
				...builtins,
				...Array.from({ length: 21 - builtins.length }, (_, index) =>
					custom(`Extra ${index}`),
				),
			];
			const saved = yield* withSet(directory, (set) =>
				set.replace(1, { categories }),
			);
			expect(saved.version).toBe(2);
			expect(() =>
				validateCategories(categories, { version: 2, categories }),
			).not.toThrow();
		}),
	);

	it.effect(
		"saves a version, keeps every version's criteria across a restart, and lets a custom label change",
		() =>
			Effect.gen(function* () {
				const directory = configDir();
				const review = custom("Review");
				const next = [...BUILTIN_CATEGORIES, review];
				const saved = yield* withSet(directory, (set) =>
					Effect.gen(function* () {
						expect(
							(yield* set.replace(2, { categories: next }).pipe(Effect.flip))
								._tag,
						).toBe("CategorySetRejected");
						return yield* set.replace(1, { categories: next });
					}),
				);
				expect(saved).toEqual({ version: 2, categories: next });
				const renamed = [
					...BUILTIN_CATEGORIES,
					{ ...review, label: "Code review" },
				];
				const restarted = yield* withSet(directory, (set) =>
					Effect.gen(function* () {
						const stale = yield* set
							.replace(1, { categories: renamed })
							.pipe(Effect.flip);
						expect(stale).toMatchObject({
							reason: "stale_version",
							message: "Categories changed elsewhere.",
							currentVersion: 2,
						});
						const third = yield* set.replace(2, { categories: renamed });
						// Weight-only edits keep the criteria key.
						const fourth = yield* set.replace(3, {
							categories: renamed.map((category) => ({
								...category,
								weight: 1,
							})),
						});
						return {
							third,
							fourth,
							criteria: [
								yield* set.criteriaAtVersion(1),
								yield* set.criteriaAtVersion(2),
								yield* set.criteriaAtVersion(4),
								yield* set.criteriaAtVersion(9),
							],
						};
					}),
				);
				expect(restarted.third.version).toBe(3);
				expect(restarted.fourth.version).toBe(4);
				expect(restarted.criteria).toEqual([
					categoryCriteriaKey(DEFAULT_CATEGORY_SET),
					categoryCriteriaKey({ categories: next }),
					categoryCriteriaKey({ categories: renamed }),
					undefined,
				]);
			}),
	);

	it.effect("records a reloaded version under its criteria", () =>
		Effect.gen(function* () {
			const directory = configDir();
			writeFileSync(
				fileOf(directory),
				JSON.stringify({ version: 7, categories: BUILTIN_CATEGORIES }),
			);
			const key = yield* withSet(directory, (set) => set.criteriaAtVersion(7));
			expect(key).toBe(categoryCriteriaKey(DEFAULT_CATEGORY_SET));
		}),
	);

	it.effect("refuses to save past the last safe version", () =>
		Effect.gen(function* () {
			const directory = configDir();
			writeFileSync(
				fileOf(directory),
				JSON.stringify({
					version: Number.MAX_SAFE_INTEGER,
					categories: BUILTIN_CATEGORIES,
				}),
			);
			expect(
				yield* rejection(
					directory,
					BUILTIN_CATEGORIES,
					Number.MAX_SAFE_INTEGER,
				),
			).toMatchObject({
				reason: "invalid_set",
				message: "Category set version is exhausted",
			});
		}),
	);

	for (const [name, contents] of [
		["unparseable", "{not json"],
		[
			"invalid",
			JSON.stringify({
				version: 3,
				categories: [...BUILTIN_CATEGORIES, ...BUILTIN_CATEGORIES],
			}),
		],
	] as const)
		it.effect(`quarantines an ${name} file and starts from the defaults`, () =>
			Effect.gen(function* () {
				const directory = configDir();
				writeFileSync(fileOf(directory), contents);
				writeFileSync(`${fileOf(directory)}.corrupt-0`, "taken");
				const current = yield* withSet(directory, (set) => set.current());
				expect(current).toEqual(DEFAULT_CATEGORY_SET);
				const quarantined = readdirSync(join(directory, "surfacing")).filter(
					(name) => name.startsWith("categories.json.corrupt-"),
				);
				expect(quarantined).toHaveLength(2);
				const moved = quarantined.find(
					(name) => name !== "categories.json.corrupt-0",
				);
				expect(
					readFileSync(join(directory, "surfacing", moved ?? ""), "utf8"),
				).toBe(contents);
			}),
		);

	it.effect("fails to load when the folder cannot be read", () =>
		Effect.gen(function* () {
			const directory = configDir();
			writeFileSync(join(directory, "file"), "");
			const failure = yield* withSet(join(directory, "file"), (set) =>
				set.current(),
			).pipe(Effect.flip);
			expect(failure).toMatchObject({ _tag: "WsRpcError" });
			expect(failure.message).toMatch(/^Cannot load category set: /);
		}),
	);

	it.effect("reports a failed save and keeps the published set", () =>
		Effect.gen(function* () {
			const directory = configDir();
			const result = yield* withSet(directory, (set) =>
				Effect.gen(function* () {
					chmodSync(join(directory, "surfacing"), 0o500);
					const failure = yield* set
						.replace(1, { categories: BUILTIN_CATEGORIES })
						.pipe(Effect.flip);
					return { failure, current: yield* set.current() };
				}),
			);
			expect(result.failure).toMatchObject({ _tag: "WsRpcError" });
			expect(result.failure.message).toMatch(/^Cannot save category set: /);
			expect(result.current.version).toBe(1);
		}),
	);
});
