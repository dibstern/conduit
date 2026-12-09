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
// - settling waits past its budget, waits on an infinite animation, screenshots
//   a finite one before it ends, or lets a stage that runs out of time go
//   unnamed or take the later stages' turns
// - a canvas left blank or an SVG that draws nothing goes unreported, or a
//   drawn one, a hidden one or an icon drawn from a sprite reports
// - a font that fails to load goes unreported, or one that loads, or one the
//   page declares but never uses, reports
// - an element or text running past the frame goes unreported, or content a
//   box clips or scrolls is reported as overflow
// - text below the legible size goes unreported, scaled SVG text is measured
//   at its font-size rather than as drawn, or text at the threshold reports
// - low contrast goes unreported, ignores the theme, the ancestors' backgrounds
//   or SVG shapes behind it, applies large text's threshold to small text, or
//   guesses at a gradient behind it
// - hidden, transparent or clipped-away text reports as tiny or low contrast
// - a selector found many times reports more than once, out of document
//   order, or past the list cap
//
// Adding a fixture: one entry in FIXTURES with its page and what to expect.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option, Stream } from "effect";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
	PageAppearance,
	PageCheckReport,
} from "../../../src/lib/contracts/page.js";
import {
	PAGE_CHECK_LARGE_TEXT_CONTRAST,
	PAGE_CHECK_MIN_TEXT_PX,
	PAGE_CHECK_TEXT_CONTRAST,
	PAGE_DESKTOP_COLUMN_PX,
	PAGE_PHONE_COLUMN_WIDTHS_PX,
	PAGE_PREVIEW_VIEWPORT_HEIGHT_PX,
	PAGE_REPORT_MAX_LIST_ENTRIES,
	PAGE_SCREENSHOT_MAX_TILES_PER_APPEARANCE,
	PAGE_SCREENSHOT_MAX_TILES_PER_CALL,
	PAGE_SCREENSHOT_TILE_MAX_HEIGHT_PX,
	PAGE_SETTLE_BUDGET_MS,
	PAGE_SETTLE_STAGE_RESERVE_MS,
} from "../../../src/lib/contracts/page-constants.js";
import { DaemonConfigFileLive } from "../../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { makePageBrowserInstallLive } from "../../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import { makePageBrowserLive } from "../../../src/lib/domain/daemon/Layers/page-browser-layer.js";
import { makeDaemonConfigFromOptions } from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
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
		expect(load.overflowingElements.entries).toEqual([]);
		expect(load.tinyText.entries).toEqual([]);
		expect(load.lowContrast.entries).toEqual([]);
		expect(load.blankCanvases.entries).toEqual([]);
		expect(load.emptySvgs.entries).toEqual([]);
		expect(load.failedFonts.entries).toEqual([]);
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

/** The light load's settle: stages in order, those that timed out, and each stage's wait. */
const settleOf = ({ check }: Preview) => {
	const settle = check.loads.light?.settle ?? [];
	return {
		stages: settle.map(({ stage }) => stage),
		timedOut: settle
			.filter(({ timedOut }) => timedOut)
			.map(({ stage }) => stage),
		total: settle.reduce((sum, { ms }) => sum + ms, 0),
		ms: (stage: string) =>
			settle.find((entry) => entry.stage === stage)?.ms ?? Number.NaN,
	};
};
const STAGES = ["load", "fonts", "network-quiet", "animations", "frames"];

const lineOf = (html: string, text: string) =>
	html.split("\n").findIndex((line) => line.includes(text)) + 1;

