// The page browser install as a real daemon runs it: at boot whether page
// tools are on or off (tab leases use the browser too, 6zn97.2), from a local
// mirror laid out like Chrome for Testing, and again from the start when
// Daemon Settings' Retry is pressed. What this must catch:
// - page tools on, but nothing downloads at boot;
// - page tools off, and nothing downloads at boot, or the status shows anything but off;
// - turning page tools on or off mid-download cancels it or starts another;
// - failures retry without bound, or stop short of the configured attempts;
// - Retry after the last failure starts nothing, or counts on from the old run;
// - a test daemon given no mirror downloads at boot or on Retry.
// No clock waits: the mirror holds a download until the test releases it, and
// turning page tools on republishes the current state. Each scenario writes
// the statuses it saw and the mirror's requests to
// test-results/1h0n3-22-page-browser-boot/<scenario>.json.
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Effect, Fiber, Result, Stream } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PageToolsSettings } from "../../../src/lib/contracts/ws-rpc.js";
import { loadDaemonConfigResult } from "../../../src/lib/daemon/config-persistence.js";
import {
	archiveUrl,
	chromeForTestingPlatform,
} from "../../../src/lib/page-browser/chrome-for-testing.js";
import {
	type ProcessBrowser,
	ProcessHarness,
} from "../../helpers/process-harness.js";
import { buildZip } from "../../helpers/zip-fixture.js";

type Status = PageToolsSettings["browser"];

const VERSION = "1.0.0";
const PLATFORM = chromeForTestingPlatform(process.platform, process.arch);
const REPORTS = join(
	process.cwd(),
	"test-results",
	"1h0n3-22-page-browser-boot",
);
/** Long enough that each retrying status reaches the browser before the next attempt. */
const RETRY_DELAYS_MS = [1_000, 1_000, 1_000];
const ATTEMPTS = RETRY_DELAYS_MS.length + 1;

// ─── Mirror ──────────────────────────────────────────────────────────────────

type Handler = (response: ServerResponse) => void;

const archivePath = archiveUrl("", VERSION, PLATFORM ?? "none");
let serve: Handler = (response) => response.writeHead(404).end();
const requests: string[] = [];
const mirror = createServer((request, response) => {
	requests.push(request.url ?? "");
	if (request.url === archivePath) serve(response);
	else response.writeHead(404).end();
});
let mirrorUrl = "";
beforeAll(async () => {
	mirror.listen(0, "127.0.0.1");
	await once(mirror, "listening");
	const address = mirror.address();
	if (address === null || typeof address === "string")
		throw new Error("the mirror has no port");
	mirrorUrl = `http://127.0.0.1:${address.port}`;
});
afterAll(() => {
	mirror.closeAllConnections();
	mirror.close();
});

const shellDir = `chrome-headless-shell-${PLATFORM}`;
// Stored, so a download held at half has reported progress.
const good = buildZip([
	{ name: `${shellDir}/` },
	{
		name: `${shellDir}/chrome-headless-shell`,
		data: "#!/bin/sh\nexit 0\n",
		mode: 0o100755,
	},
	{
		name: `${shellDir}/resources.pak`,
		data: randomBytes(512 * 1024),
		method: 0,
	},
]);
/** As long as the pinned archive, so only the checksum refuses it. */
const corrupt = randomBytes(good.length);
const whole =
	(body: Buffer): Handler =>
	(response) =>
		response.writeHead(200, { "content-length": body.length }).end(body);
/** Sends half once requested, and the rest on `release`. */
const heldAtHalf = (body: Buffer) => {
	const half = body.length >> 1;
	let release = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let requested = () => {};
	const served = new Promise<void>((resolve) => {
		requested = resolve;
	});
	const handler: Handler = (response) => {
		response.writeHead(200, { "content-length": body.length });
		response.write(body.subarray(0, half), () => requested());
		void released.then(() => response.end(body.subarray(half)));
	};
	return { handler, served, release };
};

// ─── Daemon ──────────────────────────────────────────────────────────────────

const mirrorEnvironment = () => ({
	CONDUIT_TEST_PAGE_BROWSER_MIRROR: JSON.stringify({
		downloadBase: mirrorUrl,
		pin: {
			version: VERSION,
			archives: {
				[PLATFORM ?? "none"]: {
					bytes: good.length,
					sha256: createHash("sha256").update(good).digest("hex"),
				},
			},
		},
		retryDelaysMs: RETRY_DELAYS_MS,
	}),
});

const savedConfig = (harness: ProcessHarness) =>
	Result.getOrThrow(loadDaemonConfigResult(harness.configDir));

/** Follows Daemon Settings' page tools feed, as the settings page does. */
const follow = (browser: ProcessBrowser) => {
	const seen: Status[] = [];
	const waiters = new Set<() => void>();
	const fiber = Effect.runFork(
		Stream.runForEach(browser.rpc.SubscribePageTools({}), ({ browser }) =>
			Effect.sync(() => {
				seen.push(browser);
				for (const wake of waiters) wake();
			}),
		),
	);
	/** The first status from index `from` on that `done` accepts, once it arrives. */
	const until = (done: (status: Status) => boolean, from = 0) =>
		new Promise<Status>((resolve) => {
			const check = () => {
				const status = seen.slice(from).find(done);
				if (status === undefined) return;
				waiters.delete(check);
				resolve(status);
			};
			waiters.add(check);
			check();
		});
	return {
		seen,
		until,
		/** The status at index `at`, once it arrives. */
		at: (at: number) => until(() => true, at),
		stop: () => Effect.runPromise(Fiber.interrupt(fiber)),
	};
};

