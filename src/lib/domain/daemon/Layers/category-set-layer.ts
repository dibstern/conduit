import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Layer, Schema } from "effect";
import {
	BUILTIN_CATEGORIES,
	type Category,
	type CategorySetContents,
	CategorySetContentsSchema,
	CategorySetRejected,
	CategorySetSchema,
	type CategorySet as CategorySetSnapshot,
	categoryCriteriaKey,
	categoryIdFromLabel,
	DEFAULT_CATEGORY_SET,
} from "../../../contracts/category-set.js";
import { WsRpcError } from "../../../contracts/ws-rpc.js";
import { CategorySet } from "../Services/category-set.js";

const persistedCategorySetSchema = Schema.Struct({
	...CategorySetSchema.fields,
	criteriaVersions: Schema.Record(
		Schema.String,
		Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	).pipe(Schema.withDecodingDefaultType(Effect.sync(() => ({})))),
});

type PersistedCategorySet = typeof persistedCategorySetSchema.Type;

const invalidSet = (message: string, currentVersion: number) =>
	new CategorySetRejected({ reason: "invalid_set", message, currentVersion });

const builtinProblem = (category: Category, builtin: Category) =>
	category.origin === "builtin" &&
	category.label === builtin.label &&
	category.glyph === builtin.glyph &&
	category.colour === builtin.colour
		? undefined
		: `Built-in identity and presentation are immutable: ${category.id}`;

const customProblem = (category: Category, previous: CategorySetSnapshot) => {
	if (category.origin !== "custom" || category.retired)
		return "Custom categories must be active and have custom origin";
	const existing = previous.categories.some(({ id }) => id === category.id);
	return existing || category.id === categoryIdFromLabel(category.label)
		? undefined
		: `New category id must be derived from its label: ${category.id}`;
};

export function validateCategories(
	next: CategorySetSnapshot["categories"],
	previous: CategorySetSnapshot,
) {
	const ids = new Set<string>();
	for (const category of next) {
		const builtin = BUILTIN_CATEGORIES.find(({ id }) => id === category.id);
		const problem = ids.has(category.id)
			? `Duplicate category id: ${category.id}`
			: category.id === "routine"
				? "Routine is implicit and cannot be edited"
				: builtin
					? builtinProblem(category, builtin)
					: customProblem(category, previous);
		if (problem !== undefined) throw invalidSet(problem, previous.version);
		ids.add(category.id);
	}
	const deleted = BUILTIN_CATEGORIES.find(({ id }) => !ids.has(id));
	if (deleted)
		throw invalidSet(
			`Built-in category cannot be deleted: ${deleted.id}`,
			previous.version,
		);
	if (next.filter((category) => !category.retired).length > 20)
		throw invalidSet("At most 20 categories may be active", previous.version);
}

const writeAtomically = (filename: string, snapshot: PersistedCategorySet) => {
	mkdirSync(dirname(filename), { recursive: true });
	const temporary = `${filename}.tmp-${randomUUID()}`;
	try {
		writeFileSync(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, {
			encoding: "utf8",
			flag: "wx",
		});
		renameSync(temporary, filename);
	} finally {
		rmSync(temporary, { force: true });
	}
};

/** The persisted set, with its version recorded under its criteria. Throws what reading or validating threw. */
const readPersisted = (filename: string): PersistedCategorySet => {
	const loaded = Schema.decodeUnknownSync(
		Schema.fromJsonString(persistedCategorySetSchema),
	)(readFileSync(filename, "utf8"));
	// Persisted custom labels may have changed since their ids were created.
	validateCategories(loaded.categories, loaded);
	const key = categoryCriteriaKey(loaded);
	return {
		...loaded,
		criteriaVersions: {
			...loaded.criteriaVersions,
			[key]: [
				...new Set([...(loaded.criteriaVersions[key] ?? []), loaded.version]),
			],
		},
	};
};

