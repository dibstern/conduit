import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = process.cwd();
const SRC_ROOT = join(REPO_ROOT, "src");

// The single writer of sessions.version (conduit-test-5dwwx.21).
const OWNER = "src/lib/persistence/effect/session-version.ts";
// Migrations are frozen and run against their own era's schema, before the
// commit seam exists.
const isMigration = (path: string) =>
	path.startsWith("src/lib/persistence/migrations/") ||
	path === "src/lib/persistence/effect/migrations.ts";

// `version =` after `UPDATE sessions SET` and before the next `;`, or an
// INSERT into sessions that names the column. seen_version and
// last_turn_end_version are other columns and do not match.
const SESSION_VERSION_WRITE =
	/UPDATE\s+sessions\s+SET\b(?:(?!;)[\s\S]){0,600}?(?<![\w.])version\s*=(?!=)|INSERT\s+(?:OR\s+\w+\s+)?INTO\s+sessions\s*\([^)]*(?<![\w.])version\b/gi;

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return /\.(?:ts|svelte)$/.test(path) ? [path] : [];
	});
}

describe("sessions.version single writer", () => {
	it("confines sessions.version writes to stampSessionVersions", () => {
		const outside = sourceFiles(SRC_ROOT)
			.map((file) => ({ file, path: relative(REPO_ROOT, file) }))
			.filter(({ path }) => path !== OWNER && !isMigration(path))
			.flatMap(({ file, path }) =>
				[...readFileSync(file, "utf8").matchAll(SESSION_VERSION_WRITE)].map(
					(match) => ({ path, source: match[0] }),
				),
			);

		const rule = `sessions.version is the read-model clock a subscription watches. Write it only through stampSessionVersions (${OWNER}): a commit-seam stamp body returns the session ids it touched and the seam stamps them; a projector calls it with ctx.version.`;

		expect(outside, rule).toEqual([]);
	});

	it("keeps the writer honest: the owner still writes sessions.version", () => {
		const owner = readFileSync(join(REPO_ROOT, OWNER), "utf8");
		expect(owner.match(SESSION_VERSION_WRITE)?.length ?? 0).toBe(1);
	});
});
