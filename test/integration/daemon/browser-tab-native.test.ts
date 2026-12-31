// What the tab list tells a browser that could show a tab as its own page (conduit-test-ymesx),
// in an in-process daemon with the real Page Browser. What this must catch:
// - a tab you opened doesn't say where you sent it, or a page's own link moves that address, which
//   would reload the page you are using;
// - where you sent it carries the framing answer of another page: the one before it, the one a
//   link led to, or a redirect instead of the page it ended at;
// - a page whose headers forbid framing is listed as frameable, before or after a redirect, a link
//   or an address you typed, or an address that never loaded keeps the last page's answer;
// - a page that says nothing about framing, or allows anyone, is listed as not frameable, or a
//   same-page history change forgets it;
// - a tab the agent has used still offers your own copy of it after you take control, or after
//   you navigate it, so what you log in to there never reaches the agent;
// - a login popup offers your own copy, away from the page that waits for it;
// - what you log in to in the agent's tab is gone once you hand it back.
// Writes test-results/browser-tab-native/report.json.

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Effect, Option, Stream } from "effect";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import type {
	BrowserTabEntry,
	BrowserTabId,
} from "../../../src/lib/contracts/browser.js";
import { BrowserTabs } from "../../../src/lib/domain/daemon/Services/browser-tabs.js";
import { SessionActivityTag } from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { createDaemonProject } from "../../helpers/in-process-daemon.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";

const RESULTS = join(process.cwd(), "test-results", "browser-tab-native");
const report: Record<string, unknown> = { ticket: "conduit-test-ymesx" };
let executable = "";

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

afterAll(() => {
	server?.kill("SIGKILL");
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(
		join(RESULTS, "report.json"),
		`${JSON.stringify(report, null, "\t")}\n`,
	);
});

const SITE = "https://site.example";
const SITE_PAGES: Record<
	string,
	{ headers?: Record<string, string>; body?: string }
> = {
	"/open": {},
	"/anyone": {
		headers: {
			"content-security-policy": "default-src *; frame-ancestors *",
		},
	},
	"/deny": { headers: { "x-frame-options": "DENY" } },
	"/self": {
		headers: { "content-security-policy": "frame-ancestors 'self'" },
		body: '<a href="/open">on</a>',
	},
	"/two-policies": {
		headers: {
			"content-security-policy":
				"frame-ancestors *, default-src *; Frame-Ancestors https://a.example",
		},
	},
	"/links": { body: '<a href="/deny">on</a>' },
	"/account": { body: "account" },
	"/login": {
		body: `<button onclick="document.cookie = 'login=yours; path=/'; opener.document.title = 'Signed in'; window.close()">Log in</button>`,
	},
};

