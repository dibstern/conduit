import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = process.cwd();
const SRC_ROOT = join(REPO_ROOT, "src");
const COMMIT_SEAM = "src/lib/persistence/effect/commit-and-signal.ts";
const PROJECTION_RUNNER =
	"src/lib/persistence/effect/projection-runner-effect.ts";
const ADR =
	"docs/adr/0016-the-commit-seam-is-the-only-runtime-sidebar-writer.md";

const rules = [
	{
		name: "sidebar-row writers",
		pattern:
			/\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+session_sidebar\b/gi,
		owners: [
			// The seam's private content refresh and overlay writes.
			"src/lib/persistence/effect/sidebar-projection.ts",
			// Event projection or recovery retains each removed descendant's cleared row and owner.
			"src/lib/persistence/effect/projectors-effect.ts",
		],
		allowlist: [
			// Schema migrations at store open.
			"src/lib/persistence/effect/migrations.ts",
		],
	},
	{
		// SQL built at runtime names its table in a string the writer pattern cannot see.
		name: "sidebar table names in built SQL",
		pattern: /["'`]session_sidebar["'`]/g,
		owners: [],
		allowlist: [
			// Store-open provenance stamp, before any consumer can obtain the store.
			"src/lib/domain/persistence/Services/persistence-service.ts",
			// Schema migrations at store open.
			"src/lib/persistence/effect/migrations.ts",
			// Per-project store import, before its project is registered.
			"src/lib/persistence/migrations/daemon-store-import.ts",
			// Offline replay-parity check over a temporary copy.
			"src/lib/persistence/replay-parity.ts",
		],
	},
	{
		name: "sidebar write callers",
		pattern: /\b(?:refreshSidebar|overlaySidebar)\s*\(/g,
		owners: [COMMIT_SEAM, PROJECTION_RUNNER],
		allowlist: [
			// Schema migrations at store open.
			"src/lib/persistence/effect/migrations.ts",
			// One-time lineage import.
			"src/lib/persistence/migrations/fork-lineage-import.ts",
		],
	},
	{
		name: "advance builders",
		pattern: /\.publishAdvance\s*\(|\bOmit<\s*ReadModelAdvance\b/g,
		owners: [COMMIT_SEAM, PROJECTION_RUNNER],
		allowlist: [],
	},
	{
		name: "DaemonSessionsChanged publishers",
		pattern:
			/\bDaemonSessionsChanged\s*\(|_tag:\s*["']DaemonSessionsChanged["']/g,
		owners: [
			// The session-activity bridge follows committed advances.
			"src/lib/domain/daemon/Services/session-activity.ts",
			// Account state is decorated onto sessions at read time.
			"src/lib/domain/daemon/Services/instance-manager-service.ts",
		],
		allowlist: [],
	},
];

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return /\.(?:ts|svelte|sql)$/.test(path) ? [path] : [];
	});
}

function scan(pattern: RegExp) {
	return sourceFiles(SRC_ROOT).flatMap((file) => {
		const source = readFileSync(file, "utf8");
		return [...source.matchAll(pattern)].map((match) => ({
			path: relative(REPO_ROOT, file),
			line: source.slice(0, match.index).split("\n").length,
			source: match[0],
		}));
	});
}

describe("sidebar commit seam", () => {
	for (const { name, pattern, owners, allowlist } of rules) {
		const allowed = [...owners, ...allowlist];
		const rule = `${name} belong only to ${allowed.join(", ")}.

Use the commit seam (${COMMIT_SEAM}): inside a write body call stamp for durable session content or overlay for a Sidebar Overlay; event commits go through project. The seam refreshes or overlays rows at the write's version, derives the advance's tags from what moved, and publishes after COMMIT. Search freshness comes from the session-activity bridge following advances, never a hand publish.

See ${ADR}.`;

		it(`confines ${name} to their owners and offline allowlist`, () => {
			const outside = scan(pattern).filter(
				({ path }) => !allowed.includes(path),
			);
			expect(outside, rule).toEqual([]);
		});

		it(`keeps ${name} owners and allowlist honest`, () => {
			const matches = scan(pattern);
			for (const path of allowed) {
				expect(
					matches.filter((match) => match.path === path).length,
					`${path} must still match. ${rule}`,
				).toBeGreaterThan(0);
			}
		});
	}
});
