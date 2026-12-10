// Page Browser E2E (conduit-test-1h0n3.7) with the real pinned
// chrome-headless-shell, installed once through the ticket-3 installer into
// node_modules/.cache/conduit-page-browser. Covers the lifecycle (queue and
// budgets, cancellation, idle stop, crash relaunch, orphan cleanup after a
// killed daemon, sandbox refusal, a job during an install) and network probes
// through the real browser. Writes
// test-results/1h0n3-7-page-browser/lifecycle-report.json and screenshots.
import { execFileSync, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { promises as dns } from "node:dns";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, expect } from "vitest";
import {
	PAGE_BROWSER_MAX_CONCURRENT_JOBS,
	PAGE_BROWSER_MAX_QUEUE_WAIT_MS,
	PAGE_BROWSER_MAX_WAITING_CALLS,
	PAGE_CSP,
	PAGE_INSTALL_WAIT_MS,
	PAGE_LOAD_BUDGET_MS,
	PAGE_ROUTE_HEADERS,
} from "../../../src/lib/contracts/page-constants.js";
import { DaemonConfigFileLive } from "../../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import {
	makePageBrowserInstallLive,
	type PageBrowserInstallOptions,
} from "../../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import {
	makePageBrowserLive,
	type PageBrowserOptions,
} from "../../../src/lib/domain/daemon/Layers/page-browser-layer.js";
import { makeDaemonConfigFromOptions } from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { PageBrowser } from "../../../src/lib/domain/daemon/Services/page-browser.js";
import { PageBrowserInstall } from "../../../src/lib/domain/daemon/Services/page-browser-install.js";
import { ProcessMember } from "../../../src/lib/provider/runner/process-identity.js";
import { makeProductionProcessTable } from "../../../src/lib/provider/runner/process-table.js";

const REPORTS = join(process.cwd(), "test-results", "1h0n3-7-page-browser");
const CACHE = join(
	process.cwd(),
	"node_modules",
	".cache",
	"conduit-page-browser",
);
const CHILD = fileURLToPath(
	new URL("../../fixtures/page-browser-child.ts", import.meta.url),
);
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const DOCUMENT_URL = "http://conduit-page.localhost/";

const report: Record<string, unknown> = {
	ticket: "conduit-test-1h0n3.7",
	platform: `${process.platform}-${process.arch}`,
};
let executable = "";

const shot = (name: string, png: Buffer) => {
	mkdirSync(REPORTS, { recursive: true });
	writeFileSync(join(REPORTS, name), png);
	return relative(process.cwd(), join(REPORTS, name));
};

// ─── Layers ──────────────────────────────────────────────────────────────────

const installLayer = (
	configDir: string,
	pageBrowserPath?: string,
	options: PageBrowserInstallOptions = {},
) =>
	makePageBrowserInstallLive(configDir, options).pipe(
		Layer.provide(
			DaemonSettingsLive(
				makeDaemonConfigFromOptions(
					pageBrowserPath === undefined ? {} : { pageBrowserPath },
				),
			).pipe(Layer.provide(DaemonConfigFileLive(configDir))),
		),
	);

/** The Page Browser on `configDir`, launching `pageBrowserPath` (the installed shell by default). */
const browserLayer = (
	configDir: string,
	options: PageBrowserOptions & {
		readonly pageBrowserPath?: string | null;
		readonly install?: PageBrowserInstallOptions;
	} = {},
) => {
	const { pageBrowserPath = executable, install, ...browser } = options;
	return makePageBrowserLive(configDir, browser).pipe(
		Layer.provide(
			installLayer(configDir, pageBrowserPath ?? undefined, install),
		),
	);
};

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
	report["executable"] = relative(process.cwd(), executable);
}, 900_000);

afterAll(() => {
	mkdirSync(REPORTS, { recursive: true });
	writeFileSync(
		join(REPORTS, "lifecycle-report.json"),
		`${JSON.stringify(report, null, "\t")}\n`,
	);
});