const PLEX_MONO = readFileSync(
	join(process.cwd(), "src/lib/frontend/fonts/ibm-plex-mono-400-latin.woff2"),
).toString("base64");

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
		about:
			"A 60 s finite animation times out its stage at the budget less the frames' reserve, and the frames still run",
		html: `<style>
@keyframes grow { from { width: 0 } to { width: 100% } }
.bar { height: 24px; background: #6aa0ff; animation: grow 60s linear }
</style>
<p>Progress</p><div class="bar"></div>`,
		appearance: "light",
		expect: (preview) => {
			const settle = settleOf(preview);
			expect(settle.stages).toEqual(STAGES);
			expect(settle.timedOut).toEqual(["animations"]);
			expect(settle.total - settle.ms("frames")).toBeGreaterThanOrEqual(
				PAGE_SETTLE_BUDGET_MS - PAGE_SETTLE_STAGE_RESERVE_MS - 100,
			);
			expect(settle.total).toBeLessThan(PAGE_SETTLE_BUDGET_MS + 500);
			expect(preview.screenshots.light).toHaveLength(1);
		},
	},
	{
		name: "infinite-animation",
		about:
			"A CSS spinner and a Web Animations pulse that never end are not waited on",
		html: `<style>
@keyframes spin { to { transform: rotate(360deg) } }
.spinner { width: 32px; height: 32px; border: 4px solid #cbd5e1; border-top-color: #1d4ed8; border-radius: 50%; animation: spin 1s linear infinite }
.pulse { width: 120px; height: 12px; margin-top: 12px; background: #1d4ed8 }
</style>
<p>Syncing</p><div class="spinner"></div><div class="pulse"></div>
<script>
document.querySelector(".pulse").animate([{ opacity: 1 }, { opacity: 0.4 }], { duration: 800, iterations: Infinity, direction: "alternate" });
</script>`,
		appearance: "light",
		expect: (preview) => {
			expectNoProblems(preview);
			expect(settleOf(preview).total).toBeLessThan(PAGE_SETTLE_BUDGET_MS / 2);
		},
	},
	{
		name: "finite-animation",
		about:
			"A 2 s fade-in beside an infinite spinner is waited out, so the screenshot shows its end state",
		html: `<style>
@keyframes reveal { from { opacity: 0 } }
@keyframes spin { to { transform: rotate(360deg) } }
.panel { height: 160px; padding: 16px; background: #1d4ed8; color: #fff; animation: reveal 2s ease-out }
.spinner { width: 24px; height: 24px; margin-top: 12px; border: 3px solid #cbd5e1; border-top-color: #1d4ed8; border-radius: 50%; animation: spin 1s linear infinite }
</style>
<div class="panel">Ready</div><div class="spinner"></div>`,
		appearance: "light",
		expect: (preview) => {
			expectNoProblems(preview);
			expect(settleOf(preview).ms("animations")).toBeGreaterThan(500);
			const shot = PNG.sync.read(
				preview.screenshots.light?.[0] ?? Buffer.alloc(0),
			);
			// Inside the panel, right of its text: opaque once the fade has ended.
			const at = (shot.width * 120 + shot.width - 24) * 4;
			expect([...shot.data.subarray(at, at + 4)]).toEqual([29, 78, 216, 255]);
		},
	},
	{
		name: "never-network-quiet",
		about:
			"A page polling every 100 ms times out network quiet, names it, and the later stages still run",
		html: `<p>Live feed</p><img id="frame" alt="live frame" width="160" height="90">
<script>
let frame = 0;
setInterval(() => { document.getElementById("frame").src = "https://10.0.0.1/frame.png?n=" + frame++; }, 100);
</script>`,
		appearance: "light",
		expect: (preview) => {
			const settle = settleOf(preview);
			expect(settle.stages).toEqual(STAGES);
			expect(settle.timedOut).toEqual(["network-quiet"]);
			expect(settle.total).toBeLessThan(PAGE_SETTLE_BUDGET_MS + 500);
			expect(preview.check.loads.light?.contentHeight).toBeGreaterThan(0);
			expect(preview.screenshots.light).toHaveLength(1);
		},
	},
	{
		name: "overflow",
		about:
			"A grid wider than the frame and an unbroken URL each report once, the grid by its widest cell",
		html: `<style>
.kpis { display: grid; grid-template-columns: repeat(4, 240px); gap: 16px }
.kpis div { padding: 8px; border: 1px solid #ccc }
</style>
<div class="kpis"><div>p50 120 ms</div><div>p95 340 ms</div><div>p99 910 ms</div><div>errors 0.2%</div></div>
<p class="url">https://example.com/${"a".repeat(160)}</p>`,
		appearance: "light",
		expect: ({ check }) => {
			const overflowing = check.loads.light?.overflowingElements;
			expect(overflowing?.entries.map(({ selector }) => selector)).toEqual([
				".kpis div",
				".url",
			]);
			expect(overflowing?.entries[0]?.overflowPx).toBe(
				4 * 240 + 3 * 16 - PAGE_DESKTOP_COLUMN_PX,
			);
			expect(overflowing?.entries[1]?.overflowPx).toBeGreaterThan(0);
		},
	},
	{
		name: "overflow-contained",
		about:
			"Content its box clips or scrolls, and a full-width box, report no overflow",
		html: `<div class="strip" style="overflow-x: hidden"><div style="width: 1000px">Clipped strip</div></div>
<div class="scroller" style="overflow-x: auto"><table style="width: 1200px"><tr><td>Wide table</td><td>scrolls in its box</td></tr></table></div>
<div class="banner" style="width: 100%; padding: 0 12px; box-sizing: border-box">Full width</div>`,
		appearance: "light",
		expect: expectNoProblems,
	},
	{
		name: "tiny-text",
		about:
			"9 px text, and SVG text scaled down to 5 px, report at the size drawn",
		html: `<p>Body copy at the default size.</p>
<p class="footnote" style="font-size: 9px">Source: internal metrics</p>
<svg class="chart" viewBox="0 0 400 100" width="200" height="50"><text x="10" y="50" font-size="10">axis label</text></svg>`,
		appearance: "light",
		expect: ({ check }) => {
			expect(check.loads.light?.tinyText).toEqual({
				entries: [
					{ selector: ".footnote", px: 9 },
					{ selector: ".chart text", px: 5 },
				],
				dropped: 0,
			});
		},
	},
	{
		name: "legible-text",
		about: `Text at exactly ${PAGE_CHECK_MIN_TEXT_PX} px, in HTML and as scaled SVG, is not tiny`,
		html: `<p class="caption" style="font-size: ${PAGE_CHECK_MIN_TEXT_PX}px">Exactly at the threshold</p>
<svg class="chart" viewBox="0 0 400 100" width="200" height="50"><text x="10" y="50" font-size="${PAGE_CHECK_MIN_TEXT_PX * 2}">axis label</text></svg>`,
		appearance: "light",
		expect: expectNoProblems,
	},
	{
		name: "low-contrast",
		about:
			"Low contrast reports per theme against the background drawn, with the ratio the text needs for its size",
		html: `<style>
.legend span { color: #999 }
.faint { font-size: 24px; color: #bbb }
.banner { background: #ffd54f } .banner p { color: #fff }
@media (prefers-color-scheme: dark) { .caption { color: #555 } }
</style>
<div class="legend"><span>p95</span> <span>p99</span></div>
<h2 class="faint">Latency</h2>
<div class="banner"><p>Paused</p></div>
<p class="caption">Updated hourly</p>
<svg class="chart" viewBox="0 0 200 50" width="400" height="100"><text x="10" y="30" font-size="12" fill="#ccc">Peak</text></svg>
<svg class="idle" viewBox="0 0 200 40" width="200" height="40"><g opacity="0.01"><rect width="200" height="40" fill="#000"/></g><text x="12" y="26" font-size="16" fill="#fff">Idle</text></svg>`,
		expect: ({ check }) => {
			const text = PAGE_CHECK_TEXT_CONTRAST;
			const large = PAGE_CHECK_LARGE_TEXT_CONTRAST;
			expect(check.loads.light?.lowContrast).toEqual({
				entries: [
					{ selector: ".legend span", ratio: 2.8, needs: text },
					{ selector: ".faint", ratio: 1.9, needs: large },
					{ selector: ".banner p", ratio: 1.4, needs: text },
					{ selector: ".chart text", ratio: 1.6, needs: large },
					{ selector: ".idle text", ratio: 1, needs: text },
				],
				dropped: 0,
			});
			expect(check.loads.dark?.lowContrast).toEqual({
				entries: [
					{ selector: ".banner p", ratio: 1.4, needs: text },
					{ selector: ".caption", ratio: 2.5, needs: text },
				],
				dropped: 0,
			});
		},
	},
	{
		name: "contrast-passes",
		about:
			"Text just over its threshold, on a translucent chip or an SVG shape, or on a gradient, filtered shape or faded group of shapes it cannot measure, reports no contrast",
		html: `<style>
.muted { color: #757575 }
.big { font-size: 24px; color: #949494 }
.bold { font-size: 19px; font-weight: 700; color: #949494 }
.hero { background: linear-gradient(#1d4ed8, #7c3aed); color: #eee; padding: 8px }
.panel { background: #1d4ed8; padding: 8px } .chip { background: rgba(255, 255, 255, 0.12); color: #fff }
</style>
<p class="muted">4.6:1 body text</p>
<p class="big">3:1 large text</p>
<p class="bold">3:1 large bold text</p>
<div class="hero">On a gradient, which is not one colour</div>
<div class="panel"><span class="chip">On a translucent chip</span></div>
<svg class="badge" viewBox="0 0 200 40" width="200" height="40"><rect width="200" height="40" fill="#1d4ed8"/><text x="12" y="26" font-size="16" fill="#fff">Healthy</text></svg>
<svg class="darkened" viewBox="0 0 200 40" width="200" height="40"><rect width="200" height="40" fill="#fff" style="filter: brightness(0)"/><text x="12" y="26" font-size="16" fill="#fff">On a filtered shape</text></svg>
<svg class="layered" viewBox="0 0 200 40" width="200" height="40"><g opacity="0.5"><rect width="200" height="40" fill="#000"/><rect width="200" height="40" fill="#fff"/></g><text x="12" y="26" font-size="16" fill="#707070">Over a faded group</text></svg>`,
		appearance: "light",
		expect: expectNoProblems,
	},
	{
		name: "hidden-text",
		about:
			"Tiny, faint text that is hidden, transparent or clipped away reports nothing",
		html: `<style>
.ghosts * { font-size: 8px; color: #eee }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0 }
</style>
<p>Visible copy.</p>
<div class="ghosts">
<p class="gone" style="display: none">display none</p>
<p class="invisible" style="visibility: hidden">visibility hidden</p>
<p class="faded" style="opacity: 0">opacity 0</p>
<p class="clear" style="color: transparent">transparent</p>
<span class="sr-only">screen reader only</span>
<p class="offscreen" style="position: absolute; left: -9999px">off screen</p>
<p class="clip-pathed" style="clip-path: inset(50%)">clip-path</p>
<div style="height: 20px; overflow: hidden"><p class="clipped" style="margin-top: 40px">clipped away</p></div>
</div>`,
		appearance: "light",
		expect: expectNoProblems,
	},
	{
		name: "many-findings",
		about:
			"Repeated selectors report once at their worst, in document order, up to the list cap",
		html: `<style>.labels p { font-size: 9px; margin: 0 }</style>
<div class="labels">
${Array.from({ length: 25 }, (_, index) => `<p class="label-${index}">Label ${index}</p>`).join("\n")}
${`<p class="label-0" style="font-size: 8px">Label 0 again</p>`.repeat(5)}
</div>`,
		appearance: "light",
		expect: ({ check }) => {
			expect(check.loads.light?.tinyText).toEqual({
				entries: Array.from(
					{ length: PAGE_REPORT_MAX_LIST_ENTRIES },
					(_, index) => ({
						selector: `.label-${index}`,
						px: index === 0 ? 8 : 9,
					}),
				),
				dropped: 25 - PAGE_REPORT_MAX_LIST_ENTRIES,
			});
		},
	},
	{
		name: "blank-canvas",
		about:
			"A canvas never drawn on and one only filled with a background are blank",
		html: `<style>canvas { display: block; margin: 8px 0 }</style>
<h1>Latency</h1>
<canvas id="latency" width="400" height="120"></canvas>
<canvas class="throughput" width="400" height="120"></canvas>
<script>
const context = document.querySelector(".throughput").getContext("2d");
context.fillStyle = "#f4f6fb";
context.fillRect(0, 0, 400, 120);
</script>`,
		appearance: "light",
		expect: ({ check }) => {
			expect(check.loads.light?.blankCanvases.entries).toEqual([
				{ selector: "#latency" },
				{ selector: ".throughput" },
			]);
		},
	},
	{
		name: "drawn-canvas",
		about:
			"A chart drawn over a filled background, and a hidden canvas never drawn on, are not blank",
		html: `<style>canvas { display: block; margin: 8px 0 }</style>
<h1>Errors</h1>
<canvas id="errors" width="400" height="120"></canvas>
<canvas id="offscreen-buffer" width="400" height="120" style="display: none"></canvas>
<script>
const context = document.getElementById("errors").getContext("2d");
context.fillStyle = "#f4f6fb";
context.fillRect(0, 0, 400, 120);
context.fillStyle = "#1d4ed8";
[40, 72, 30, 90, 55].forEach((height, index) => context.fillRect(20 + index * 70, 120 - height, 40, height));
</script>`,
		appearance: "light",
		expect: expectNoProblems,
	},
	{
		name: "empty-svg",
		about:
			"An SVG with nothing in it, one with only empty groups, an icon whose sprite is missing, and shapes with no paint, a transparent paint, zero paint opacity or a zero-width stroke, or hidden or fully transparent, draw nothing",
		html: `<h1>Topology</h1>
<svg id="topology" width="400" height="160"></svg>
<svg class="legend" width="200" height="40"><g><g></g></g></svg>
<svg class="icon" width="24" height="24"><use href="#missing-icon"/></svg>
<svg class="outline" width="80" height="80"><rect width="80" height="80" fill="none"/></svg>
<svg class="ghost" width="80" height="80"><circle cx="40" cy="40" r="30" fill="#1d4ed8" visibility="hidden"/></svg>
<svg class="faded" width="80" height="80"><g opacity="0"><rect width="80" height="80" fill="#1d4ed8"/></g></svg>
<svg class="clear" width="80" height="80"><rect width="80" height="80" fill="#1d4ed8" fill-opacity="0"/></svg>
<svg class="see-through" width="80" height="80"><rect width="80" height="80" fill="transparent" stroke="#111" stroke-opacity="0"/></svg>
<svg class="hairline" width="80" height="80"><rect width="80" height="80" fill="none" stroke="#111" stroke-width="0"/></svg>`,
		appearance: "light",
		expect: ({ check }) => {
			expect(check.loads.light?.emptySvgs.entries).toEqual([
				{ selector: "#topology" },
				{ selector: ".legend" },
				{ selector: ".icon" },
				{ selector: ".outline" },
				{ selector: ".ghost" },
				{ selector: ".faded" },
				{ selector: ".clear" },
				{ selector: ".see-through" },
				{ selector: ".hairline" },
			]);
		},
	},
	{
		name: "drawn-svg",
		about:
			"Shapes, a stroked outline with no fill, a faint fill, a horizontal rule, text only, an icon drawn from a sprite, and hidden or zero-size definitions are not empty",
		html: `<svg style="display: none"><symbol id="dot" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="#1d4ed8"/></symbol></svg>
<svg width="0" height="0" style="position: absolute"><defs><linearGradient id="fade"><stop offset="0" stop-color="#1d4ed8"/></linearGradient></defs></svg>
<h1>Throughput</h1>
<svg id="chart" width="400" height="120"><rect x="10" y="10" width="80" height="100" fill="url(#fade)"/><path d="M100 110 L200 20 L300 80" stroke="#111" fill="none"/></svg>
<svg class="frame" width="80" height="80"><rect x="1" y="1" width="78" height="78" fill="none" stroke="#111"/></svg>
<svg class="tint" width="80" height="80"><rect width="80" height="80" fill="#f00" fill-opacity="0.2"/></svg>
<svg class="rule" width="400" height="8"><line x1="0" y1="4" x2="400" y2="4" stroke="#111"/></svg>
<svg class="caption" width="200" height="32"><text x="0" y="22" fill="#111">Requests per second</text></svg>
<svg class="icon" width="24" height="24"><use href="#dot"/></svg>`,
		appearance: "light",
		expect: expectNoProblems,
	},
	{
		name: "failed-font",
		about:
			"A web font the public-only proxy refuses is reported by family, with its request",
		html: `<style>
@font-face { font-family: "Brand Sans"; src: url(https://10.0.0.1/brand.woff2) format("woff2") }
body { font-family: "Brand Sans", system-ui }
</style>
<h1>Quarterly report</h1><p>Revenue grew 12%.</p>`,
		appearance: "light",
		expect: ({ check }) => {
			const load = check.loads.light;
			expect(load?.failedFonts.entries).toEqual([{ family: "Brand Sans" }]);
			expect(load?.failedRequests.entries.map(({ url }) => url)).toEqual([
				"https://10.0.0.1/brand.woff2",
			]);
		},
	},
	{
		name: "loaded-font",
		about:
			"A web font that loads, beside one the page declares but never uses, reports nothing",
		html: `<style>
@font-face { font-family: "Plex Mono"; src: url(data:font/woff2;base64,${PLEX_MONO}) format("woff2") }
@font-face { font-family: "Unused Display"; src: url(https://10.0.0.1/display.woff2) format("woff2") }
body { font-family: "Plex Mono", monospace }
</style>
<h1>Build log</h1><p>All 214 tests passed.</p>`,
		appearance: "light",
		expect: expectNoProblems,
	},
];

