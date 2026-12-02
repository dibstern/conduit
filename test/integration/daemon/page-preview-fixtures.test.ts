// html_preview fixture harness (conduit-test-1h0n3.11). Each fixture is a page
// run through preparePage and previewPage in the real pinned browser, which
// installs once through conduit's installer into
// node_modules/.cache/conduit-page-browser. Writes every fixture's tiles,
// report.json and page.html to test-results/page-preview-fixtures/<fixture>/,
// with an index.html over them all.
//
// Ways the preview could fail, which the fixtures check:
// - a clean page reports a problem, or misses its second appearance
// - an uncaught error goes unreported, or names a line other than the author's
// - a fetch the route's CSP blocks reaches the network, or goes unreported
// - a request to a private address leaves the machine, or its refusal is unnamed
// - a missing local image is reported twice: by prepare and as the browser's 404
// - viewport height units resolve against anything but the 800 px preview viewport
// - tiles exceed 1200 px, the asked width or 1x, or go past 4 per appearance
//   and 8 per call, or a page taller than the capture is not marked cut
// - settling waits past its budget on an animation that has not finished
//
// Adding a fixture: one entry in FIXTURES with its page and what to expect.
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option, Stream } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
	PageAppearance,
	PageCheckReport,
} from "../../../src/lib/contracts/page.js";
import {
	PAGE_DESKTOP_COLUMN_PX,
	PAGE_PHONE_COLUMN_WIDTHS_PX,
	PAGE_PREVIEW_VIEWPORT_HEIGHT_PX,
	PAGE_SCREENSHOT_MAX_TILES_PER_APPEARANCE,
	PAGE_SCREENSHOT_MAX_TILES_PER_CALL,
	PAGE_SCREENSHOT_TILE_MAX_HEIGHT_PX,
	PAGE_SETTLE_BUDGET_MS,
} from "../../../src/lib/contracts/page-constants.js";
import { makePageBrowserInstallLive } from "../../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import { makePageBrowserLive } from "../../../src/lib/domain/daemon/Layers/page-browser-layer.js";
import {
	DaemonConfigRefLive,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { PageBrowser } from "../../../src/lib/domain/daemon/Services/page-browser.js";
import { PageBrowserInstall } from "../../../src/lib/domain/daemon/Services/page-browser-install.js";
import { preparePage } from "../../../src/lib/page-tool/prepare-page.js";
import { previewPage } from "../../../src/lib/page-tool/preview-page.js";

const RESULTS = join(process.cwd(), "test-results", "page-preview-fixtures");
const CACHE = join(
	process.cwd(),
	"node_modules",
	".cache",
	"conduit-page-browser",
);

interface Preview {
	readonly check: PageCheckReport;
	readonly screenshots: Partial<Record<"light" | "dark", readonly Buffer[]>>;
}

interface Fixture {
	readonly name: string;
	readonly about: string;
	readonly html: string;
	readonly width?: number;
	readonly appearance?: PageAppearance;
	readonly expect: (preview: Preview) => void;
}

const loadsOf = ({ check }: Preview) =>
	[check.loads.light, check.loads.dark].filter((load) => load !== undefined);

const expectNoProblems = (preview: Preview) => {
	expect(preview.check.missingImages.entries).toEqual([]);
	expect(preview.check.layoutFindings.entries).toEqual([]);
	for (const load of loadsOf(preview)) {
		expect(load.consoleMessages.entries).toEqual([]);
		expect(load.uncaughtErrors.entries).toEqual([]);
		expect(load.failedRequests.entries).toEqual([]);
		expect(load.cut).toBe(false);
		expect(load.settle.map(({ stage, timedOut }) => [stage, timedOut])).toEqual(
			[
				["load", false],
				["fonts", false],
				["network-quiet", false],
				["animations", false],
				["frames", false],
			],
		);
	}
};

const lineOf = (html: string, text: string) =>
	html.split("\n").findIndex((line) => line.includes(text)) + 1;

const BROKEN_SCRIPT = `<h1>Release rows</h1>
<ul id="rows"></ul>
<script>
const data = null;
document.getElementById("rows").innerHTML = data.rows.map((row) => "<li>" + row + "</li>").join("");
</script>`;

const FIXTURES: readonly Fixture[] = [
	{
		name: "clean",
		about: "A themed page with nothing wrong, in both appearances",
		html: `<style>
.card { padding: 16px; border: 1px solid var(--color-border); border-radius: 8px }
@media (prefers-color-scheme: dark) { h1 { color: #9ecbff } }
</style>
<div class="card"><h1>Deploy summary</h1><p>3 services, all healthy.</p></div>`,
		expect: (preview) => {
			expectNoProblems(preview);
			expect(Object.keys(preview.check.loads)).toEqual(["light", "dark"]);
			expect(preview.screenshots.light).toHaveLength(1);
			expect(preview.screenshots.dark).toHaveLength(1);
		},
	},
	{
		name: "broken-script",
		about: "A script that throws reports the error at the author's line",
		html: BROKEN_SCRIPT,
		appearance: "light",
		expect: ({ check }) => {
			const errors = check.loads.light?.uncaughtErrors.entries ?? [];
			expect(errors).toHaveLength(1);
			expect(errors[0]?.message).toContain("Cannot read properties of null");
			expect(errors[0]?.line).toBe(lineOf(BROKEN_SCRIPT, "data.rows"));
			expect(errors[0]?.stack).toContain("page.html:");
			expect(errors[0]?.stack).not.toContain("conduit-page.localhost");
		},
	},
	{
		name: "blocked-fetch",
		about: "A fetch is blocked by the route's connect-src 'none' and named",
		html: `<p id="out">Loading…</p>
<script>
fetch("https://example.com/data.json").catch(() => { document.getElementById("out").textContent = "Offline"; });
</script>`,
		appearance: "light",
		expect: ({ check }) => {
			expect(check.loads.light?.failedRequests.entries).toEqual([
				{
					url: "https://example.com/data.json",
					reason: "blocked by the page's Content Security Policy (connect-src)",
				},
			]);
		},
	},
	{
		name: "private-address",
		about: "An image on a private address is refused by the public-only proxy",
		html: `<p>Internal chart</p><img src="https://10.0.0.1/chart.png" alt="chart" width="200" height="100">`,
		appearance: "light",
		expect: ({ check }) => {
			const failed = check.loads.light?.failedRequests.entries ?? [];
			expect(failed).toHaveLength(1);
			expect(failed[0]?.url).toBe("https://10.0.0.1/chart.png");
			expect(failed[0]?.reason).toMatch(
				/^refused by conduit's public-only network policy: a private address/,
			);
		},
	},
	{
		name: "missing-image",
		about: "A local image that is not there is reported once, by prepare",
		html: `<p>Before</p><img src="./missing.png" alt="missing chart"><p>After</p>`,
		appearance: "light",
		expect: ({ check }) => {
			expect(check.missingImages.entries).toEqual([
				{ reference: "./missing.png", reason: "not-found" },
			]);
			expect(check.loads.light?.failedRequests.entries).toEqual([]);
		},
	},
	{
		name: "vh-page",
		about: "100vh resolves against the 800 px preview viewport and is flagged",
		html: `<div style="height: 100vh; display: grid; place-items: center; background: linear-gradient(#6aa0ff, #b36aff)">Hero</div>`,
		width: PAGE_PHONE_COLUMN_WIDTHS_PX[2],
		appearance: "light",
		expect: ({ check, screenshots }) => {
			expect(check.layoutFindings.entries.map(({ kind }) => kind)).toEqual([
				"vh",
			]);
			expect(check.loads.light?.contentHeight).toBe(
				PAGE_PREVIEW_VIEWPORT_HEIGHT_PX,
			);
			expect(screenshots.light?.map(pngSize)).toEqual([
				{
					width: PAGE_PHONE_COLUMN_WIDTHS_PX[2],
					height: PAGE_PREVIEW_VIEWPORT_HEIGHT_PX,
				},
			]);
		},
	},
	{
		name: "tall-page",
		about: "A 6000 px page is cut at 4 tiles per appearance, 8 per call",
		html: `<style>
div { height: 600px; display: grid; place-items: center; font-size: 48px }
div:nth-child(odd) { background: #dde7ff } div:nth-child(even) { background: #ffe3d6; color: #222 }
</style>
${Array.from({ length: 10 }, (_, index) => `<div>${index * 600} px</div>`).join("\n")}`,
		expect: ({ check, screenshots }) => {
			const captured =
				PAGE_SCREENSHOT_MAX_TILES_PER_APPEARANCE *
				PAGE_SCREENSHOT_TILE_MAX_HEIGHT_PX;
			for (const load of [check.loads.light, check.loads.dark]) {
				expect(load).toMatchObject({
					contentHeight: 6000,
					capturedHeight: captured,
					cut: true,
				});
			}
			const tiles = [...(screenshots.light ?? []), ...(screenshots.dark ?? [])];
			expect(tiles).toHaveLength(PAGE_SCREENSHOT_MAX_TILES_PER_CALL);
			for (const tile of tiles)
				expect(pngSize(tile)).toEqual({
					width: PAGE_DESKTOP_COLUMN_PX,
					height: PAGE_SCREENSHOT_TILE_MAX_HEIGHT_PX,
				});
		},
	},
	{
		name: "slow-animation",
		about: "A 60 s finite animation stops settling at the settle budget",
		html: `<style>
@keyframes grow { from { width: 0 } to { width: 100% } }
.bar { height: 24px; background: #6aa0ff; animation: grow 60s linear }
</style>
<p>Progress</p><div class="bar"></div>`,
		appearance: "light",
		expect: ({ check, screenshots }) => {
			const settle = check.loads.light?.settle ?? [];
			expect(settle.at(-1)).toMatchObject({
				stage: "animations",
				timedOut: true,
			});
			const waited = settle.reduce((sum, { ms }) => sum + ms, 0);
			expect(waited).toBeGreaterThanOrEqual(PAGE_SETTLE_BUDGET_MS - 100);
			expect(waited).toBeLessThan(PAGE_SETTLE_BUDGET_MS + 1_000);
			expect(screenshots.light).toHaveLength(1);
		},
	},
];

/** Width and height from a PNG's IHDR chunk. */
function pngSize(png: Buffer) {
	return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

const installLayer = (configDir: string, pageBrowserPath?: string) =>
	makePageBrowserInstallLive(configDir).pipe(
		Layer.provide(
			DaemonConfigRefLive(
				makeDaemonConfigFromOptions(
					pageBrowserPath === undefined ? {} : { pageBrowserPath },
				),
			),
		),
	);

let executable = "";
let root = "";
const index: Array<{ readonly fixture: Fixture; readonly preview: Preview }> =
	[];

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	const status = await Effect.runPromise(
		Effect.gen(function* () {
			const install = yield* PageBrowserInstall;
			yield* install.followSettings;
			return yield* install.changes.pipe(
				Stream.filter(
					(status) => status.state === "ready" || status.state === "failed",
				),
				Stream.runHead,
			);
		}).pipe(Effect.provide(installLayer(CACHE))),
	);
	if (Option.isNone(status) || status.value.state !== "ready")
		throw new Error(
			`the pinned page browser did not install: ${JSON.stringify(status)}`,
		);
	executable = status.value.executable;
	root = await mkdtemp(join(tmpdir(), "page-preview-fixtures-"));
	await rm(RESULTS, { recursive: true, force: true });
}, 900_000);

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(join(RESULTS, "index.html"), indexPage());
});

