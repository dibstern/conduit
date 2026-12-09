import { expect, type Page } from "@playwright/test";
import {
	type PageToolsSettings,
	type PublicDaemonSettings,
	WsRpcError,
} from "../../../src/lib/contracts/ws-rpc.js";
import {
	MOCK_DAEMON_SETTINGS,
	MOCK_PAGE_TOOLS,
} from "../../../test/e2e/helpers/rpc-mock.js";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import { requireRpcControl } from "./shared.js";

const NO_START =
	"Chromium can’t start: libnss3.so is missing. Install it (apt install libnss3), then retry.";

const browsers = {
	"not-installed": { state: "not-installed" },
	waiting: { state: "waiting" },
	downloading: {
		state: "downloading",
		receivedBytes: 62_400_000,
		totalBytes: 120_000_000,
	},
	unpacking: { state: "unpacking" },
	ready: MOCK_PAGE_TOOLS.browser,
	retrying: {
		state: "failed",
		reason: "the download took longer than 15 minutes",
		failures: 2,
		nextAttemptAt: PINNED_CLOCK_MS + 60_000,
	},
	failed: {
		state: "failed",
		reason: "the download does not match the pinned SHA-256",
		failures: 4,
		nextAttemptAt: null,
	},
	nostart: {
		state: "failed",
		reason: NO_START,
		failures: 0,
		nextAttemptAt: null,
	},
	custom: {
		state: "custom",
		executable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		runnable: true,
	},
	"bad-path": {
		state: "custom",
		executable: "/opt/chrome/chrome",
		runnable: false,
	},
	off: { state: "off" },
} satisfies Record<string, PageToolsSettings["browser"]>;
type BrowserState = keyof typeof browsers;

/** What the Browser row shows: badges, description, and its end (a percent or Retry). */
const rows: Record<
	BrowserState,
	{ badges: string[]; description: string; end: string | null }
> = {
	"not-installed": {
		badges: ["Not installed"],
		description:
			"Downloads chrome-headless-shell (about 120 MB) in the background when the server starts.",
		end: null,
	},
	waiting: {
		badges: ["Waiting"],
		description: "Another conduit server on this computer is installing it.",
		end: null,
	},
	downloading: {
		badges: ["Downloading"],
		description: "chrome-headless-shell 142.0.7444.59 · 62 of 120 MB",
		end: "52%",
	},
	unpacking: {
		badges: ["Installing"],
		description: "chrome-headless-shell 142.0.7444.59 · unpacking",
		end: null,
	},
	ready: {
		badges: ["Ready"],
		description:
			"chrome-headless-shell 142.0.7444.59 · Chrome for Testing · SHA-256 verified",
		end: null,
	},
	retrying: {
		badges: ["Retrying"],
		description:
			"Download failed: the download took longer than 15 minutes. Attempt 3 of 4 starts in 1 min.",
		end: null,
	},
	failed: {
		badges: ["Failed"],
		description:
			"Download failed 4 times: the download does not match the pinned SHA-256. Page tools are unavailable until it installs.",
		end: "Retry",
	},
	nostart: { badges: ["Failed"], description: NO_START, end: "Retry" },
	custom: {
		badges: ["Ready", "Custom"],
		description: "Uses the browser at your path.",
		end: null,
	},
	"bad-path": {
		badges: ["Not found"],
		description:
			"Nothing runnable at /opt/chrome/chrome. Fix the path, or clear it to use the bundled browser.",
		end: null,
	},
	off: {
		badges: [],
		description: "Not used while page tools are off.",
		end: null,
	},
};

const browserState = (value: string | undefined): BrowserState => {
	if (value !== undefined && value in browsers) return value as BrowserState;
	throw new Error(`Unknown page browser state: ${value}`);
};

const report = (page: Page, state: BrowserState): void => {
	const browser = browsers[state];
	requireRpcControl(page).setDaemonList("SubscribeDaemonSettings", {
		...MOCK_DAEMON_SETTINGS,
		pageTools: browser.state !== "off",
		pageBrowserPath: browser.state === "custom" ? browser.executable : null,
	} satisfies PublicDaemonSettings);
	requireRpcControl(page).setDaemonList("SubscribePageTools", {
		...MOCK_PAGE_TOOLS,
		browser,
	} satisfies PageToolsSettings);
};

