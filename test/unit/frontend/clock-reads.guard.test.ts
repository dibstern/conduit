// conduit-test-819ve.36 guard (ADR-0018): the clock store is the browser's only "now" for
// comparisons with a stored (server) time. Failure modes: a component keeps its own interval
// or Date.now() snapshot and drifts from the server by the browser's clock skew; a default
// `now = Date.now()` prop or `new Date()` slips back in; the scan stops matching and passes
// vacuously. Every file below compares browser time with browser time, or only polls.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(process.cwd(), "src/lib/frontend");
const owner = "stores/clock.svelte.ts";
const browserOnly = [
	"components/browser/BrowserPlayer.svelte",
	"components/browser/BrowserView.svelte",
	"components/debug/DebugPanel.svelte",
	"components/overlays/CodexAuthSettings.svelte",
	"components/overlays/ConnectRain.svelte",
	"components/overlays/CursorAuthSettings.svelte",
	"components/overlays/ServerAccessSettings.svelte",
	"components/session/SessionList.svelte",
	"stores/project.svelte.ts",
	"stores/router.svelte.ts",
	"stores/saved-shell.ts",
	"stores/saved-transcripts.ts",
	"stores/ws-debug.svelte.ts",
	"stores/ws-send.svelte.ts",
	"transport/connection-status.svelte.ts",
	"transport/session-subscription.svelte.ts",
	"transport/worker-pool.svelte.ts",
	"utils/format.ts",
	"utils/session-prewarm.ts",
];

const readsNow = /\bDate\.now\(\)|\bsetInterval\(|\bnew Date\(\)/;

const sourceFiles = (path: string): string[] =>
	readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
		const file = join(path, entry.name);
		if (entry.isDirectory())
			return entry.name === "stories" || entry.name === "__fixtures__"
				? []
				: sourceFiles(file);
		return /\.(ts|svelte)$/.test(file) && !/\.stories\./.test(file)
			? [relative(root, file)]
			: [];
	});

describe("the clock store owns the browser's now", () => {
	it("finds the clock store and the browser-only readers, nothing else", () => {
		const readers = sourceFiles(root).filter((file) =>
			readsNow.test(readFileSync(join(root, file), "utf8")),
		);
		expect(readers.sort()).toEqual([...browserOnly, owner].sort());
	});
});