const scenario = async (
	name: string,
	options: { readonly mirror: boolean; readonly pageTools: boolean },
	body: (context: {
		harness: ProcessHarness;
		browser: ProcessBrowser;
		feed: ReturnType<typeof follow>;
	}) => Promise<Record<string, unknown>>,
) => {
	requests.length = 0;
	const harness = ProcessHarness.create({
		dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
	});
	try {
		if (!options.pageTools)
			writeFileSync(
				join(harness.configDir, "daemon.json"),
				JSON.stringify({ ...savedConfig(harness), pageTools: false }),
			);
		await harness.restart(
			options.mirror ? { serviceEnvironment: mirrorEnvironment() } : {},
		);
		const browser = await harness.connect();
		const feed = follow(browser);
		try {
			const evidence = await body({ harness, browser, feed });
			mkdirSync(REPORTS, { recursive: true });
			writeFileSync(
				join(REPORTS, `${name}.json`),
				`${JSON.stringify({ scenario: name, ...evidence, statuses: feed.seen, requests }, null, 2)}\n`,
			);
		} finally {
			await feed.stop();
		}
	} finally {
		await harness.dispose();
	}
};

const setPageTools = (browser: ProcessBrowser, enabled: boolean) =>
	Effect.runPromise(browser.rpc.SetPageTools({ enabled }));
const isFailed = (
	status: Status,
): status is Extract<Status, { state: "failed" }> => status.state === "failed";
const finallyFailed = (status: Status) =>
	isFailed(status) && status.nextAttemptAt === null;
const isReady = (status: Status) => status.state === "ready";
/** A ready install's executable, inside this daemon's own config directory. */
const expectInstalled = (harness: ProcessHarness, ready: Status) => {
	expect(ready).toMatchObject({ state: "ready", version: VERSION });
	if (ready.state !== "ready") return;
	expect(
		ready.executable.startsWith(
			join(harness.configDir, "page-browser", VERSION),
		),
	).toBe(true);
	expect(existsSync(ready.executable)).toBe(true);
};

describe.skipIf(PLATFORM === undefined)("page browser install at boot", () => {
	it("installs at boot while page tools are on", async () => {
		serve = whole(good);
		await scenario(
			"boot-on",
			{ mirror: true, pageTools: true },
			async ({ harness, feed }) => {
				const ready = await feed.until(isReady);
				expectInstalled(harness, ready);
				expect(requests).toEqual([archivePath]);
				return { ready };
			},
		);
	});

	it("downloads at boot while page tools are off, and turning them on or off neither cancels it nor starts another", async () => {
		const held = heldAtHalf(good);
		serve = held.handler;
		await scenario(
			"boot-off",
			{ mirror: true, pageTools: false },
			async ({ harness, browser, feed }) => {
				await held.served;
				expect(requests).toEqual([archivePath]);
				expect(feed.seen.every(({ state }) => state === "off")).toBe(true);

				// On: the download boot started, still running.
				const onFrom = feed.seen.length;
				await setPageTools(browser, true);
				expect(savedConfig(harness).pageTools).toBe(true);
				const downloading = await feed.until(
					(status) =>
						status.state === "downloading" && status.receivedBytes > 0,
					onFrom,
				);

				// Off again: the status shows off, and the download carries on.
				const offFrom = feed.seen.length;
				await setPageTools(browser, false);
				expect(savedConfig(harness).pageTools).toBe(false);
				// Progress already on the wire may land first.
				await feed.until(({ state }) => state === "off", offFrom);
				held.release();

				const againFrom = feed.seen.length;
				await setPageTools(browser, true);
				const ready = await feed.until(isReady, againFrom);
				expectInstalled(harness, ready);
				expect(requests).toEqual([archivePath]);
				return { downloading, ready };
			},
		);
	});

	it("retries a failing download a bounded number of times, and Retry starts the attempts over", async () => {
		serve = whole(corrupt);
		await scenario(
			"retry",
			{ mirror: true, pageTools: true },
			async ({ harness, browser, feed }) => {
				const first = await feed.until(finallyFailed);
				expect(first).toMatchObject({
					reason: "the download does not match the pinned SHA-256",
					failures: ATTEMPTS,
				});
				expect(requests).toHaveLength(ATTEMPTS);

				const retryFrom = feed.seen.length;
				await Effect.runPromise(browser.rpc.RetryPageBrowserInstall({}));
				const restarted = await feed.until(
					(status) =>
						isFailed(status) &&
						status.failures === 1 &&
						status.nextAttemptAt !== null,
					retryFrom,
				);
				const second = await feed.until(
					finallyFailed,
					feed.seen.indexOf(restarted, retryFrom) + 1,
				);
				expect(second).toMatchObject({ failures: ATTEMPTS });
				expect(requests).toHaveLength(2 * ATTEMPTS);

				serve = whole(good);
				const recoverFrom = feed.seen.length;
				await Effect.runPromise(browser.rpc.RetryPageBrowserInstall({}));
				const ready = await feed.until(isReady, recoverFrom);
				expectInstalled(harness, ready);
				expect(requests).toHaveLength(2 * ATTEMPTS + 1);
				return { first, restarted, second, ready };
			},
		);
	});

	it("never downloads at boot or on Retry in a test daemon given no mirror", async () => {
		await scenario(
			"no-mirror",
			{ mirror: false, pageTools: true },
			async ({ browser, feed }) => {
				expect(await feed.at(0)).toEqual({ state: "not-installed" });
				// Settings are followed as at boot; the frame it republishes is
				// still the state boot left, and what Retry left.
				await Effect.runPromise(browser.rpc.RetryPageBrowserInstall({}));
				const from = feed.seen.length;
				await setPageTools(browser, true);
				expect(await feed.at(from)).toEqual({ state: "not-installed" });
				expect(feed.seen.every(({ state }) => state === "not-installed")).toBe(
					true,
				);
				return {};
			},
		);
	});
});
