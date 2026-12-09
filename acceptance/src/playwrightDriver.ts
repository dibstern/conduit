import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type Page,
} from "@playwright/test";
import { MOCK_NOW_MS } from "../../test/e2e/fixtures/mockup-state.js";
import {
	compareImages,
	freezeAnimations,
	screenshotLocator,
	waitForFonts,
	waitForFrame,
	waitForIcons,
} from "../../test/e2e/helpers/visual-helpers.js";
import type { VisualMode } from "./visualMode.js";

export type Viewport = {
	name: string;
	width: number;
	height: number;
	/** Safe-area insets in CSS pixels, as env(safe-area-inset-*) reports them. */
	insets?: { top: number; right: number; bottom: number; left: number };
	/** window.screen, where it differs from the viewport (Chromium makes them equal). */
	screen?: { width: number; height: number };
};

export type VisualMatchResult = {
	matches: boolean;
	diffCount: number;
	diffRatio: number;
	actualPath?: string;
	diffPath?: string;
};

/**
 * A percentage threshold scales with the shot: 2% of a desktop screen is ~24k
 * pixels, enough to hide a redesigned menu. Past this many differing pixels a
 * render fails whatever its threshold.
 */
export const MAX_DIFF_PIXELS = 500;

/** Browser and mock fixtures share a clock; timers and animation frames still run. */
export const PINNED_CLOCK_MS = MOCK_NOW_MS;

export const DESKTOP_VIEWPORT: Viewport = {
	name: "desktop",
	width: 1440,
	height: 900,
};

export const PHONE_VIEWPORT: Viewport = {
	name: "phone",
	width: 393,
	height: 852,
};

function viewportFromEnv(value = process.env["VIEWPORT"]): Viewport {
	if (!value || value === "desktop") {
		return DESKTOP_VIEWPORT;
	}
	if (value === "phone") return PHONE_VIEWPORT;

	const match = value.match(/^(\d+)x(\d+)$/);
	if (!match) {
		throw new Error(
			`Unsupported VIEWPORT: ${value}. Use desktop, phone or <width>x<height>.`,
		);
	}

	const width = Number(match[1]);
	const height = Number(match[2]);
	if (width <= 0 || height <= 0) {
		throw new Error(`Invalid VIEWPORT dimensions: ${value}`);
	}

	return { name: value, width, height };
}

