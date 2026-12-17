import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// conduit-test-cjak5.9: launch progress is a Sidebar Overlay keyed by session id.
// The tracker keyed by a browser-chosen launch id, its subscription RPC and the
// browser store that followed it stay deleted.

function sources(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const file = join(directory, entry.name);
		if (entry.isDirectory()) return sources(file);
		return /\.(ts|svelte)$/.test(file) ? [file] : [];
	});
}

const retired =
	/\b(LaunchProgressTracker\w*|SubscribeLaunchProgress|LaunchProgressSchema|LaunchProgress|watchLaunchProgress|launchProgress|launchId)\b/g;

describe("the launch progress tracker stays deleted (conduit-test-cjak5.9)", () => {
	it.each([
		"src/lib/domain/daemon/Services/launch-progress.ts",
		"src/lib/contracts/launch-progress.ts",
		"src/lib/frontend/stores/launch-progress.svelte.ts",
		"test/unit/daemon/worktree-launch-progress.test.ts",
		"test/unit/stores/launch-progress-feed.test.ts",
	])("has no %s", (file) => {
		expect(existsSync(file)).toBe(false);
	});

	it("names no tracker, subscription, store or launch id in src or acceptance", () => {
		expect(
			[...sources("src/lib"), ...sources("acceptance/src")].flatMap((file) =>
				[...readFileSync(file, "utf8").matchAll(retired)].map(
					([name]) => `${file}: ${name}`,
				),
			),
		).toEqual([]);
	});
});