/** Moves an unreadable file aside under the first free `.corrupt-<time>` name, and returns that name. */
const quarantineFile = (filename: string) => {
	let timestamp = Date.now();
	while (existsSync(`${filename}.corrupt-${timestamp}`)) timestamp++;
	const quarantine = `${filename}.corrupt-${timestamp}`;
	renameSync(filename, quarantine);
	return quarantine;
};

const isMissingFile = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "ENOENT";

/** The persisted set, or the shipped defaults written in place of a missing or quarantined file. */
const loadCategorySet = (
	filename: string,
): {
	snapshot: PersistedCategorySet;
	quarantine?: string;
	loadError?: unknown;
} => {
	try {
		return { snapshot: readPersisted(filename) };
	} catch (error) {
		const quarantine = isMissingFile(error)
			? undefined
			: quarantineFile(filename);
		const snapshot = {
			...structuredClone(DEFAULT_CATEGORY_SET),
			criteriaVersions: {
				[categoryCriteriaKey(DEFAULT_CATEGORY_SET)]: [
					DEFAULT_CATEGORY_SET.version,
				],
			},
		};
		writeAtomically(filename, snapshot);
		return quarantine === undefined
			? { snapshot }
			: { snapshot, quarantine, loadError: error };
	}
};

/** The replacement's categories once decoded and valid at the next version. */
const acceptedCategories = (
	snapshot: CategorySetSnapshot,
	nextSet: CategorySetContents,
) => {
	try {
		const { categories } = Schema.decodeUnknownSync(CategorySetContentsSchema)(
			nextSet,
		);
		validateCategories(categories, snapshot);
		if (snapshot.version >= Number.MAX_SAFE_INTEGER)
			throw invalidSet("Category set version is exhausted", snapshot.version);
		return categories;
	} catch (error) {
		if (error instanceof CategorySetRejected) throw error;
		throw invalidSet(String(error), snapshot.version);
	}
};

export const CategorySetLive = (configDir: string) =>
	Layer.effect(
		CategorySet,
		Effect.gen(function* () {
			const filename = join(configDir, "surfacing", "categories.json");
			const loaded = yield* Effect.try({
				try: () => loadCategorySet(filename),
				catch: (error) =>
					new WsRpcError({
						message: `Cannot load category set: ${String(error)}`,
					}),
			});
			let snapshot = loaded.snapshot;
			if (loaded.quarantine)
				yield* Effect.logWarning(
					"Quarantined unreadable category set; using shipped defaults",
					{
						filename,
						quarantine: loaded.quarantine,
						error: String(loaded.loadError),
					},
				);
			return {
				current: () =>
					Effect.sync(() =>
						structuredClone({
							version: snapshot.version,
							categories: snapshot.categories,
						}),
					),
				criteriaAtVersion: (version) =>
					Effect.sync(
						() =>
							Object.entries(snapshot.criteriaVersions).find(([, versions]) =>
								versions.includes(version),
							)?.[0],
					),
				replace: (expectedVersion, nextSet) =>
					Effect.try({
						try: () => {
							if (expectedVersion !== snapshot.version)
								throw new CategorySetRejected({
									reason: "stale_version",
									message: "Categories changed elsewhere.",
									currentVersion: snapshot.version,
								});
							const next = {
								version: snapshot.version + 1,
								categories: acceptedCategories(snapshot, nextSet),
							};
							const key = categoryCriteriaKey(next);
							const persisted = {
								...next,
								criteriaVersions: {
									...snapshot.criteriaVersions,
									[key]: [
										...(snapshot.criteriaVersions[key] ?? []),
										next.version,
									],
								},
							};
							// Synchronous IO keeps check, rename, and publication in one transaction.
							writeAtomically(filename, persisted);
							snapshot = persisted;
							return structuredClone(next);
						},
						catch: (error) =>
							error instanceof CategorySetRejected
								? error
								: new WsRpcError({
										message: `Cannot save category set: ${String(error)}`,
									}),
					}),
			};
		}),
	);