/** Width and height from a PNG's IHDR chunk. */
function pngSize(png: Buffer) {
	return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

const installLayer = (configDir: string, pageBrowserPath?: string) =>
	makePageBrowserInstallLive(configDir).pipe(
		Layer.provide(
			DaemonSettingsLive(
				makeDaemonConfigFromOptions(
					pageBrowserPath === undefined ? {} : { pageBrowserPath },
				),
			).pipe(Layer.provide(DaemonConfigFileLive(configDir))),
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
			const timedOut = load.settle
				.filter(({ timedOut }) => timedOut)
				.map(({ stage }) => stage);
			const found = (
				[
					["overflowing", load.overflowingElements],
					["tiny text", load.tinyText],
					["low contrast", load.lowContrast],
					["blank canvases", load.blankCanvases],
					["empty SVGs", load.emptySvgs],
					["failed fonts", load.failedFonts],
				] as const
			).map(
				([kind, { entries, dropped }]) =>
					`${entries.length + dropped} ${kind}${entries.length > 0 ? ` (${entries.map((entry) => ("family" in entry ? entry.family : entry.selector)).join(", ")})` : ""}`,
			);
			return [
				`${appearance}: content ${load.contentHeight} px, captured ${load.capturedHeight} px${load.cut ? " (cut)" : ""}, ${load.uncaughtErrors.entries.length} errors, ${load.consoleMessages.entries.length} console, ${load.failedRequests.entries.length} failed requests, settled in ${load.settle.reduce((sum, { ms }) => sum + ms, 0)} ms${timedOut.length > 0 ? `, timed out at ${timedOut.join(", ")}` : ""}`,
				`${appearance}: ${found.join(", ")}`,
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
