// Opt-in only. Never let an ordinary harness run publish a listener.
import { defineConfig, devices } from "@playwright/test";

process.env["CONDUIT_TEST_TAILNET"] = "serve";
process.env["CONDUIT_CODEX_BINARY"] = "/nonexistent/conduit-e2e/codex";

const client = process.env["CONDUIT_TEST_IPHONE"] ? "safari" : "playwright";
const topology = process.env["CONDUIT_TEST_SSH"] ? "dual" : "single";

export default defineConfig({
	testDir: "./specs",
	testMatch: "harness-environment-workspace.spec.ts",
	outputDir: `../../test-results/tailnet/${topology}-${client}`,
	workers: 1,
	retries: 0,
	timeout: 180_000,
	expect: { timeout: 20_000 },
	reporter: "list",
	use: {
		trace: "off",
		screenshot: "off",
		video: "off",
		ignoreHTTPSErrors: false,
	},
	projects: process.env["CONDUIT_TEST_IPHONE"]
		? [{ name: "physical-safari", use: { isMobile: true, hasTouch: true } }]
		: [
				{ name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
				{
					name: "phone-webkit",
					use: { ...devices["iPhone 13"], browserName: "webkit" },
				},
			],
});