const runFixture = (fixture: Fixture) =>
	Effect.gen(function* () {
		const browser = yield* PageBrowser;
		const prepared = yield* preparePage(fixture.html, {
			workingDirectory: root,
			effectiveFolders: [root],
		});
		return yield* previewPage(
			browser,
			prepared,
			fixture.width ?? PAGE_DESKTOP_COLUMN_PX,
			fixture.appearance ?? "both",
		);
	}).pipe(
		Effect.provide(
			makePageBrowserLive(join(root, fixture.name)).pipe(
				Layer.provide(installLayer(join(root, fixture.name), executable)),
			),
		),
	);

const save = (fixture: Fixture, result: Preview) => {
	const dir = join(RESULTS, fixture.name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "page.html"), fixture.html);
	writeFileSync(
		join(dir, "report.json"),
		`${JSON.stringify(result.check, null, "\t")}\n`,
	);
	for (const appearance of ["light", "dark"] as const)
		result.screenshots[appearance]?.forEach((png, tile) => {
			writeFileSync(join(dir, `${appearance}-${tile + 1}.png`), png);
		});
};

const escapeHtml = (text: string) =>
	text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

const summary = ({ check }: Preview) =>
	(["light", "dark"] as const)
		.flatMap((appearance) => {
			const load = check.loads[appearance];
			if (load === undefined) return [];
			const timedOut = load.settle.find(({ timedOut }) => timedOut)?.stage;
			return [
				`${appearance}: content ${load.contentHeight} px, captured ${load.capturedHeight} px${load.cut ? " (cut)" : ""}, ${load.uncaughtErrors.entries.length} errors, ${load.consoleMessages.entries.length} console, ${load.failedRequests.entries.length} failed requests${timedOut ? `, settle timed out at ${timedOut}` : ""}`,
			];
		})
		.concat(
			`${check.missingImages.entries.length} missing images, ${check.layoutFindings.entries.length} layout findings`,
		);

