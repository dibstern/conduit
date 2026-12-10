// Page Browser tab leases (conduit-test-6zn97.2) on the real pinned
// chrome-headless-shell. What this must catch:
// - a lease takes a job slot, so html_preview jobs queue behind open tabs;
// - the idle clock runs while a lease is held, and closes its pages;
// - the browser stays up after the last lease and job end, or stops while a
//   job still runs after the last lease ended;
// - a crash leaves a lease unsignalled, or the next lease gets the dead browser;
// - a lease's page reaches loopback around its proxy, even with Playwright's
//   PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK set;
// - a policy's refusal goes unreported, or its Connect goes unhonoured;
// - with page tools off, a fresh daemon downloads nothing, or refuses a lease.
// Writes test-results/6zn97-2-tab-leases/report.json.
import { execFileSync } from "node:child_process";
import {
	createReadStream,
	existsSync,
	mkdirSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import {
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	PubSub,
	Ref,
	Schema,
	Scope,
} from "effect";
import type { BrowserContext, Page } from "playwright-core";
import { afterAll, beforeAll, expect } from "vitest";
import { DaemonConfigFileLive } from "../../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { makePageBrowserInstallLive } from "../../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import { makePageBrowserLive } from "../../../src/lib/domain/daemon/Layers/page-browser-layer.js";
import { makeDaemonConfigFromOptions } from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import { PageBrowser } from "../../../src/lib/domain/daemon/Services/page-browser.js";
import { PageBrowserInstall } from "../../../src/lib/domain/daemon/Services/page-browser-install.js";
import type {
	ProxyDecision,
	ProxyPolicy,
} from "../../../src/lib/domain/daemon/Services/public-proxy.js";
import {
	archiveUrl,
	CHROME_FOR_TESTING_DOWNLOADS,
	chromeForTestingPlatform,
} from "../../../src/lib/page-browser/chrome-for-testing.js";
import { CHROME_HEADLESS_SHELL } from "../../../src/lib/page-browser/chrome-headless-shell-pin.js";
import { createDaemonProject } from "../../helpers/in-process-daemon.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";

const REPORTS = join(process.cwd(), "test-results", "6zn97-2-tab-leases");
const PLATFORM = chromeForTestingPlatform(process.platform, process.arch);
const IDLE_SHUTDOWN_MS = 1_500;

const report: Record<string, unknown> = {
	ticket: "conduit-test-6zn97.2",
	platform: `${process.platform}-${process.arch}`,
};
let executable = "";

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

afterAll(() => {
	mkdirSync(REPORTS, { recursive: true });
	writeFileSync(
		join(REPORTS, "report.json"),
		`${JSON.stringify(report, null, "\t")}\n`,
	);
});

const browserLayer = (configDir: string) =>
	makePageBrowserLive(configDir, { idleShutdownMs: IDLE_SHUTDOWN_MS }).pipe(
		Layer.provide(
			makePageBrowserInstallLive(configDir).pipe(
				Layer.provide(
					DaemonSettingsLive(
						makeDaemonConfigFromOptions({ pageBrowserPath: executable }),
					).pipe(Layer.provide(DaemonConfigFileLive(configDir))),
				),
			),
		),
	);

const testRoot = Effect.acquireRelease(
	Effect.promise(() => mkdtemp(join(tmpdir(), "page-browser-leases-"))),
	(root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
);

// ─── Processes ───────────────────────────────────────────────────────────────

const LaunchRecord = Schema.fromJsonString(
	Schema.Struct({ browser: Schema.Struct({ pid: Schema.Number }) }),
);

/** The browser pids in the launch records the Page Browser keeps. */
const recordedPids = (configDir: string) =>
	Effect.promise(async () => {
		const dir = join(configDir, "page-browser", "processes");
		const names = await readdir(dir).catch(() => []);
		return Promise.all(
			names.map(
				async (name) =>
					Schema.decodeUnknownSync(LaunchRecord)(
						await readFile(join(dir, name), "utf8"),
					).browser.pid,
			),
		);
	});

/** The one running browser's pid. */
const browserPid = (configDir: string) =>
	recordedPids(configDir).pipe(
		Effect.map((pids) => {
			expect(pids).toHaveLength(1);
			return pids[0] ?? 0;
		}),
	);

const alive = (pid: number) => {
	try {
		const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
			encoding: "utf8",
		}).trim();
		return state !== "" && !state.startsWith("Z");
	} catch {
		return false;
	}
};