export const htmlPagesSettingsHandlers: StepHandler[] = [
	{
		name: "seed page browser state",
		match: /^page tools report the ([a-z-]+) browser state$/,
		run: ({ world, match }) => report(world.page, browserState(match[1])),
	},
	{
		name: "stub retrying the page browser install",
		match: /^retrying the page browser install starts the download$/,
		run: ({ world }) => {
			requireRpcControl(world.page).setStubs({
				RetryPageBrowserInstall: () => {
					report(world.page, "downloading");
					return { ok: true };
				},
			});
		},
	},
	{
		name: "stub switching page tools",
		match: /^switching page tools reports the ([a-z-]+) browser state$/,
		run: ({ world, match }) => {
			const state = browserState(match[1]);
			requireRpcControl(world.page).setStubs({
				SetPageTools: () => {
					report(world.page, state);
					return { ok: true };
				},
			});
		},
	},
	{
		name: "stub saving a browser path",
		match: /^saving a browser path reports the ([a-z-]+) browser state$/,
		run: ({ world, match }) => {
			const state = browserState(match[1]);
			requireRpcControl(world.page).setStubs({
				SetPageBrowserPath: () => {
					report(world.page, state);
					return { ok: true };
				},
			});
		},
	},
	{
		name: "stub refusing relative browser paths",
		match: /^the server refuses relative browser paths$/,
		run: ({ world }) => {
			requireRpcControl(world.page).setStubs({
				SetPageBrowserPath: ({ path }) => {
					throw new WsRpcError({
						message: `The browser path must be absolute: ${path}`,
					});
				},
			});
		},
	},
	{
		name: "press page browser retry",
		match: /^I press Retry on the page browser$/,
		run: async ({ world }) => {
			await world.page.getByTestId("server-page-browser-retry").click();
		},
	},
	{
		name: "switch page tools",
		match: /^I switch page tools (on|off)$/,
		run: async ({ world, match }) => {
			const toggle = world.page.getByRole("switch", {
				name: "Toggle page tools",
			});
			await expect(toggle).toBeChecked({ checked: match[1] === "off" });
			await toggle.click();
		},
	},
	{
		name: "enter a browser path",
		match: /^I enter the browser path (.+)$/,
		run: async ({ world, match }) => {
			const field = world.page.getByTestId("server-page-browser-path");
			await field.fill(match[1] ?? "");
			await field.press("Enter");
		},
	},
	{
		name: "assert page tools RPC",
		match:
			/^the page tools RPC (retries the install|switches page tools (on|off)|saves the browser path (.+))$/,
		run: async ({ world, match }) => {
			const [, , enabled, path] = match;
			await requireRpcControl(world.page).waitForRequest(({ tag, payload }) =>
				enabled !== undefined
					? tag === "SetPageTools" && payload["enabled"] === (enabled === "on")
					: path !== undefined
						? tag === "SetPageBrowserPath" && payload["path"] === path
						: tag === "RetryPageBrowserInstall",
			);
		},
	},
	{
		name: "assert page browser row",
		match: /^the browser row shows the ([a-z-]+) browser state$/,
		run: async ({ world, match }) => {
			const state = browserState(match[1]);
			const { badges, description, end } = rows[state];
			const page = world.page;
			const row = page.getByTestId("server-page-browser");
			await expect(row.getByTestId("server-page-browser-badge")).toHaveText(
				badges,
			);
			await expect(row).toContainText(description);
			await expect(row.getByRole("progressbar")).toHaveCount(
				end?.endsWith("%") ? 1 : 0,
			);
			if (end?.endsWith("%")) await expect(row).toContainText(end);
			await expect(page.getByTestId("server-page-browser-retry")).toHaveCount(
				end === "Retry" ? 1 : 0,
			);
			await expect(
				page.getByRole("switch", { name: "Toggle page tools" }),
			).toBeChecked({ checked: state !== "off" });
			const browser = browsers[state];
			await expect(page.getByTestId("server-page-browser-path")).toHaveValue(
				browser.state === "custom" ? browser.executable : "",
			);
		},
	},
	{
		name: "assert page tools error",
		match: /^page tools settings show the error "(.+)"$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.getByTestId("server-page-tools-error"),
			).toHaveText(match[1] ?? "");
		},
	},
];
