import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = process.cwd();
const SRC_ROOT = join(REPO_ROOT, "src");

// The owner of provider_state's key formats and their writes.
const PROVIDER_STATE = "src/lib/persistence/effect/provider-state-effect.ts";
// Raw writes allowed elsewhere: OpenCode's native id map (its one key's only
// writer) and whole-session cascades in migrations.
const ALLOWED = new Set([
	PROVIDER_STATE,
	"src/lib/domain/daemon/Services/opencode-session-ids.ts",
	"src/lib/persistence/effect/migrations.ts",
]);

const WRITE =
	/(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+provider_state\b/gi;

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return /\.(?:ts|svelte)$/.test(path) ? [path] : [];
	});
}

describe("provider_state writers", () => {
	it("keeps raw provider_state writes inside their owners", () => {
		const outside = sourceFiles(SRC_ROOT)
			.map((file) => ({ file, path: relative(REPO_ROOT, file) }))
			.filter(({ path }) => !ALLOWED.has(path))
			.flatMap(({ file, path }) =>
				[...readFileSync(file, "utf8").matchAll(WRITE)].map((match) => ({
					path,
					source: match[0],
				})),
			);
		expect(
			outside,
			`Write provider_state through ${PROVIDER_STATE}, so each key keeps one writer.`,
		).toEqual([]);
		expect(
			readFileSync(join(REPO_ROOT, PROVIDER_STATE), "utf8").match(WRITE)
				?.length ?? 0,
		).toBeGreaterThan(0);
	});

	it("names each saveUpdates caller, one per set of keys", () => {
		const callers = sourceFiles(SRC_ROOT)
			.filter((file) => /\.saveUpdates\(/.test(readFileSync(file, "utf8")))
			.map((file) => relative(REPO_ROOT, file))
			.sort();
		expect(callers).toEqual([
			// Delegates to the project's own state.
			"src/lib/domain/daemon/Layers/provider-adapters-layer.ts",
			// claude.forkSource and claude.freshStart.
			"src/lib/domain/project-services/Services/session-command.ts",
			// The turn-result keys, on the terminal that ends the run.
			"src/lib/persistence/effect/projectors-effect.ts",
			PROVIDER_STATE,
			// The fork digests.
			"src/lib/provider/runner/runner-fork-digest.ts",
		]);
	});
});
