// T3 preview admission cases, exercised on the Conduit viewer and HTTP routes.
// Failure cases: dispatch to A, no PTY output, a Page that cannot be framed,
// ambient cookie access and a viewer which survives grant revocation.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chromium, expect } from "@playwright/test";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { Effect } from "effect";
import { build } from "vite";
import { BrowserTabs } from "../../../src/lib/domain/daemon/Services/browser-tabs.js";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { recordEnvironment } from "../helpers/environment-recorder.js";

test.use(environmentOptions);
let browserCode: string;
test.beforeAll(async () => {
	const output = await build({
		configFile: false,
		logLevel: "error",
		plugins: [svelte()],
		resolve: { conditions: ["browser"] },
		build: {
			write: false,
			lib: {
				entry: new URL("../helpers/environment-probe.ts", import.meta.url)
					.pathname,
				name: "EnvironmentProof",
				formats: ["iife"],
			},
		},
	});
	if (!("output" in output) && !Array.isArray(output))
		throw new Error("Expected browser bundle");
	const chunk = (Array.isArray(output) ? output[0] : output)?.output.find(
		(item) => item.type === "chunk" && item.isEntry,
	);
	if (chunk?.type !== "chunk") throw new Error("Missing test browser entry");
	browserCode = chunk.code;
});
function seed(dbPath: string, mime: string, body: string) {
	const bytes = Buffer.from(body);
	const hash = createHash("sha256")
		.update(`${mime}\0`)
		.update(bytes)
		.digest("hex");
	const db = new DatabaseSync(dbPath, { timeout: 5000 });
	try {
		db.prepare(
			"INSERT INTO attachment_blobs (hash,mime,size,bytes,created_at) VALUES (?,?,?,?,?)",
		).run(hash, mime, bytes.length, bytes, Date.now());
	} finally {
		db.close();
	}
	return hash;
}
test("paired tools stay on B and stop on revoke", async ({
	page: chromiumPage,
	hosts: { a, b, local, remote, host, invite, webkitPage },
}, info) => {
	const page = process.env["CONDUIT_TEST_WEBKIT"]
		? await webkitPage()
		: chromiumPage;
	const attachment = seed(b.eventsDbPath, "text/plain", "Only on B");
	const html = seed(
		b.eventsDbPath,
		"text/html",
		`<!doctype html><html><head></head><body>Only on B<script>parent.postMessage("paired-render","*")</script></body></html>`,
	);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await host
		.getByRole("checkbox", { name: "Allow interactive access" })
		.check();
	const link = await invite();
	const log = recordEnvironment(page, local.origin, remote.origin);
	try {
		await page.goto(`${local.origin}/proof`);
		await page.addScriptTag({ content: browserCode });
		await page.evaluate((url) => window.transportProof.pair(url), link);
		await expect
			.poll(() => page.evaluate(() => window.transportProof.phase()))
			.toBe("Online");
		expect(await page.evaluate(() => window.transportProof.terminal())).toBe(
			true,
		);
		expect(
			await page.evaluate(
				(hash) => window.transportProof.attachment(hash),
				attachment,
			),
		).toBe("Only on B");
		const navigation = page.waitForResponse((r) =>
			r.url().startsWith(`${remote.origin}/environment/page/`),
		);
		await page.evaluate((hash) => window.transportProof.page(hash), html);
		const response = await navigation;
		expect(response.status()).toBe(200);
		expect(response.request().method()).toBe("POST");
		expect(response.headers()["cache-control"]).toContain("no-store");
		expect(response.headers()["content-security-policy"]).toContain(
			`frame-ancestors ${local.origin}`,
		);
		await expect(page.locator("iframe[data-ready=true]")).toBeVisible();
		expect(page.context().pages()).toHaveLength(1);
		const entry = await b.project.daemon.runPromise(
			Effect.gen(function* () {
				yield* (yield* DaemonSettings).update((current) => ({
					...current,
					pageBrowserPath: chromium.executablePath(),
				}));
				return yield* (yield* BrowserTabs).open({
					sessionId: decodeURIComponent(a.projectUrl.slice(3)),
					by: "user",
					target: { _tag: "url", url: "about:blank" },
				});
			}),
		);
		expect(
			await page.evaluate(
				(tab) => window.transportProof.viewer(tab),
				entry.tabId,
			),
		).toBe(true);
		await host.getByRole("button", { name: "Refresh devices" }).click();
		await host.getByRole("button", { name: "Revoke device" }).click();
		await expect
			.poll(() => page.evaluate(() => window.transportProof.closed()))
			.toBe(true);
		expect(log.count("A", "PtyInput")).toBe(0);
		expect(log.count("B", "PtyInput")).toBe(1);
	} finally {
		await log.attach(info);
	}
});