function indexPage() {
	const sections = index.map(({ fixture, preview }) => {
		const shots = (["light", "dark"] as const).flatMap(
			(appearance) =>
				preview.screenshots[appearance]?.map((_, tile) => {
					const file = `${fixture.name}/${appearance}-${tile + 1}.png`;
					return `<a href="${file}"><img src="${file}" alt="${appearance} tile ${tile + 1}"></a>`;
				}) ?? [],
		);
		return `<section><h2>${escapeHtml(fixture.name)}</h2><p>${escapeHtml(fixture.about)}</p>
<ul>${summary(preview)
			.map((line) => `<li>${escapeHtml(line)}</li>`)
			.join("")}</ul>
<p><a href="${fixture.name}/report.json">report.json</a> · <a href="${fixture.name}/page.html">page.html</a></p>
<div class="shots">${shots.join("")}</div></section>`;
	});
	return `<!doctype html><meta charset="utf-8"><title>html_preview fixtures</title>
<style>body{font:14px system-ui;margin:24px;max-width:1100px}.shots{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-start}.shots img{width:180px;border:1px solid #ccc}section{border-top:1px solid #ddd;padding-top:8px}</style>
<h1>html_preview fixtures</h1>
${sections.join("\n")}
`;
}

describe("html_preview fixtures", () => {
	for (const fixture of FIXTURES)
		it(fixture.name, async () => {
			const { check, screenshots } = await Effect.runPromise(
				runFixture(fixture),
			);
			const result = { check, screenshots };
			save(fixture, result);
			index.push({ fixture, preview: result });
			fixture.expect(result);
		});
});