/** Polls `check` every 100 ms; the milliseconds it took, or null after `timeoutMs`. */
const waitUntil = (check: () => boolean, timeoutMs: number) =>
	Effect.gen(function* () {
		const start = Date.now();
		while (!check()) {
			if (Date.now() - start > timeoutMs) return null;
			yield* Effect.sleep("100 millis");
		}
		return Date.now() - start;
	});

// ─── Jobs, pages and policies ────────────────────────────────────────────────

const blank = (body: string) => ({
	viewport: { width: 480, height: 320 },
	colorScheme: "light" as const,
	document: { body, headers: {} },
});

const textJob = (text: string) => ({
	...blank(`<p>${text}</p>`),
	run: (page: Page, url: string) =>
		Effect.tryPromise(async () => {
			await page.goto(url);
			return page.textContent("p");
		}),
});

/** Loads a page, signals `started`, then waits on the page until interrupted. */
const hangJob = (started: Deferred.Deferred<void>) => ({
	...blank("<p>hang</p>"),
	run: (page: Page, url: string) =>
		Effect.tryPromise(() => page.goto(url)).pipe(
			Effect.andThen(Deferred.succeed(started, undefined)),
			Effect.andThen(
				Effect.tryPromise(() =>
					page.waitForFunction("false", undefined, {
						timeout: 0,
						polling: 250,
					}),
				),
			),
		),
});

/** A page with content of its own, so it needs no network. */
const heldPage = (context: BrowserContext, text: string) =>
	Effect.promise(async () => {
		const page = await context.newPage();
		await page.setContent(`<p>${text}</p>`);
		return page;
	});

const readHeld = (page: Page) =>
	Effect.promise(() => page.textContent("p").catch((error) => String(error)));

/** Opens `url` in a new page of the lease: its body text, or why it failed. */
const visit = (context: BrowserContext, url: string) =>
	Effect.promise(async () => {
		const page = await context.newPage();
		try {
			await page.goto(url, { timeout: 10_000 });
			return { text: await page.textContent("body") };
		} catch (error) {
			return {
				error: (error instanceof Error ? error.message : String(error)).split(
					"\n",
				)[0],
			};
		} finally {
			await page.close();
		}
	});

const decide =
	<Reason extends string>(
		decision: ProxyDecision<Reason>,
	): ProxyPolicy<Reason> =>
	() =>
		Effect.succeed(decision);
const refuseAll = decide({ _tag: "Refuse", reason: "refused-by-test" });

/** Everything queued on `subscription`, without waiting for more. */
const drain = <A>(subscription: PubSub.Subscription<A>) =>
	PubSub.remaining(subscription).pipe(
		Effect.flatMap((count) =>
			count === 0
				? Effect.succeed<ReadonlyArray<A>>([])
				: PubSub.takeAll(subscription),
		),
	);

/** A real HTTP server on 127.0.0.1 that counts the connections it accepts. */
const loopbackServer = Effect.acquireRelease(
	Effect.callback<
		{
			readonly server: Server;
			readonly port: number;
			readonly connections: () => number;
		},
		Error
	>((resume) => {
		let connections = 0;
		const server = createServer((_request, response) =>
			response.end("LOOPBACK-SERVER"),
		);
		server.on("connection", () => {
			connections++;
		});
		server.once("error", (error) => resume(Effect.fail(error)));
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			resume(
				Effect.succeed({
					server,
					port:
						typeof address === "object" && address !== null ? address.port : 0,
					connections: () => connections,
				}),
			);
		});
	}),
	({ server }) =>
		Effect.callback<void>((resume) => {
			server.closeAllConnections();
			server.close(() => resume(Effect.void));
		}),
);

/** Sets an environment variable until the scope closes. */
const withEnv = (name: string, value: string) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const before = process.env[name];
			process.env[name] = value;
			return before;
		}),
		(before) =>
			Effect.sync(() => {
				if (before === undefined) delete process.env[name];
				else process.env[name] = before;
			}),
	);