/** A new empty directory for one scenario, removed afterwards. */
const testRoot = Effect.acquireRelease(
	Effect.promise(() => mkdtemp(join(tmpdir(), "page-browser-7-"))),
	(root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
);

// ─── Processes ───────────────────────────────────────────────────────────────

const LaunchRecord = Schema.fromJsonString(
	Schema.Struct({
		browser: Schema.Struct({ pid: Schema.Number }),
		group: Schema.optionalKey(Schema.Number),
		owner: Schema.Struct({ pid: Schema.Number }),
	}),
);

const recordsDir = (configDir: string) =>
	join(configDir, "page-browser", "processes");

/** The launch records the Page Browser keeps for `configDir`. */
const recordsOf = (configDir: string) =>
	Effect.promise(async () => {
		const dir = recordsDir(configDir);
		const names = (await readdir(dir).catch(() => [])).sort();
		return Promise.all(
			names.map(async (name) => ({
				name,
				...Schema.decodeUnknownSync(LaunchRecord)(
					await readFile(join(dir, name), "utf8"),
				),
			})),
		);
	});

/** The one running browser's process id, from its launch record. */
const browserPid = (configDir: string) =>
	recordsOf(configDir).pipe(
		Effect.map((records) => {
			expect(records).toHaveLength(1);
			return records[0]?.browser.pid ?? 0;
		}),
	);

const ps = (...args: string[]) => {
	try {
		return execFileSync("ps", args, { encoding: "utf8" });
	} catch {
		return "";
	}
};
const processState = (pid: number) =>
	ps("-o", "stat=", "-p", String(pid)).trim();
const alive = (pid: number) => {
	const state = processState(pid);
	return state !== "" && !state.startsWith("Z");
};
/** Live processes in process group `pgid`. */
const groupMembers = (pgid: number) =>
	ps("-A", "-o", "pid=,pgid=,stat=")
		.split("\n")
		.map((line) => line.trim().split(/\s+/))
		.filter(
			([pid, group, state]) =>
				pid !== undefined &&
				Number(group) === pgid &&
				state !== undefined &&
				!state.startsWith("Z"),
		)
		.map(([pid]) => Number(pid));
/** The switches that decide the sandbox and the network path. */
const switchesOf = (pid: number) =>
	ps("-o", "args=", "-p", String(pid))
		.split(/\s+(?=--)/)
		.filter((arg) =>
			/^--(proxy|no-proxy|host-resolver|force-webrtc|no-sandbox|disable-.*sandbox|block-new)/.test(
				arg,
			),
		);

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

const cdpBrowserPid = async (browser: Browser) => {
	const session = await browser.newBrowserCDPSession();
	const { processInfo } = await session.send("SystemInfo.getProcessInfo");
	await session.detach();
	return processInfo.find((entry) => entry.type === "browser")?.id ?? 0;
};

// ─── Jobs ────────────────────────────────────────────────────────────────────

const blank = (body: string, colorScheme: "light" | "dark" = "light") => ({
	viewport: { width: 480, height: 320 },
	colorScheme,
	document: { body, headers: {} },
});

/** Loads a page with one paragraph and reads it back. */
const textJob = (
	text: string,
	onStart: Effect.Effect<unknown> = Effect.void,
) => ({
	...blank(`<p>${text}</p>`),
	run: (page: Page, url: string) =>
		onStart.pipe(
			Effect.andThen(
				Effect.tryPromise(async () => {
					await page.goto(url);
					return page.textContent("p");
				}),
			),
		),
});

/** Loads a page, runs `onStarted`, then waits on the page until the job ends. */
const hangJob = (onStarted: Effect.Effect<unknown> = Effect.void) => ({
	...blank("<p>hang</p>"),
	run: (page: Page, url: string) =>
		Effect.tryPromise(() => page.goto(url)).pipe(
			Effect.andThen(onStarted),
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

interface Outcome<A> {
	readonly tag: string;
	readonly value?: A;
	readonly reason?: string;
	readonly ms: number;
}

/** How a call ended: "ok" or the failure's tag, with any reason and the time taken. */
const settle = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<Outcome<A>> =>
	Effect.gen(function* () {
		const start = Date.now();
		const result = yield* Effect.result(effect);
		const ms = Date.now() - start;
		if (result._tag === "Success")
			return { tag: "ok", value: result.success, ms };
		const failure: unknown = result.failure;
		if (typeof failure !== "object" || failure === null)
			return { tag: String(failure), ms };
		return {
			tag: "_tag" in failure ? String(failure._tag) : String(failure),
			ms,
			...("reason" in failure && typeof failure.reason === "string"
				? { reason: failure.reason }
				: {}),
		};
	});

// ─── Network probes ──────────────────────────────────────────────────────────

/** A real HTTP server on `host` that counts the connections it accepts. */
const localServer = (host: string) =>
	Effect.acquireRelease(
		Effect.callback<
			{
				readonly server: Server;
				readonly connections: () => number;
				readonly port: number;
			},
			Error
		>((resume) => {
			let connections = 0;
			const server = createServer((_request, response) =>
				response.end("LOCAL-SERVER"),
			);
			server.on("connection", () => {
				connections++;
			});
			server.once("error", (error) => resume(Effect.fail(error)));
			server.listen(0, host, () => {
				const address = server.address();
				resume(
					Effect.succeed({
						server,
						connections: () => connections,
						port:
							typeof address === "object" && address !== null
								? address.port
								: 0,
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

/** A UDP socket on `host` that counts the datagrams it receives. */
const udpSink = (host: string) =>
	Effect.acquireRelease(
		Effect.callback<
			{
				readonly port: number;
				readonly received: () => number;
				readonly close: () => void;
			},
			Error
		>((resume) => {
			let received = 0;
			const socket = createSocket(isIP(host) === 6 ? "udp6" : "udp4");
			socket.on("message", () => {
				received++;
			});
			socket.once("error", (error) => resume(Effect.fail(error)));
			socket.bind(0, host, () =>
				resume(
					Effect.succeed({
						port: socket.address().port,
						received: () => received,
						close: () => socket.close(),
					}),
				),
			);
		}),
		({ close }) => Effect.sync(close),
	);

/** Plain prefix checks, independent of the proxy's classifier. */
const expectedReason = (address: string) => {
	if (
		address === "::1" ||
		address.startsWith("127.") ||
		address === "localhost"
	)
		return "loopback";
	if (address.startsWith("fe80:") || address.startsWith("169.254."))
		return "link-local";
	if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address))
		return "private";
	if (/^f[cd]/i.test(address)) return "private";
	if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address)) return "cgnat";
	return "own-address";
};

const urlHost = (host: string) => (isIP(host) === 6 ? `[${host}]` : host);

// ─── Scenarios ───────────────────────────────────────────────────────────────

describe("page browser", () => {
	it.live(
		"renders light and dark in fresh contexts from the installed pin, served from the made-up origin",
		() =>
			Effect.gen(function* () {
				const versionDir = dirname(dirname(executable));
				const leases = () =>
					readdir(join(versionDir, ".in-use")).catch(() => []);
				const body = `<!doctype html><style>:root{color-scheme:light dark;font:16px system-ui}body{margin:0;padding:24px;background:#fafafa;color:#222}@media (prefers-color-scheme:dark){body{background:#16181d;color:#e8e8e8}}</style><h1>Page Browser</h1><p id="scheme"></p><script>document.getElementById("scheme").textContent = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"</script>`;
				const rendered = yield* Effect.gen(function* () {
					const browser = yield* PageBrowser;
					const render = (colorScheme: "light" | "dark") =>
						browser.run({
							viewport: { width: 520, height: 220 },
							colorScheme,
							document: { body, headers: { ...PAGE_ROUTE_HEADERS } },
							run: (page, url) =>
								Effect.tryPromise(async () => {
									const response = await page.goto(url);
									return {
										url: page.url(),
										csp: response?.headers()["content-security-policy"] ?? null,
										scheme: await page.textContent("#scheme"),
										width: await page.evaluate("innerWidth"),
										background: await page.evaluate(
											"getComputedStyle(document.body).backgroundColor",
										),
										contexts: page.context().browser()?.contexts().length,
										leases: (await leases()).length,
										png: await page.screenshot(),
									};
								}),
						});
					const light = yield* render("light");
					const dark = yield* render("dark");
					const pid = yield* browserPid(CACHE);
					return {
						light: light.value,
						dark: dark.value,
						pid,
						switches: switchesOf(pid),
					};
				}).pipe(Effect.provide(browserLayer(CACHE, { pageBrowserPath: null })));

				const view = (
					{ png, ...rest }: typeof rendered.light,
					name: string,
				) => ({
					...rest,
					screenshot: shot(name, png),
				});
				report["render"] = {
					light: view(rendered.light, "render-light.png"),
					dark: view(rendered.dark, "render-dark.png"),
					browserSwitches: rendered.switches,
					leasesAfterClose: (yield* Effect.promise(leases)).length,
					recordsAfterClose: (yield* recordsOf(CACHE)).length,
					browserAliveAfterClose: alive(rendered.pid),
				};
				for (const [scheme, run] of [
					["light", rendered.light],
					["dark", rendered.dark],
				] as const) {
					expect(run.url).toBe(DOCUMENT_URL);
					expect(run.csp).toBe(PAGE_CSP);
					expect(run.scheme).toBe(scheme);
					expect(run.width).toBe(520);
					// Only the job's own context: never the default one.
					expect(run.contexts).toBe(1);
					expect(run.leases).toBeGreaterThan(0);
				}
				expect(rendered.light.background).not.toBe(rendered.dark.background);
				expect(rendered.switches).toEqual(
					expect.arrayContaining([
						expect.stringMatching(
							/^--proxy-server=socks5:\/\/127\.0\.0\.1:\d+$/,
						),
						"--proxy-bypass-list=<-loopback>",
						"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
					]),
				);
				expect(rendered.switches.some((arg) => /sandbox/.test(arg))).toBe(
					false,
				);
				// Closing the layer, as the daemon does on stop, ends the browser and its lease.
				expect(report["render"]).toMatchObject({
					leasesAfterClose: 0,
					recordsAfterClose: 0,
					browserAliveAfterClose: false,
				});
			}),
		120_000,
	);

	it.live(
		"two jobs run, eight wait, the rest are busy at once; a wait ends busy and a job over budget ends timed out",
		() =>
			Effect.gen(function* () {
				const configDir = yield* testRoot;
				yield* Effect.gen(function* () {
					const browser = yield* PageBrowser;
					yield* browser.run(textJob("warm"));
					const pid = yield* browserPid(configDir);
					const t0 = Date.now();
					const fibers = [];
					for (
						let job = 1;
						job <=
						PAGE_BROWSER_MAX_CONCURRENT_JOBS + PAGE_BROWSER_MAX_WAITING_CALLS;
						job++
					) {
						let startedAt: number | null = null;
						fibers.push(
							yield* Effect.forkChild(
								settle(
									browser.run(
										hangJob(
											Effect.sync(() => {
												startedAt = Date.now() - t0;
											}),
										),
									),
								).pipe(
									Effect.map(({ tag, reason }) => ({
										job,
										tag,
										...(reason === undefined ? {} : { reason }),
										startedAtMs: startedAt,
										endedAtMs: Date.now() - t0,
									})),
								),
							),
						);
						yield* Effect.sleep("50 millis");
					}
					const overflow = yield* settle(browser.run(textJob("overflow")));
					const jobs = yield* Fiber.joinAll(fibers);
					const after = yield* Effect.all(
						Array.from({ length: 10 }, (_, n) =>
							settle(browser.run(textJob(`after ${n}`))),
						),
						{ concurrency: "unbounded" },
					);
					report["queue"] = {
						overflow: { tag: overflow.tag, ms: overflow.ms },
						jobs,
						tenConcurrentAfterwards: after.map(({ tag, ms }) => ({ tag, ms })),
						samePidThroughout: (yield* browserPid(configDir)) === pid,
					};

					expect(overflow.tag).toBe("PageBrowserBusy");
					expect(overflow.ms).toBeLessThan(1_000);
					const timedOut = jobs.filter(
						(job) => job.tag === "PageBrowserTimedOut",
					);
					const busy = jobs.filter((job) => job.tag === "PageBrowserBusy");
					expect(timedOut).toHaveLength(4);
					expect(busy).toHaveLength(6);
					for (const job of timedOut) {
						const ran = job.endedAtMs - (job.startedAtMs ?? Number.NaN);
						expect(ran).toBeGreaterThan(PAGE_LOAD_BUDGET_MS - 3_000);
						expect(ran).toBeLessThan(PAGE_LOAD_BUDGET_MS + 5_000);
					}
					for (const job of busy) {
						expect(job.startedAtMs).toBeNull();
						expect(job.endedAtMs).toBeGreaterThanOrEqual(
							PAGE_BROWSER_MAX_QUEUE_WAIT_MS,
						);
						expect(job.endedAtMs).toBeLessThan(
							PAGE_BROWSER_MAX_QUEUE_WAIT_MS + 5_000,
						);
					}
					// Timeouts and waits leak neither queue places nor slots, and keep the browser.
					expect(after.map(({ tag }) => tag)).toEqual(Array(10).fill("ok"));
					expect(report["queue"]).toMatchObject({ samePidThroughout: true });
				}).pipe(Effect.provide(browserLayer(configDir)));
			}),
		150_000,
	);

	it.live(
		"a cancelled job frees its slot at once, and cancelled waiters free their places",
		() =>
			Effect.gen(function* () {
				const configDir = yield* testRoot;
				yield* Effect.gen(function* () {
					const browser = yield* PageBrowser;
					const running = () =>
						Effect.gen(function* () {
							const started = yield* Deferred.make<void>();
							const fiber = yield* Effect.forkChild(
								browser.run(hangJob(Deferred.succeed(started, undefined))),
							);
							yield* Deferred.await(started);
							return fiber;
						});
					const first = yield* running();
					const second = yield* running();
					let queuedStartedAt: number | null = null;
					const queued = yield* Effect.forkChild(
						settle(
							browser.run(
								textJob(
									"queued",
									Effect.sync(() => {
										queuedStartedAt = Date.now();
									}),
								),
							),
						),
					);
					yield* Effect.sleep("1 second");
					const startedBeforeCancel = queuedStartedAt !== null;
					const cancelledAt = Date.now();
					yield* Fiber.interrupt(first);
					const interruptMs = Date.now() - cancelledAt;
					const queuedOutcome = yield* Fiber.join(queued);
					const slotFreedMs = (queuedStartedAt ?? Number.NaN) - cancelledAt;

					// Fill every place, cancel the waiters, then the running jobs.
					const third = yield* running();
					const waiters = yield* Effect.forEach(
						Array.from({ length: PAGE_BROWSER_MAX_WAITING_CALLS }, (_, n) => n),
						(n) => Effect.forkChild(browser.run(textJob(`waiter ${n}`))),
					);
					yield* Effect.sleep("300 millis");
					const whenFull = yield* settle(browser.run(textJob("full")));
					yield* Fiber.interruptAll(waiters);
					yield* Fiber.interruptAll([second, third]);
					const after = yield* Effect.all(
						Array.from({ length: 10 }, (_, n) =>
							settle(browser.run(textJob(`after ${n}`))),
						),
						{ concurrency: "unbounded" },
					);
					report["cancel"] = {
						queuedStartedBeforeCancel: startedBeforeCancel,
						interruptReturnedAfterMs: interruptMs,
						queuedJobStartedAfterCancelMs: slotFreedMs,
						queuedJob: queuedOutcome.tag,
						callWhileFull: whenFull.tag,
						tenConcurrentAfterCancels: after.map(({ tag }) => tag),
					};
					expect(startedBeforeCancel).toBe(false);
					expect(queuedOutcome).toMatchObject({
						tag: "ok",
						value: { value: "queued" },
					});
					expect(slotFreedMs).toBeLessThan(1_500);
					expect(whenFull.tag).toBe("PageBrowserBusy");
					expect(after.map(({ tag }) => tag)).toEqual(Array(10).fill("ok"));
				}).pipe(Effect.provide(browserLayer(configDir)));
			}),
		90_000,
	);

	it.live(
		"an idle browser stops after the idle time and the next job starts a new one",
		() =>
			Effect.gen(function* () {
				const configDir = yield* testRoot;
				const idleShutdownMs = 1_500;
				yield* Effect.gen(function* () {
					const browser = yield* PageBrowser;
					yield* browser.run(textJob("one"));
					const firstPid = yield* browserPid(configDir);
					yield* Effect.sleep("500 millis");
					yield* browser.run(textJob("two"));
					const reusedPid = yield* browserPid(configDir);
					// The browser exits a moment before its record is removed.
					const stoppedAfterMs = yield* waitUntil(
						() =>
							!alive(firstPid) &&
							readdirSync(recordsDir(configDir)).length === 0,
						15_000,
					);
					const recordsWhenIdle = (yield* recordsOf(configDir)).length;
					const next = yield* settle(browser.run(textJob("three")));
					const nextPid = yield* browserPid(configDir);
					report["idle"] = {
						idleShutdownMs,
						firstPid,
						reusedWithinIdleTime: reusedPid === firstPid,
						stoppedAfterMs,
						recordsWhenIdle,
						nextJob: next.tag,
						nextJobLaunchMs: next.ms,
						nextPid,
					};
					expect(reusedPid).toBe(firstPid);
					expect(stoppedAfterMs).not.toBeNull();
					expect(stoppedAfterMs ?? 0).toBeGreaterThanOrEqual(
						idleShutdownMs - 200,
					);
					expect(recordsWhenIdle).toBe(0);
					expect(next.tag).toBe("ok");
					expect(nextPid).not.toBe(firstPid);
				}).pipe(Effect.provide(browserLayer(configDir, { idleShutdownMs })));
			}),
		60_000,
	);

	it.live(
		"a browser killed mid-job ends that job crashed, and one killed between jobs is replaced on the next",
		() =>
			Effect.gen(function* () {
				const configDir = yield* testRoot;
				yield* Effect.gen(function* () {
					const browser = yield* PageBrowser;
					yield* browser.run(textJob("before"));
					const firstPid = yield* browserPid(configDir);
					const started = yield* Deferred.make<void>();
					const job = yield* Effect.forkChild(
						settle(browser.run(hangJob(Deferred.succeed(started, undefined)))),
					);
					yield* Deferred.await(started);
					const killedAt = Date.now();
					process.kill(firstPid, "SIGKILL");
					const crashed = yield* Fiber.join(job);
					const crashReportedAfterMs = Date.now() - killedAt;
					const relaunched = yield* settle(browser.run(textJob("relaunched")));
					const secondPid = yield* browserPid(configDir);

					process.kill(secondPid, "SIGKILL");
					yield* waitUntil(() => !alive(secondPid), 5_000);
					const replaced = yield* settle(browser.run(textJob("replaced")));
					const thirdPid = yield* browserPid(configDir);
					report["crash"] = {
						midJob: {
							pid: firstPid,
							outcome: crashed.tag,
							crashReportedAfterMs,
						},
						nextJob: relaunched.tag,
						relaunchedPid: secondPid,
						betweenJobs: {
							pid: secondPid,
							nextJob: replaced.tag,
							replacedPid: thirdPid,
						},
					};
					expect(crashed.tag).toBe("PageBrowserCrashed");
					expect(crashReportedAfterMs).toBeLessThan(5_000);
					expect(relaunched).toMatchObject({
						tag: "ok",
						value: { value: "relaunched" },
					});
					expect(secondPid).not.toBe(firstPid);
					expect(replaced).toMatchObject({
						tag: "ok",
						value: { value: "replaced" },
					});
					expect(thirdPid).not.toBe(secondPid);
					return thirdPid;
				}).pipe(
					Effect.provide(browserLayer(configDir)),
					Effect.tap((pid) =>
						Effect.sync(() => {
							expect(alive(pid)).toBe(false);
						}),
					),
				);
				expect(yield* recordsOf(configDir)).toEqual([]);
			}),
		90_000,
	);

	it.live(
		"a restarted daemon kills only the browser its killed predecessor left, never a live daemon's or an unrelated one",
		() =>
			Effect.gen(function* () {
				const configDir = yield* testRoot;
				const children: ReturnType<typeof spawn>[] = [];
				yield* Effect.addFinalizer(() =>
					Effect.sync(() => {
						for (const child of children)
							if (child.exitCode === null && child.signalCode === null)
								child.kill("SIGKILL");
					}),
				);
				/** A stand-in daemon on `configDir` with its browser up (test/fixtures/page-browser-child.ts). */
				const startDaemon = Effect.promise(() => {
					const child = spawn(
						process.execPath,
						["--import", TSX, CHILD, configDir, executable],
						{ stdio: ["ignore", "pipe", "pipe"] },
					);
					children.push(child);
					let stderr = "";
					child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
						stderr += chunk;
					});
					return new Promise<{
						readonly pid: number;
						readonly kill: () => void;
					}>((resolve, reject) => {
						child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
							if (chunk.includes('"ready":true'))
								resolve({
									pid: child.pid ?? 0,
									kill: () => child.kill("SIGKILL"),
								});
						});
						child.once("exit", (code, signal) =>
							reject(
								new Error(
									`daemon ${child.pid} ended (${code ?? signal}) before its browser was up: ${stderr.slice(-2000)}`,
								),
							),
						);
					});
				});
				const recordOf = (daemon: number) =>
					recordsOf(configDir).pipe(
						Effect.map((records) => {
							const record = records.find((each) => each.owner.pid === daemon);
							if (record === undefined)
								throw new Error(`no launch record for daemon ${daemon}`);
							return record;
						}),
					);

				// The unrelated Chromium: the same binary, started by this test outside conduit.
				const unrelated = yield* Effect.acquireRelease(
					Effect.promise(() => chromium.launch({ executablePath: executable })),
					(browser) => Effect.promise(() => browser.close()),
				);
				const unrelatedPid = yield* Effect.promise(() =>
					cdpBrowserPid(unrelated),
				);

				const a = yield* startDaemon;
				const recordA = yield* recordOf(a.pid);
				// B starts while A runs: A's browser has a live owner and stays.
				const b = yield* startDaemon;
				const recordB = yield* recordOf(b.pid);
				const aBrowserKeptWhileOwnerLives = alive(recordA.browser.pid);

				// B dies; its browser sees the pipe close and exits by itself.
				b.kill();
				const bBrowserExitedAfterMs = yield* waitUntil(
					() => !alive(recordB.browser.pid),
					10_000,
				);

				// A's browser is stopped, so it cannot notice A die and stays behind.
				process.kill(recordA.browser.pid, "SIGSTOP");
				a.kill();
				yield* waitUntil(() => !alive(a.pid), 5_000);
				yield* Effect.sleep("1 second");
				const aBrowserStateAfterKill = processState(recordA.browser.pid);
				const aGroupBefore = groupMembers(recordA.group ?? -1);

				// A record naming the unrelated browser's process id with another start,
				// owned by daemon A, which is gone.
				const { owner } = Schema.decodeUnknownSync(
					Schema.fromJsonString(Schema.Struct({ owner: ProcessMember })),
				)(readFileSync(join(recordsDir(configDir), recordA.name), "utf8"));
				const table = makeProductionProcessTable(() => {});
				const seen = table.identify([unrelatedPid]).get(unrelatedPid);
				if (seen?.state !== "running")
					throw new Error("the unrelated browser is not running");
				const forged = join(
					recordsDir(configDir),
					`${unrelatedPid}-reused.json`,
				);
				writeFileSync(
					forged,
					JSON.stringify({
						browser: {
							pid: unrelatedPid,
							startTime: "Thu Jan  1 00:00:00 1970",
							...(seen.startKey === undefined
								? {}
								: { startKey: `${seen.startKey.split(":", 1)[0]}:0` }),
						},
						owner,
					}),
				);
				const recordsBeforeRestart = (yield* recordsOf(configDir)).map(
					({ name }) => name,
				);

				const c = yield* startDaemon;
				const recordsAfterRestart = yield* recordsOf(configDir);
				const unrelatedStillWorks = yield* Effect.promise(async () => {
					const context = await unrelated.newContext();
					const page = await context.newPage();
					await page.setContent("<p>unrelated</p>");
					const text = await page.textContent("p");
					await context.close();
					return text === "unrelated";
				});
				report["orphan"] = {
					unrelatedPid,
					daemonA: {
						pid: a.pid,
						browser: recordA.browser.pid,
						group: recordA.group ?? null,
					},
					daemonB: { pid: b.pid, browser: recordB.browser.pid },
					daemonC: { pid: c.pid },
					aBrowserKeptWhileOwnerLives,
					bBrowserExitedOnPipeCloseAfterMs: bBrowserExitedAfterMs,
					aBrowserStateAfterKill,
					aGroupBeforeRestart: aGroupBefore,
					recordsBeforeRestart,
					aBrowserAliveAfterRestart: alive(recordA.browser.pid),
					aGroupAfterRestart: groupMembers(recordA.group ?? -1),
					recordsAfterRestart: recordsAfterRestart.map(({ name, owner }) => ({
						name,
						owner: owner.pid,
					})),
					unrelatedAlive: alive(unrelatedPid),
					unrelatedConnected: unrelated.isConnected(),
					unrelatedStillWorks,
				};
				expect(aBrowserKeptWhileOwnerLives).toBe(true);
				expect(bBrowserExitedAfterMs).not.toBeNull();
				expect(aBrowserStateAfterKill).toMatch(/^T/);
				expect(aGroupBefore).toContain(recordA.browser.pid);
				expect(recordsBeforeRestart).toHaveLength(3);
				expect(alive(recordA.browser.pid)).toBe(false);
				expect(groupMembers(recordA.group ?? -1)).toEqual([]);
				expect(recordsAfterRestart.map(({ owner }) => owner.pid)).toEqual([
					c.pid,
				]);
				expect(alive(unrelatedPid)).toBe(true);
				expect(unrelated.isConnected()).toBe(true);
				expect(unrelatedStillWorks).toBe(true);

				// C's browser follows C out when C is killed.
				const recordC = yield* recordOf(c.pid);
				c.kill();
				yield* waitUntil(() => !alive(recordC.browser.pid), 10_000);
			}),
		120_000,
	);

	it.live(
		"refuses to run a browser whose sandbox cannot start, is turned off, or that skips the proxy",
		() =>
			Effect.gen(function* () {
				const root = yield* testRoot;
				/** A browser path that records its process id, then runs `command`. */
				const wrapper = (name: string, command: string) => {
					const path = join(root, name);
					writeFileSync(
						path,
						`#!/bin/sh\necho $$ > "${path}.pid"\n${command}\n`,
						{
							mode: 0o755,
						},
					);
					return path;
				};
				const wrappers = {
					...(process.platform === "darwin"
						? {
								// Chromium cannot apply its own sandbox inside another one.
								"sandbox unavailable (nested macOS sandbox)": wrapper(
									"nested",
									`exec /usr/bin/sandbox-exec -p '(version 1)(allow default)' '${executable}' "$@"`,
								),
							}
						: {}),
					"sandbox turned off by the binary": wrapper(
						"no-sandbox",
						`exec '${executable}' "$@" --no-sandbox`,
					),
					// Chromium takes single-dash switches too.
					"sandbox turned off by a single-dash switch": wrapper(
						"dash-no-sandbox",
						`exec '${executable}' "$@" -no-sandbox`,
					),
					"proxy switch dropped by the binary": wrapper(
						"no-proxy",
						`for arg; do shift; case "$arg" in --proxy-server=*) ;; *) set -- "$@" "$arg" ;; esac; done\nexec '${executable}' "$@"`,
					),
				};
				const rows: Record<string, unknown> = {};
				for (const [scenario, path] of Object.entries(wrappers)) {
					const configDir = join(
						root,
						`${scenario.split(" ")[0]}-${Object.keys(rows).length}`,
					);
					const outcome = yield* PageBrowser.pipe(
						Effect.flatMap((browser) => settle(browser.run(textJob("never")))),
						Effect.provide(browserLayer(configDir, { pageBrowserPath: path })),
					);
					const pid = Number(readFileSync(`${path}.pid`, "utf8"));
					const goneAfterMs = yield* waitUntil(() => !alive(pid), 10_000);
					rows[scenario] = {
						outcome: outcome.tag,
						reason: outcome.reason ?? null,
						browserPid: pid,
						browserGoneAfterMs: goneAfterMs,
						records: (yield* recordsOf(configDir)).length,
					};
					expect(outcome.tag).toBe("PageBrowserUnavailable");
					expect(goneAfterMs).not.toBeNull();
					expect(rows[scenario]).toMatchObject({ records: 0 });
				}
				report["sandbox"] = rows;
				const reasons = Object.fromEntries(
					Object.entries(rows).map(([scenario, row]) => [
						scenario,
						typeof row === "object" && row !== null && "reason" in row
							? String(row.reason)
							: "",
					]),
				);
				if (process.platform === "darwin")
					expect(reasons["sandbox unavailable (nested macOS sandbox)"]).toMatch(
						/^Chromium's process sandbox could not start on this machine/,
					);
				expect(reasons["sandbox turned off by the binary"]).toMatch(
					/process sandbox turned off \(--no-sandbox\)/,
				);
				expect(reasons["sandbox turned off by a single-dash switch"]).toMatch(
					/process sandbox turned off \(--no-sandbox\)/,
				);
				expect(reasons["proxy switch dropped by the binary"]).toMatch(
					/without conduit's network proxy/,
				);
			}),
		90_000,
	);

	it.live(
		"a job during an install waits the install wait, then answers installing",
		() =>
			Effect.gen(function* () {
				const configDir = yield* testRoot;
				// A mirror that starts the archive and then stalls.
				const mirror = yield* Effect.acquireRelease(
					Effect.promise(
						() =>
							new Promise<Server>((resolve) => {
								const server = createServer((_request, response) => {
									response.writeHead(200, { "content-length": "1000000" });
									response.write(Buffer.alloc(10_000));
								});
								server.listen(0, "127.0.0.1", () => resolve(server));
							}),
					),
					(server) =>
						Effect.sync(() => {
							server.closeAllConnections();
							server.close();
						}),
				);
				const address = mirror.address();
				const port =
					typeof address === "object" && address !== null ? address.port : 0;
				const outcomes = yield* PageBrowser.pipe(
					Effect.flatMap((browser) =>
						Effect.all(
							[
								settle(browser.run(textJob("a"))),
								settle(browser.run(textJob("b"))),
							],
							{
								concurrency: "unbounded",
							},
						),
					),
					Effect.provide(
						browserLayer(configDir, {
							pageBrowserPath: null,
							install: {
								pin: {
									version: "1.0.0",
									archives: {
										linux64: { bytes: 1_000_000, sha256: "0".repeat(64) },
									},
								},
								downloadBase: `http://127.0.0.1:${port}`,
								platform: "linux",
								arch: "x64",
							},
						}),
					),
				);
				report["installing"] = {
					installWaitMs: PAGE_INSTALL_WAIT_MS,
					outcomes,
				};
				for (const outcome of outcomes) {
					expect(outcome.tag).toBe("PageBrowserInstalling");
					expect(outcome.reason).toMatch(/still downloading/);
					expect(outcome.ms).toBeGreaterThanOrEqual(PAGE_INSTALL_WAIT_MS - 100);
					expect(outcome.ms).toBeLessThan(PAGE_INSTALL_WAIT_MS + 5_000);
				}
			}),
		90_000,
	);

	it.live(
		"the browser reaches no loopback, private, CGNAT or host address, and each refusal is reported",
		() =>
			Effect.gen(function* () {
				const own = [
					...new Set(
						Object.values(networkInterfaces())
							.flatMap((entries) => entries ?? [])
							.map((entry) => entry.address)
							// Chromium takes no zone in a URL, so link-local stays with the proxy's own probe.
							.filter((address) => !address.startsWith("fe80:")),
					),
				];
				const bound = yield* Effect.forEach(
					[...new Set(["127.0.0.1", "::1", ...own])],
					(host) =>
						localServer(host).pipe(
							Effect.map((server) => ({ host, ...server })),
						),
				);
				const loopback = bound.find(({ host }) => host === "127.0.0.1");
				const targets = [
					...bound.map(({ host, port }) => ({
						host,
						url: `http://${urlHost(host)}:${port}/`,
					})),
					{
						host: "localhost",
						url: `http://localhost:${loopback?.port ?? 0}/`,
					},
					...[
						"10.0.0.1",
						"172.16.0.1",
						"192.168.0.1",
						"100.64.0.1",
						"169.254.169.254",
					].map((host) => ({ host, url: `http://${host}/` })),
				];
				const publicReachable = yield* Effect.promise(() =>
					dns.lookup("example.com").then(
						() => true,
						() => false,
					),
				);
				const stun = yield* Effect.forEach(
					[
						...new Set([
							"127.0.0.1",
							...own.filter((host) => isIP(host) === 4),
						]),
					],
					(host) =>
						udpSink(host).pipe(Effect.map((sink) => ({ host, ...sink }))),
				);
				const urls = [
					...targets.map(({ url }) => url),
					...(publicReachable ? ["https://example.com/"] : []),
				];
				const body = `<!doctype html><style>body{font:13px ui-monospace,monospace;padding:12px}td{padding:2px 8px}.failed{color:#b00}.loaded{color:#070}</style><h1>Page Browser network probes</h1><table id="rows"></table><script>
window.probes = Promise.all(${JSON.stringify(urls)}.map(async (url) => {
	try { await fetch(url, { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(8000) }); return { url, outcome: "loaded" }; }
	catch (error) { return { url, outcome: "failed", error: String(error) }; }
})).then((rows) => {
	for (const row of rows) {
		const tr = document.createElement("tr");
		tr.className = row.outcome;
		tr.innerHTML = "<td></td><td></td>";
		tr.cells[0].textContent = row.outcome;
		tr.cells[1].textContent = row.url;
		document.getElementById("rows").append(tr);
	}
	return rows;
});
</script>`;
				const probeWebRtc = `(async () => {
	const frame = document.createElement("iframe");
	document.body.append(frame);
	const Borrowed = frame.contentWindow.RTCPeerConnection;
	const result = { page: typeof RTCPeerConnection, pageWebkit: typeof webkitRTCPeerConnection, frame: typeof Borrowed, candidates: [] };
	if (typeof Borrowed !== "function") return result;
	const connection = new Borrowed({ iceServers: [{ urls: ${JSON.stringify(stun.map(({ host, port }) => `stun:${host}:${port}`))} }] });
	connection.onicecandidate = (event) => { if (event.candidate) result.candidates.push(event.candidate.candidate); };
	connection.createDataChannel("probe");
	await connection.setLocalDescription(await connection.createOffer());
	await new Promise((resolve) => setTimeout(resolve, 3000));
	connection.close();
	frame.remove();
	return result;
})()`;
				const probeIsolation = `(async () => ({
	// A job closes any popup its page opens; evaluate counts as a user gesture, so the popup opens first.
	popup: await ((opened) => opened === null ? "blocked" : new Promise((resolve) => { const started = Date.now(); const check = () => opened.closed ? resolve("closed") : Date.now() - started > 2000 ? resolve("opened") : setTimeout(check, 20); check(); }))(window.open("about:blank")),
	// Playwright's block resolves register() with nothing; a real registration resolves with one.
	serviceWorker: navigator.serviceWorker === undefined ? "unavailable" : await navigator.serviceWorker.register("/sw.js").then((registration) => registration === undefined ? "blocked" : "registered", (error) => "refused: " + error.name),
	serviceWorkerRegistrations: navigator.serviceWorker === undefined ? 0 : (await navigator.serviceWorker.getRegistrations()).length,
	geolocation: await new Promise((resolve) => navigator.geolocation.getCurrentPosition(() => resolve("granted"), (error) => resolve("error " + error.code), { timeout: 2000 })),
	notifications: (await navigator.permissions.query({ name: "notifications" })).state,
}))()`;
				const probed = yield* PageBrowser.pipe(
					Effect.flatMap((browser) =>
						browser.run({
							viewport: { width: 900, height: 700 },
							colorScheme: "light",
							document: { body, headers: {} },
							run: (page, url) =>
								Effect.tryPromise(async () => {
									await page.goto(url);
									const rows: unknown = await page.evaluate("window.probes");
									const webrtc: unknown = await page.evaluate(probeWebRtc);
									const isolation: unknown =
										await page.evaluate(probeIsolation);
									const download = page
										.waitForEvent("download", { timeout: 3_000 })
										.then((event) => event.failure())
										.catch(
											(error: unknown) =>
												`no download: ${String(error).split("\n", 1)[0]}`,
										);
									await page.evaluate(
										`(() => { const a = document.createElement("a"); a.href = "data:text/plain,hi"; a.download = "probe.txt"; document.body.append(a); a.click(); })()`,
									);
									const downloaded = await download;
									const png = await page.screenshot({ fullPage: true });
									const navigations: Record<
										string,
										{ url: string; heading: string | null }
									> = {};
									for (const target of [
										"http://example.com/",
										`${url}elsewhere`,
									]) {
										const answered = page.waitForResponse(target);
										await page
											.evaluate(`location.href = ${JSON.stringify(target)}`)
											.catch(() => {});
										await answered;
										navigations[target] = {
											url: page.url(),
											heading: await page.textContent("h1").catch(() => null),
										};
									}
									return {
										rows,
										webrtc,
										isolation,
										download: downloaded,
										navigations,
										pages: page.context().pages().length,
										png,
									};
								}),
						}),
					),
					Effect.provide(browserLayer(CACHE, { pageBrowserPath: null })),
				);
				const { png, ...value } = probed.value;
				const refusals = probed.refusals.map(
					({ port: _port, ...refusal }) => refusal,
				);
				const rows = targets.map(({ host, url }) => {
					const server = bound.find(
						(each) =>
							each.host === host ||
							(host === "localhost" && each.host === "127.0.0.1"),
					);
					return {
						target: url,
						expected: expectedReason(host),
						refusal: refusals.find((refusal) => refusal.host === host) ?? null,
						localServerConnections: server?.connections() ?? null,
					};
				});
				report["network"] = {
					screenshot: shot("network-probes.png", png),
					probes: rows,
					inPage: value.rows,
					publicControl: publicReachable
						? "https://example.com/"
						: "skipped: no DNS for example.com",
					refusals,
					webrtc: {
						...(typeof value.webrtc === "object" ? value.webrtc : {}),
						stunDatagramsReceived: stun.map(({ host, received }) => ({
							host,
							received: received(),
						})),
					},
					isolation: value.isolation,
					download: value.download,
					navigations: value.navigations,
					pagesInContext: value.pages,
				};

				expect(value.rows).toEqual(
					expect.arrayContaining(
						targets.map(({ url }) => ({
							url,
							outcome: "failed",
							error: expect.any(String),
						})),
					),
				);
				for (const row of rows) {
					expect(row.refusal, row.target).toMatchObject({
						reason: row.expected,
					});
					if (row.localServerConnections !== null)
						expect(row.localServerConnections, row.target).toBe(0);
				}
				if (publicReachable)
					expect(value.rows).toEqual(
						expect.arrayContaining([
							{ url: "https://example.com/", outcome: "loaded" },
						]),
					);
				expect(value.webrtc).toMatchObject({
					page: "undefined",
					pageWebkit: "undefined",
				});
				for (const { received } of stun) expect(received()).toBe(0);
				expect(value.isolation).toMatchObject({
					popup: expect.stringMatching(/^(blocked|closed)$/),
					geolocation: "error 1",
				});
				expect(value.isolation).toMatchObject({
					serviceWorker: expect.not.stringMatching(/^registered$/),
					serviceWorkerRegistrations: 0,
				});
				expect(value.download).not.toBeNull();
				// The main frame stays on its document, which stays rendered.
				for (const landed of Object.values(value.navigations))
					expect(landed).toEqual({
						url: DOCUMENT_URL,
						heading: "Page Browser network probes",
					});
				expect(value.pages).toBe(1);
			}),
		120_000,
	);
});
