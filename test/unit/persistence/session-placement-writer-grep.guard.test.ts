import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { placementWrites } from "./session-placement-writes.js";

const REPO_ROOT = process.cwd();
const SRC_ROOT = join(REPO_ROOT, "src");

// The projector owns event-to-containment and event-to-lineage placement.
const SESSION_HANDLERS = "src/lib/persistence/projectors/session-handlers.ts";
// Migrations own schema changes and one-time placement upgrades.
const MIGRATIONS = "src/lib/persistence/migrations/";

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const file = join(dir, entry);
		if (statSync(file).isDirectory()) return sourceFiles(file);
		return /\.(?:ts|svelte|sql)$/.test(file) ? [file] : [];
	});
}

describe("session placement writers", () => {
	it.each([
		"parent_id",
		"forked_from",
	])("confines sessions.%s writes to the placement owner", (column) => {
		const outside = sourceFiles(SRC_ROOT)
			.map((file) => ({ file, path: relative(REPO_ROOT, file) }))
			.filter(
				({ path }) => path !== SESSION_HANDLERS && !path.startsWith(MIGRATIONS),
			)
			.flatMap(({ file, path }) =>
				placementWrites(readFileSync(file, "utf8"), column).map((match) => ({
					path,
					source: match[0],
				})),
			);

		expect(
			outside,
			"Placement belongs to session-handlers.ts (ADR-0007).",
		).toEqual([]);
	});

	it.each([
		"parent_id",
		"forked_from",
	])("keeps the owner honest: session-handlers.ts writes %s", (column) => {
		const writer = readFileSync(join(REPO_ROOT, SESSION_HANDLERS), "utf8");
		expect(placementWrites(writer, column).length).toBeGreaterThan(0);
	});

	it("inserts session rows only from the session projector", () => {
		const inserts = sourceFiles(SRC_ROOT)
			.map((file) => ({ file, path: relative(REPO_ROOT, file) }))
			.filter(
				({ path }) => path !== SESSION_HANDLERS && !path.startsWith(MIGRATIONS),
			)
			.flatMap(({ file, path }) =>
				[
					...readFileSync(file, "utf8").matchAll(
						/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+sessions\b/gi,
					),
				].map((match) => ({ path, source: match[0] })),
			);

		expect(
			inserts,
			"Append a session.created; the session projector builds the row.",
		).toEqual([]);
	});
});