// ─── Scenarios ───────────────────────────────────────────────────────────────

describe("page browser tab leases", () => {
	it.live(
		"two jobs run at once with three leases open",
		() =>
			Effect.gen(function* () {
				const configDir = yield* testRoot;
				yield* Effect.gen(function* () {
					const browser = yield* PageBrowser;
					const leases = yield* Effect.forEach([1, 2, 3], () =>
						browser.lease(refuseAll),
					);
					yield* Effect.forEach(leases, ({ context }, n) =>
						heldPage(context, `lease ${n}`),
					);
					const starts = [
						yield* Deferred.make<void>(),
						yield* Deferred.make<void>(),
					];
					const jobs = yield* Effect.forEach(starts, (started) =>
						Effect.forkChild(browser.run(hangJob(started))),
					);
					const bothStarted = yield* Effect.all(
						starts.map(Deferred.await),
					).pipe(Effect.timeoutOption("20 seconds"));
					yield* Fiber.interruptAll(jobs);
					const pids = yield* recordedPids(configDir);
					report["concurrency"] = {
						leasesOpen: leases.length,
						jobsRunningAtOnce: Option.isSome(bothStarted) ? 2 : "fewer",
						browsers: pids.length,
					};
					expect(Option.isSome(bothStarted)).toBe(true);
					expect(pids).toHaveLength(1);
				}).pipe(Effect.scoped, Effect.provide(browserLayer(configDir)));
			}),
		60_000,
	);

	it.live(
		"a held lease outlives the idle time; the browser stops once the last lease and job end, and the next lease starts a new one",
		() =>
			Effect.gen(function* () {
				const configDir = yield* testRoot;
				yield* Effect.gen(function* () {
					const browser = yield* PageBrowser;
					const scope = yield* Scope.make();
					const lease = yield* browser
						.lease(refuseAll)
						.pipe(Scope.provide(scope));
					const page = yield* heldPage(lease.context, "held");
					const firstPid = yield* browserPid(configDir);
					// A job ending while the lease is held starts no idle clock.
					const job = yield* browser.run(textJob("job"));
					yield* Effect.sleep(IDLE_SHUTDOWN_MS * 2);
					const heldAfterIdle = yield* readHeld(page);
					const pidAfterIdle = yield* browserPid(configDir);
					const aliveAfterIdle = alive(firstPid);

					// A job running when the last lease ends holds the browser on.
					const started = yield* Deferred.make<void>();
					const running = yield* Effect.forkChild(
						browser.run(hangJob(started)),
					);
					yield* Deferred.await(started);
					yield* Scope.close(scope, Exit.void);
					yield* Effect.sleep(IDLE_SHUTDOWN_MS * 2);
					const aliveWhileJobRuns = alive(firstPid);
					yield* Fiber.interrupt(running);
					const stoppedAfterMs = yield* waitUntil(
						() => !alive(firstPid),
						15_000,
					);
					// The launch record goes just after the process exits.
					yield* waitUntil(
						() =>
							readdirSync(join(configDir, "page-browser", "processes"))
								.length === 0,
						5_000,
					);
					const recordsWhenIdle = (yield* recordedPids(configDir)).length;

					const next = yield* browser.lease(refuseAll);
					const nextPage = yield* readHeld(
						yield* heldPage(next.context, "next"),
					);
					const nextPid = yield* browserPid(configDir);
					report["idle"] = {
						idleShutdownMs: IDLE_SHUTDOWN_MS,
						job: job.value,
						heldAfterIdle,
						samePidAfterIdle: pidAfterIdle === firstPid,
						aliveAfterIdle,
						aliveWhileJobRunsAfterLastLease: aliveWhileJobRuns,
						stoppedAfterJobEndedMs: stoppedAfterMs,
						recordsWhenIdle,
						nextLeasePage: nextPage,
						nextPidDiffers: nextPid !== firstPid,
					};
					expect(job.value).toBe("job");
					expect(heldAfterIdle).toBe("held");
					expect(pidAfterIdle).toBe(firstPid);
					expect(aliveAfterIdle).toBe(true);
					expect(aliveWhileJobRuns).toBe(true);
					expect(stoppedAfterMs).not.toBeNull();
					expect(stoppedAfterMs ?? 0).toBeGreaterThanOrEqual(
						IDLE_SHUTDOWN_MS - 200,
					);
					expect(recordsWhenIdle).toBe(0);
					expect(nextPage).toBe("next");
					expect(nextPid).not.toBe(firstPid);
				}).pipe(Effect.scoped, Effect.provide(browserLayer(configDir)));
			}),
		60_000,
	);

	it.live(
		"killing the browser signals crashed on every live lease, and the next lease relaunches",
		() =>
			Effect.gen(function* () {
				const configDir = yield* testRoot;
				yield* Effect.gen(function* () {
					const browser = yield* PageBrowser;
					const scope = yield* Scope.make();
					const leases = yield* Effect.forEach([1, 2, 3], () =>
						browser.lease(refuseAll).pipe(Scope.provide(scope)),
					);
					yield* Effect.forEach(leases, ({ context }, n) =>
						heldPage(context, `lease ${n}`),
					);
					const firstPid = yield* browserPid(configDir);
					const signalled = yield* Ref.make(0);
					const all = yield* Effect.forkChild(
						Effect.forEach(
							leases,
							({ crashed }) =>
								crashed.pipe(
									Effect.andThen(Ref.update(signalled, (n) => n + 1)),
								),
							{ concurrency: "unbounded" },
						),
					);
					yield* Effect.sleep("500 millis");
					const beforeKill = yield* Ref.get(signalled);
					const killedAt = Date.now();
					process.kill(firstPid, "SIGKILL");
					const joined = yield* Fiber.join(all).pipe(
						Effect.timeoutOption("10 seconds"),
					);
					const signalledAfterMs = Date.now() - killedAt;
					const afterKill = yield* Ref.get(signalled);
					yield* Scope.close(scope, Exit.void);

					const next = yield* browser.lease(refuseAll);
					const nextPage = yield* readHeld(
						yield* heldPage(next.context, "relaunched"),
					);
					const nextPid = yield* browserPid(configDir);
					report["crash"] = {
						leases: leases.length,
						signalledBeforeKill: beforeKill,
						signalledAfterKill: afterKill,
						signalledAfterMs,
						nextLeasePage: nextPage,
						nextPidDiffers: nextPid !== firstPid,
					};
					expect(beforeKill).toBe(0);
					expect(Option.isSome(joined)).toBe(true);
					expect(afterKill).toBe(3);
					expect(signalledAfterMs).toBeLessThan(5_000);
					expect(nextPage).toBe("relaunched");
					expect(nextPid).not.toBe(firstPid);
					expect(alive(firstPid)).toBe(false);
				}).pipe(Effect.scoped, Effect.provide(browserLayer(configDir)));
			}),
		60_000,
	);

	it.live(
		"a lease whose policy refuses everything cannot reach a loopback server; its policy decides each connection",
		() =>
			Effect.gen(function* () {
				const configDir = yield* testRoot;
				const server = yield* loopbackServer;
				// Without the explicit bypass rule this sends loopback around the proxy.
				yield* withEnv(
					"PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK",
					"1",
				);
				yield* Effect.gen(function* () {
					const browser = yield* PageBrowser;
					const probe = <Reason extends string>(
						policy: ProxyPolicy<Reason>,
						host: string,
					) =>
						Effect.gen(function* () {
							const lease = yield* browser.lease(policy);
							const refusals = yield* lease.refusals;
							const before = server.connections();
							const outcome = yield* visit(
								lease.context,
								`http://${host}:${server.port}/`,
							);
							return {
								host,
								...outcome,
								connections: server.connections() - before,
								refusals: (yield* drain(refusals)).map(({ host, reason }) => ({
									host,
									reason,
								})),
							};
						}).pipe(Effect.scoped);

					const refused = yield* Effect.forEach(
						["127.0.0.1", "localhost", "[::1]"],
						(host) => probe(refuseAll, host),
					);
					const publicRules = yield* probe(
						decide({ _tag: "Public" }),
						"127.0.0.1",
					);
					// The server listens on 127.0.0.1 only, so reaching it through
					// [::1] shows the vouched address was used, not the one asked for.
					const connected = yield* probe(
						decide({ _tag: "Connect", address: "127.0.0.1" }),
						"[::1]",
					);
					report["policy"] = { refused, publicRules, connected };
					for (const outcome of refused) {
						expect(outcome.text).toBeUndefined();
						expect(outcome.connections).toBe(0);
						expect(outcome.refusals).toContainEqual({
							host: outcome.host.replace(/^\[|\]$/g, ""),
							reason: "refused-by-test",
						});
					}
					expect(publicRules.connections).toBe(0);
					expect(publicRules.refusals).toEqual([
						{ host: "127.0.0.1", reason: "loopback" },
					]);
					expect(connected).toMatchObject({
						text: "LOOPBACK-SERVER",
						refusals: [],
					});
					expect(connected.connections).toBeGreaterThan(0);
				}).pipe(Effect.provide(browserLayer(configDir)));
			}),
		60_000,
	);
});