// The session's Server: "/" allows framing and redirects to a page that forbids it.
const SERVER = `require("node:http").createServer((req, res) => {
	if (req.url === "/") return res.writeHead(302, { location: "/sign-in" }).end();
	res.writeHead(200, { "content-type": "text/html", "x-frame-options": "DENY" }).end("<title>sign in</title>");
}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;
let server: ChildProcess | undefined;

/** Starts the Server inside `sessionId`; resolves to its port once it listens. */
const startServer = async (sessionId: string) => {
	server = spawn(process.execPath, ["-e", SERVER], {
		env: { ...process.env, CONDUIT_SESSION_ID: sessionId },
		stdio: ["ignore", "pipe", "inherit"],
	});
	const [line] = (await once(
		createInterface({ input: server.stdout ?? process.stdin }),
		"line",
	)) as [string];
	return Number(line);
};

const landedOn = (path: string, frameable: boolean) => ({
	sentUrl: `${SITE}${path}`,
	landed: { url: `${SITE}${path}`, frameable },
});

const serveSite = (page: Page) =>
	page.context().route(`${SITE}/**`, (route) => {
		const { pathname } = new URL(route.request().url());
		const site = SITE_PAGES[pathname];
		return route.fulfill({
			contentType: "text/html",
			headers: site?.headers ?? {},
			body: `<title>${pathname}</title>${site?.body ?? pathname}`,
		});
	});

// test-waits-allow timeout-override: the daemon starts and launches the real browser.
it("says where a tab only you have used landed and whether that page may be framed, and keeps your login in the agent's", async () => {
	const project = await createDaemonProject("chat-simple", {
		pageBrowserPath: executable,
	});
	try {
		const user = await project.connectWsClient();
		await user.waitForInitialState();
		const sessionId = user.getActiveSessionId() ?? "";
		const listed = (accepts: (entry: BrowserTabEntry) => boolean) =>
			user
				.rpcCall((rpc) =>
					rpc.SubscribeBrowserTabs({}).pipe(
						Stream.map(({ tabs }) => tabs.find(accepts)),
						Stream.filter((entry) => entry !== undefined),
						Stream.runHead,
					),
				)
				.then(Option.getOrThrow);
		const settled = (tabId: BrowserTabId, title: string) =>
			listed(
				(tab) => tab.tabId === tabId && !tab.loading && tab.title === title,
			);
		const drive = async (tabId: BrowserTabId, driver: "agent" | "user") => {
			const { driverEpoch } = await listed((tab) => tab.tabId === tabId);
			await user.rpcCall((rpc) =>
				rpc.SetBrowserDriver({ tabId, driver, epoch: driverEpoch }),
			);
			return listed((tab) => tab.tabId === tabId && tab.driver === driver);
		};
		const send = (tabId: BrowserTabId, url: string) =>
			user.rpcCall((rpc) =>
				rpc.NavigateBrowserTab({ tabId, navigation: { _tag: "url", url } }),
			);
		const pageOf = (tabId: BrowserTabId) =>
			project.run(BrowserTabs.use((tabs) => tabs.page(tabId)));

		const { tabId: yours } = await user.rpcCall((rpc) =>
			rpc.OpenBrowserTab({
				sessionId,
				target: { _tag: "url", url: "about:blank" },
			}),
		);
		const page = await pageOf(yours);
		await serveSite(page);
		expect(await listed((tab) => tab.tabId === yours)).toMatchObject({
			yours: { sentUrl: "about:blank" },
			frameable: false,
		});

		const framing: Record<string, unknown> = {};
		for (const [path, frameable] of [
			["/open", true],
			["/deny", false],
			["/anyone", true],
			["/self", false],
			["/open", true],
			["/two-policies", false],
			["/links", true],
		] as const) {
			await send(yours, `${SITE}${path}`);
			const entry = await settled(yours, path);
			framing[path] = entry.frameable;
			expect(entry).toMatchObject({
				yours: landedOn(path, frameable),
				frameable,
			});
		}
		report["framing"] = framing;

		// A redirect answers for the page it ends at. Playwright can't fake one, so a real Server sends it.
		const port = await startServer(sessionId);
		await project.run(
			Effect.scoped(
				Effect.gen(function* () {
					const activity = yield* SessionActivityTag;
					const changes = yield* activity.subscribe;
					const ours = () =>
						activity.background.ports().get(port) === sessionId;
					if (!ours())
						yield* Stream.runDrain(changes.pipe(Stream.takeUntil(ours)));
				}),
			),
		);
		await send(yours, `http://localhost:${port}/`);
		const redirected = await settled(yours, "sign in");
		report["redirected"] = redirected.yours;
		expect(redirected.yours).toEqual({
			sentUrl: `http://localhost:${port}/`,
			landed: { url: `http://localhost:${port}/sign-in`, frameable: false },
		});
		await send(yours, `${SITE}/links`);
		await settled(yours, "/links");

		// The page moving itself leaves your address alone, and answers for where it got to.
		await page.evaluate(() => history.pushState(null, "", "/links/open"));
		expect(
			await listed((tab) => tab.url === `${SITE}/links/open`),
		).toMatchObject({ yours: landedOn("/links", true), frameable: true });
		await page.click("a");
		expect(await settled(yours, "/deny")).toMatchObject({
			yours: landedOn("/links", true),
			frameable: false,
		});
		await send(yours, `${SITE}/self`);
		await settled(yours, "/self");
		await page.click("a");
		expect(await settled(yours, "/open")).toMatchObject({
			yours: landedOn("/self", false),
			frameable: true,
		});

		// A page the session's network policy refuses never loads, so it can't be framed either.
		await send(yours, `${SITE}/open`);
		await settled(yours, "/open");
		await send(yours, "http://localhost:9/");
		expect(
			await listed(
				(tab) => tab.yours?.sentUrl === "http://localhost:9/" && !tab.loading,
			),
		).toMatchObject({ yours: { landed: null }, frameable: false });

		// Once the agent has had the tab, it is never yours alone again.
		expect(await drive(yours, "agent")).toHaveProperty("yours", null);
		expect(await drive(yours, "user")).toHaveProperty("yours", null);
		await send(yours, `${SITE}/open`);
		expect(await settled(yours, "/open")).toHaveProperty("yours", null);

		// You take the agent's tab over, log in through its popup, and hand it back.
		const { tabId: agents } = await project.run(
			BrowserTabs.use((tabs) =>
				tabs.open({
					sessionId,
					target: { _tag: "url", url: `${SITE}/account` },
					by: "agent",
				}),
			),
		);
		expect(await settled(agents, "/account")).toHaveProperty("yours", null);
		expect(await drive(agents, "user")).toHaveProperty("yours", null);
		const account = await pageOf(agents);
		await account.evaluate(() => void window.open("/login"));
		const popup = await listed((tab) => tab.title === "/login");
		expect(popup).toMatchObject({ driver: "user" });
		expect(popup).toHaveProperty("yours", null);
		const login = await pageOf(popup.tabId);
		// The click closes its own page, which can reject the click. The close is what counts.
		await Promise.all([
			login.waitForEvent("close"),
			login.click("button").catch(() => {}),
		]);
		expect(await account.title()).toBe("Signed in");
		await drive(agents, "agent");
		await project.run(
			BrowserTabs.use((tabs) =>
				tabs.visit(agents, { _tag: "url", url: `${SITE}/account` }),
			),
		);
		const cookie = await account.evaluate(() => document.cookie);
		report["loginAfterHandback"] = cookie;
		expect(cookie).toBe("login=yours");
	} finally {
		await project.stop();
	}
}, 60_000);
