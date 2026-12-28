import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = process.cwd();
const FRONTEND = join(REPO_ROOT, "src/lib/frontend");

/** Every .ts/.svelte file under a directory, as repo-relative paths. */
function sourceFiles(dir: string): readonly string[] {
	const found: string[] = [];
	const walk = (current: string) => {
		for (const entry of readdirSync(current)) {
			const full = join(current, entry);
			if (statSync(full).isDirectory()) {
				walk(full);
				continue;
			}
			if (entry.endsWith(".ts") || entry.endsWith(".svelte"))
				found.push(relative(REPO_ROOT, full));
		}
	};
	walk(dir);
	return found;
}

/** Repo-relative paths whose contents match, with the matching line. */
function matches(files: readonly string[], pattern: RegExp): readonly string[] {
	const hits: string[] = [];
	for (const file of files) {
		for (const line of readFileSync(join(REPO_ROOT, file), "utf8").split(
			"\n",
		)) {
			if (pattern.test(line)) hits.push(`${file}: ${line.trim()}`);
		}
	}
	return hits;
}

describe("the legacy badge path is unreachable", () => {
	const frontendFiles = sourceFiles(FRONTEND);

	it("has no notification reducer module left to import", () => {
		expect(
			existsSync(join(FRONTEND, "stores/notification-reducer.svelte.ts")),
		).toBe(false);
		expect(matches(frontendFiles, /notification-reducer/)).toEqual([]);
	});

	it("keeps no client-local record of which sessions were viewed", () => {
		// `read_at` lives in one place: a column on the session row the
		// server compares for us. A second copy in the browser is the drift.
		expect(
			matches(
				frontendFiles,
				/viewedSessions|sessionsViewed|lastViewedAt|markViewed|notifState/,
			),
		).toEqual([]);
	});

	it("never sends or acts on a session_viewed notification", () => {
		// Viewing is an RPC with a read-model write behind it, not a broadcast:
		// the row comes back with its badge already cleared, for every client.
		expect(matches(frontendFiles, /session_viewed/)).toEqual([]);
	});

	it("draws the sidebar dot from nothing but the server's row", () => {
		const store = readFileSync(
			join(FRONTEND, "stores/session.svelte.ts"),
			"utf8",
		);
		const indicator = store.slice(
			store.indexOf("export function getSessionIndicator"),
			store.indexOf("export function getAttentionSessions"),
		);
		// It reads the one session lookup, which starts at the server's row.
		expect(indicator).toContain("findSession(sessionId)");
		const lookup = store
			.slice(store.indexOf("function knownRow("))
			.split("\n}")[0];
		expect(lookup).toContain("machineFor(ref)?.onlineRow(ref.id)");
		expect(lookup).toContain("serverSessions.get(id)");
		expect(indicator).toMatch(/pendingQuestionCount|pendingPermissionCount/);
		expect(indicator).toContain("unread");
	});
});
