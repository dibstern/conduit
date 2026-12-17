import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = process.cwd();
const SRC_ROOT = join(REPO_ROOT, "src");

// Session Launch owns a launch's phase: only it records a reservation or a ready launch.
const SESSION_LAUNCH =
	"src/lib/domain/project-services/Services/session-launch.ts";

// An event literal handed to an append: `type: "session.launch_…"` or `canonicalEvent("session.launch_…"`.
const LAUNCH_APPEND = /(?:\btype:\s*|canonicalEvent\(\s*)["']session\.launch_/g;

function productionSourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) return productionSourceFiles(path);
		return path.endsWith(".ts") || path.endsWith(".svelte") ? [path] : [];
	});
}

describe("session launch events", () => {
	it("are appended only by Session Launch", () => {
		const outside = productionSourceFiles(SRC_ROOT)
			.map((file) => ({ file, path: relative(REPO_ROOT, file) }))
			.filter(({ path }) => path !== SESSION_LAUNCH)
			.flatMap(({ file, path }) =>
				readFileSync(file, "utf8")
					.split("\n")
					.flatMap((line, index) =>
						new RegExp(LAUNCH_APPEND.source).test(line)
							? [{ path, line: index + 1, source: line.trim() }]
							: [],
					),
			);

		expect(
			outside,
			`A launch is preparing until session.launch_ready lands, and every reader derives the phase from that one rule. An append outside ${SESSION_LAUNCH} can mark a launch ready, or reserved, without the launch that owns it: compose the write through launch(plan) instead.`,
		).toEqual([]);
	});

	it("keeps Session Launch honest: its appends are still there to confine", () => {
		// Without this, moving the append elsewhere under a new spelling would pass vacuously.
		const source = readFileSync(join(REPO_ROOT, SESSION_LAUNCH), "utf8");
		// A local launch's ready mark, then a new worktree's reservation and ready mark.
		expect(source.match(LAUNCH_APPEND)).toEqual(
			Array(3).fill('canonicalEvent("session.launch_'),
		);
	});
});