// ─── A fresh daemon with page tools off ──────────────────────────────────────

const ARCHIVE_CACHE = join(
	process.cwd(),
	"node_modules",
	".cache",
	"conduit-page-browser-archive",
);

/** The pinned archive, fetched from Chrome for Testing once and kept for later runs. */
const pinnedArchive = async (platform: string) => {
	const { version } = CHROME_HEADLESS_SHELL;
	const file = join(ARCHIVE_CACHE, `${version}-${platform}.zip`);
	if (existsSync(file)) return file;
	const response = await fetch(
		archiveUrl(CHROME_FOR_TESTING_DOWNLOADS, version, platform),
	);
	if (!response.ok)
		throw new Error(`could not fetch the pinned archive: ${response.status}`);
	mkdirSync(ARCHIVE_CACHE, { recursive: true });
	writeFileSync(`${file}.partial`, Buffer.from(await response.arrayBuffer()));
	await rename(`${file}.partial`, file);
	return file;
};

describe.skipIf(PLATFORM === undefined)("page browser at daemon start", () => {
	// test-waits-allow timeout-override: the first run fetches the pinned archive (about 100 MB).
	it(
		"with page tools off, a fresh daemon downloads the pinned browser and a tab lease opens",
		async () => {
			const platform = PLATFORM ?? "";
			const archive = await pinnedArchive(platform);
			const path = archiveUrl("", CHROME_HEADLESS_SHELL.version, platform);
			const requests: string[] = [];
			const mirror = createServer((request, response) => {
				requests.push(request.url ?? "");
				if (request.url !== path) response.writeHead(404).end();
				else {
					response.writeHead(200, { "content-length": statSync(archive).size });
					createReadStream(archive).pipe(response);
				}
			});
			await new Promise<void>((resolve) =>
				mirror.listen(0, "127.0.0.1", resolve),
			);
			const address = mirror.address();
			const port =
				typeof address === "object" && address !== null ? address.port : 0;
			process.env["CONDUIT_TEST_PAGE_BROWSER_MIRROR"] = JSON.stringify({
				downloadBase: `http://127.0.0.1:${port}`,
				pin: CHROME_HEADLESS_SHELL,
			});
			const project = await createDaemonProject("chat-simple", {
				pageTools: false,
			}).finally(() => {
				delete process.env["CONDUIT_TEST_PAGE_BROWSER_MIRROR"];
			});
			try {
				const evidence = await project.run(
					Effect.gen(function* () {
						const config = yield* (yield* DaemonSettings).get;
						const lease = yield* (yield* PageBrowser).lease(refuseAll);
						const page = yield* readHeld(
							yield* heldPage(lease.context, "leased"),
						);
						// The status shows the install, not the page tools switch.
						const { state: status } = yield* (yield* PageBrowserInstall).status;
						return { pageTools: config.pageTools, status, page };
					}).pipe(Effect.scoped),
				);
				const installed = await readdir(
					join(project.configDir, "page-browser"),
				);
				report["pageToolsOff"] = { ...evidence, requests, installed };
				expect(evidence).toEqual({
					pageTools: false,
					status: "ready",
					page: "leased",
				});
				expect(requests).toEqual([path]);
				expect(installed).toContain(CHROME_HEADLESS_SHELL.version);
			} finally {
				await project.stop();
				mirror.closeAllConnections();
				mirror.close();
			}
		},
		PAGE_BROWSER_INSTALL_TIMEOUT_MS,
	);
});