function safeArtifactName(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export class PlaywrightDriver {
	private readonly defaultViewport = viewportFromEnv();
	private activeViewport = this.defaultViewport;
	private browser: Browser | undefined;
	private context: BrowserContext | undefined;

	async launch(): Promise<Browser> {
		if (this.browser) {
			return this.browser;
		}

		try {
			this.browser = await chromium.launch({
				headless: process.env["ACCEPTANCE_HEADED"] !== "1",
			});
			return this.browser;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`INFRASTRUCTURE_ERROR: Chromium launch failed: ${message}`,
				{
					cause: error,
				},
			);
		}
	}

	async newExecution(): Promise<Page> {
		await this.closeExecution();
		this.activeViewport = this.defaultViewport;
		const browser = await this.launch();
		this.context = await browser.newContext({
			viewport: {
				width: this.activeViewport.width,
				height: this.activeViewport.height,
			},
			colorScheme: "dark",
			timezoneId: "UTC",
			locale: "en-US",
		});
		// Pin Date reads without replacing native timers or animation frames: the
		// transcript's scroll controller relies on their rendering-cycle ordering.
		await this.context.addInitScript((pinned: number) => {
			const NativeDate = Date;
			globalThis.Date = new Proxy(NativeDate, {
				construct(target, args, newTarget) {
					return Reflect.construct(
						target,
						args.length ? args : [pinned],
						newTarget,
					);
				},
				apply() {
					return new NativeDate(pinned).toString();
				},
			});
			Date.now = () => pinned;
		}, PINNED_CLOCK_MS);
		return this.context.newPage();
	}

	async setViewport(page: Page, viewport: Viewport): Promise<void> {
		if (viewport.screen) {
			// Before the resize, so the pose check the resize runs reads this screen.
			// The init script covers later navigations, the evaluate this page.
			const { width, height } = viewport.screen;
			const stub = `for (const [key, value] of [["width", ${width}], ["height", ${height}]]) Object.defineProperty(Screen.prototype, key, { get: () => value, configurable: true })`;
			await page.addInitScript(stub);
			await page.evaluate(stub);
		}
		await page.setViewportSize({
			width: viewport.width,
			height: viewport.height,
		});
		if (viewport.insets) {
			// After the resize, so the insets belong to the new size. The override
			// outlives this session, so it can detach at once.
			const cdp = await page.context().newCDPSession(page);
			const { top, right, bottom, left } = viewport.insets;
			await cdp.send("Emulation.setSafeAreaInsetsOverride", {
				insets: { top, right, bottom, left },
			});
			await cdp.detach();
		}
		// The app's pose follows resize events and its inset probe, which update in
		// the next rendering step; one frame lets them land before the next step acts.
		await waitForFrame(page);
		this.activeViewport = viewport;
	}

	async closeExecution(): Promise<void> {
		const context = this.context;
		this.context = undefined;
		await context?.close();
	}

	async close(): Promise<void> {
		await this.closeExecution();
		const browser = this.browser;
		this.browser = undefined;
		await browser?.close();
	}

	async matchRegion(
		page: Page,
		regionId: string,
		selector: string,
		baseline: string,
		threshold: number,
		mode: Exclude<VisualMode, "skip">,
	): Promise<VisualMatchResult> {
		if (!/^[a-z0-9-]+$/.test(regionId)) {
			throw new Error(`Unsupported visual region: ${regionId}`);
		}
		if (!/^[a-z0-9-]+$/.test(baseline)) {
			throw new Error(`Unsupported visual baseline: ${baseline}`);
		}
		if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
			throw new Error(
				`Visual threshold must be between 0 and 100: ${threshold}`,
			);
		}

		await waitForFonts(page);
		await waitForIcons(page);
		await freezeAnimations(page);
		// The CSS freeze only affects transitions that start after it, and never
		// Svelte's Web Animations: finish whatever finite animation is already in
		// flight, so a colour fade cannot land half-way in a baseline.
		await page.evaluate(() => {
			for (const animation of document.getAnimations()) {
				if (animation.effect?.getTiming().iterations !== Infinity) {
					animation.finish();
				}
			}
		});
		await waitForFrame(page);

		const locator = page.locator(selector);
		await locator.waitFor({ state: "visible", timeout: 10_000 });
		const actual = await screenshotLocator(locator);
		const projectRoot = process.cwd();
		const baselineRoot = resolve(
			projectRoot,
			process.env["VISUAL_ACCEPTANCE_BASELINE_ROOT"] ??
				join("acceptance", "visual", "baselines", this.activeViewport.name),
		);
		const baselinePath = join(baselineRoot, `${baseline}.png`);

		await mkdir(baselineRoot, { recursive: true });
		if (mode === "capture") {
			await writeFile(baselinePath, actual);
			console.log(`CAPTURE ${baselinePath}`);
			return { matches: true, diffCount: 0, diffRatio: 0 };
		}

		let expected: Buffer;
		try {
			expected = await readFile(baselinePath);
		} catch (error) {
			if (
				error &&
				typeof error === "object" &&
				"code" in error &&
				error.code === "ENOENT"
			) {
				throw new Error(
					`Visual baseline is missing: ${baselinePath}. Run pnpm acceptance:visual:capture first.`,
				);
			}
			throw error;
		}

		const comparison = compareImages(expected, actual);
		const similarity = (1 - comparison.diffRatio) * 100;
		const matches =
			!comparison.sizeMismatch &&
			similarity >= threshold &&
			comparison.diffCount <= MAX_DIFF_PIXELS;
		if (matches) {
			console.log(
				`MATCH ${baseline}: ${similarity.toFixed(2)}% (${comparison.diffCount} pixels differ)`,
			);
			return {
				matches,
				diffCount: comparison.diffCount,
				diffRatio: comparison.diffRatio,
			};
		}

		const artifactDir = resolve(projectRoot, "acceptance/visual/artifacts");
		await mkdir(artifactDir, { recursive: true });
		const artifactName = safeArtifactName(`${regionId}-${baseline}`);
		const actualPath = join(artifactDir, `${artifactName}-actual.png`);
		const diffPath = join(artifactDir, `${artifactName}-diff.png`);
		await Promise.all([
			writeFile(actualPath, actual),
			writeFile(diffPath, comparison.diffImage),
		]);

		return {
			matches,
			diffCount: comparison.diffCount,
			diffRatio: comparison.diffRatio,
			actualPath,
			diffPath,
		};
	}
}
