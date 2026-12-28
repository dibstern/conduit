// The Page Browser (conduit-test-1h0n3.7): one lazily launched
// chrome-headless-shell over Playwright's pipe transport, with Chromium's
// process sandbox on, every connection through its own public-only proxy, and a
// record per launch under <configDir>/page-browser/processes/ so the next
// daemon can kill a browser this one left behind. Tab leases
// (conduit-test-6zn97.2) share it, each context behind a proxy of its own.
//
// The launch switches, the WebRTC removal and the made-up origin with its
// main-frame lock are ported from t3code's
// apps/server/src/htmlRender/headlessChrome.ts:
//
// MIT License
//
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	Deferred,
	Effect,
	Exit,
	Layer,
	Option,
	PubSub,
	RcRef,
	Ref,
	Schema,
	Semaphore,
} from "effect";
import { type Browser, type BrowserContext, chromium } from "playwright-core";
import {
	PAGE_BROWSER_CLOSE_WAIT_MS,
	PAGE_BROWSER_DENSITY,
	PAGE_BROWSER_IDLE_SHUTDOWN_MS,
	PAGE_BROWSER_LAUNCH_TIMEOUT_MS,
	PAGE_BROWSER_MAX_CONCURRENT_JOBS,
	PAGE_BROWSER_MAX_QUEUE_WAIT_MS,
	PAGE_BROWSER_MAX_WAITING_CALLS,
	PAGE_LOAD_BUDGET_MS,
	PAGE_PROXY_MAX_QUEUED_REFUSALS,
} from "../../../contracts/page-constants.js";
import { createLogger } from "../../../logger.js";
import { launchFailureReason } from "../../../page-browser/launch-failure.js";
import {
	ProcessMember,
	sameProcess,
} from "../../../provider/runner/process-identity.js";
import {
	makeProductionProcessTable,
	type ProcessTable,
} from "../../../provider/runner/process-table.js";
import {
	PageBrowser,
	PageBrowserBusy,
	PageBrowserCrashed,
	PageBrowserInstalling,
	type PageBrowserJob,
	PageBrowserTimedOut,
} from "../Services/page-browser.js";
import {
	PageBrowserInstall,
	PageBrowserUnavailable,
} from "../Services/page-browser-install.js";
import {
	makeProxyCertificate,
	type ProxyCertificate,
} from "../Services/proxy-certificate.js";
import {
	type ProxyPolicy,
	type PublicProxy,
	publicProxy,
} from "../Services/public-proxy.js";

// Browser-only *.localhost: never resolved, and a secure context.
const ORIGIN = "http://conduit-page.localhost";
const DOCUMENT_URL = `${ORIGIN}/`;

const NO_WEBRTC =
	"delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection;";

const SANDBOX_OFF = /^--(no-sandbox|disable-[\w-]*sandbox|single-process)(=|$)/;
const SANDBOX_REFUSAL =
	"Chromium's process sandbox could not start on this machine, and the page browser never runs without it.";

/** Each launch's record: the browser, its process group, and the daemon that started it. */
const LaunchRecord = Schema.fromJsonString(
	Schema.Struct({
		browser: ProcessMember,
		group: Schema.optionalKey(Schema.Number),
		owner: ProcessMember,
	}),
);
type LaunchRecord = typeof LaunchRecord.Type;

interface LiveBrowser {
	readonly browser: Browser;
	readonly record: LaunchRecord;
	readonly proxy: PublicProxy;
	/** What a tab's proxy opens TLS to a session Server with. */
	readonly certificate: ProxyCertificate;
}

export interface PageBrowserOptions {
	readonly idleShutdownMs?: number;
}

const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error);
const firstLine = (error: unknown) => message(error).split("\n", 1)[0] ?? "";
const unavailable = (reason: string) => new PageBrowserUnavailable({ reason });
const pageFailure = (error: unknown) =>
	unavailable(`The page browser could not open a page: ${firstLine(error)}`);

const member = (
	table: ProcessTable,
	pid: number,
): ProcessMember | undefined => {
	const seen = table.identify([pid]).get(pid);
	return seen?.state === "running"
		? {
				pid,
				startTime: seen.startTime,
				...(seen.startKey === undefined ? {} : { startKey: seen.startKey }),
			}
		: undefined;
};

/** A reason to refuse the running browser's command line, if it has one. */
const switchRefusal = (
	argv: readonly string[] | undefined,
	proxyPort: number,
): string | undefined => {
	if (argv === undefined)
		return "The page browser's command line could not be read, so its sandbox and proxy could not be confirmed.";
	// Chromium also takes single-dash switches, and the last copy of a switch wins.
	const switches = argv.map((arg) => arg.replace(/^-(?=[^-])/, "--"));
	const off = switches.find((arg) => SANDBOX_OFF.test(arg));
	if (off !== undefined)
		return `The page browser started with its process sandbox turned off (${off}), so it was stopped.`;
	// Exactly these: without the bypass rule Chromium sends loopback direct.
	const required = [
		`--proxy-server=socks5://127.0.0.1:${proxyPort}`,
		"--proxy-bypass-list=<-loopback>",
	];
	const proxying = switches.filter((arg) => /^--(no-)?proxy/.test(arg));
	return required.every((arg) => proxying.includes(arg)) &&
		proxying.every((arg) => required.includes(arg))
		? undefined
		: "The page browser started without conduit's network proxy, so it was stopped.";
};

/** Succeeds once the browser's connection is gone: a crash, or a close. */
const disconnected = (browser: Browser) =>
	Effect.callback<void>((resume) => {
		const done = () => resume(Effect.void);
		browser.once("disconnected", done);
		if (!browser.isConnected()) done();
		return Effect.sync(() => browser.off("disconnected", done));
	});

const serve = (
	context: BrowserContext,
	document: PageBrowserJob<unknown, unknown>["document"],
	requested: Set<string>,
) =>
	context.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		try {
			if (url.href === DOCUMENT_URL)
				return await route.fulfill({
					status: 200,
					headers: {
						"content-type": "text/html; charset=utf-8",
						...document.headers,
					},
					body: document.body,
				});
			// A 204 cancels the navigation and keeps the document; an abort would
			// replace it with an error page.
			if (
				request.isNavigationRequest() &&
				request.frame().parentFrame() === null
			)
				return await route.fulfill({ status: 204 });
			if (url.origin === ORIGIN) return await route.fulfill({ status: 404 });
			requested.add(url.hostname.replace(/^\[(.*)\]$/, "$1"));
			return await route.continue();
		} catch {
			// The context closed before the route settled.
		}
	});

export const makePageBrowserLive = (
	configDir: string,
	options: PageBrowserOptions = {},
) =>
	Layer.effect(
		PageBrowser,
		Effect.gen(function* () {
			const install = yield* PageBrowserInstall;
			const log = createLogger("page-browser");
			const table = makeProductionProcessTable((text) => log.warn(text));
			const records = join(configDir, "page-browser", "processes");

			const kill = (record: LaunchRecord) =>
				table.signal(
					record.group === undefined
						? { process: record.browser }
						: { group: record.group, pins: [record.browser] },
					"SIGKILL",
				);

			// Kill browsers whose daemon died without closing them. A record whose
			// daemon still runs, or whose processes cannot be read, stays.
			yield* Effect.tryPromise(async () => {
				for (const name of await readdir(records).catch(() => [])) {
					const path = join(records, name);
					const record = Schema.decodeUnknownOption(LaunchRecord)(
						await readFile(path, "utf8").catch(() => ""),
					);
					if (Option.isNone(record)) {
						await rm(path, { force: true });
						continue;
					}
					const { browser, owner } = record.value;
					const seen = table.identify([browser.pid, owner.pid]);
					const ownerState = sameProcess(owner, seen.get(owner.pid));
					const browserState = sameProcess(browser, seen.get(browser.pid));
					if (ownerState !== "gone" || browserState === "unknown") continue;
					const outcome =
						browserState === "same" ? kill(record.value) : "stale";
					if (outcome === "refused" || outcome === "failed")
						log.warn(
							`Could not kill leftover page browser ${browser.pid}: ${outcome}`,
						);
					else await rm(path, { force: true });
				}
			}).pipe(
				Effect.catch((error) =>
					Effect.sync(() =>
						log.warn(`Page browser record sweep failed: ${message(error)}`),
					),
				),
			);

			const close = (browser: Browser) =>
				Effect.tryPromise(() => browser.close()).pipe(
					Effect.timeoutOption(PAGE_BROWSER_CLOSE_WAIT_MS),
					Effect.ignore,
				);

			const inspect = (browser: Browser, proxyPort: number) =>
				Effect.gen(function* () {
					const pid = yield* Effect.tryPromise(async () => {
						const session = await browser.newBrowserCDPSession();
						const { processInfo } = await session.send(
							"SystemInfo.getProcessInfo",
						);
						await session.detach();
						return processInfo.find((entry) => entry.type === "browser")?.id;
					}).pipe(Effect.orElseSucceed(() => undefined));
					const running = pid === undefined ? undefined : member(table, pid);
					// Without both, the next daemon could not tell this browser from an orphan.
					const owner = member(table, process.pid);
					if (pid === undefined || running === undefined || owner === undefined)
						return yield* unavailable(
							"The page browser's or the daemon's process could not be identified, so the browser was stopped.",
						);
					const refusal = switchRefusal(table.argv(pid), proxyPort);
					if (refusal !== undefined) return yield* unavailable(refusal);
					// Sandboxed renderers that cannot start crash here rather than at launch.
					yield* Effect.tryPromise({
						try: async () => {
							const context = await browser.newContext();
							try {
								await (await context.newPage()).evaluate("1");
							} finally {
								await context.close().catch(() => {});
							}
						},
						catch: (error) =>
							unavailable(`${SANDBOX_REFUSAL} ${firstLine(error)}`),
					});
					const seen = table.identify([pid]).get(pid);
					return {
						browser: running,
						...(seen?.state === "running" && seen.pgid !== undefined
							? { group: seen.pgid }
							: {}),
						owner,
					};
				}).pipe(
					Effect.timeoutOption(PAGE_BROWSER_LAUNCH_TIMEOUT_MS),
					Effect.flatMap(
						Option.match({
							onNone: () =>
								Effect.fail(
									unavailable("The page browser did not open a page in time."),
								),
							onSome: Effect.succeed,
						}),
					),
				);

			const launch = Effect.gen(function* () {
				const executablePath = yield* install.acquire.pipe(
					Effect.catch((failure) =>
						Effect.flatMap(install.status, (status) =>
							Effect.fail(
								[
									"not-installed",
									"waiting",
									"downloading",
									"unpacking",
								].includes(status.state)
									? new PageBrowserInstalling({ reason: failure.reason })
									: failure,
							),
						),
					),
				);
				const proxy = yield* publicProxy().pipe(
					Effect.mapError((error) =>
						unavailable(
							`The page browser's proxy could not start: ${error.message}`,
						),
					),
				);
				// The browser trusts this one key, for this launch only.
				const certificate = yield* Effect.sync(() => makeProxyCertificate());
				// Daemon Settings show why the browser could not start, until it does.
				const { browser, record } = yield* Effect.gen(function* () {
					const browser = yield* Effect.acquireRelease(
						Effect.tryPromise({
							try: () =>
								chromium.launch({
									executablePath,
									headless: true,
									chromiumSandbox: true,
									timeout: PAGE_BROWSER_LAUNCH_TIMEOUT_MS,
									handleSIGINT: false,
									handleSIGTERM: false,
									handleSIGHUP: false,
									proxy: { server: `socks5://127.0.0.1:${proxy.port}` },
									// Popups need a user gesture. A tab's popups become tabs of its
									// session; a job closes its own.
									ignoreDefaultArgs: ["--disable-popup-blocking"],
									args: [
										"--proxy-bypass-list=<-loopback>",
										"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
										`--ignore-certificate-errors-spki-list=${certificate.spkiPin}`,
										// A screencast has the browser's own pixel density, whatever a page's
										// emulates, so a tab's frames are sharp on retina screens only with this.
										`--force-device-scale-factor=${PAGE_BROWSER_DENSITY}`,
									],
								}),
							catch: (error) =>
								unavailable(launchFailureReason(message(error))),
						}),
						close,
					);
					return { browser, record: yield* inspect(browser, proxy.port) };
				}).pipe(
					Effect.tapError((error) =>
						install.recordLaunch(executablePath, error.reason),
					),
					Effect.tap(() => install.recordLaunch(executablePath, undefined)),
				);
				const path = join(
					records,
					`${record.browser.pid}-${randomUUID()}.json`,
				);
				yield* Effect.acquireRelease(
					Effect.tryPromise(async () => {
						await mkdir(records, { recursive: true });
						await writeFile(path, Schema.encodeSync(LaunchRecord)(record));
					}).pipe(
						Effect.mapError((error) =>
							unavailable(
								`The page browser's process record could not be written: ${message(error)}`,
							),
						),
					),
					() =>
						close(browser).pipe(
							Effect.andThen(Effect.sync(() => kill(record))),
							Effect.andThen(
								Effect.ignore(
									Effect.tryPromise(() => rm(path, { force: true })),
								),
							),
						),
				);
				return { browser, record, proxy, certificate } satisfies LiveBrowser;
			});

			const browsers = yield* RcRef.make({
				acquire: launch,
				idleTimeToLive: options.idleShutdownMs ?? PAGE_BROWSER_IDLE_SHUTDOWN_MS,
			});
			// Only a browser not yet retired can still be the current one: no idle
			// close happens while a job holds it, so this never retires a relaunch.
			const retired = new WeakSet<LiveBrowser>();
			const retire = (live: LiveBrowser) =>
				Effect.suspend(() => {
					if (retired.has(live)) return Effect.void;
					retired.add(live);
					return RcRef.invalidate(browsers);
				});
			const crashed = ({ browser, record }: LiveBrowser) =>
				!browser.isConnected() ||
				sameProcess(
					record.browser,
					table.identify([record.browser.pid]).get(record.browser.pid),
				) === "gone";
			/** `first`, or a relaunch if it crashed unnoticed, held until the scope closes. */
			const relaunchIfCrashed = (first: LiveBrowser) =>
				crashed(first)
					? retire(first).pipe(Effect.andThen(RcRef.get(browsers)))
					: Effect.succeed(first);
			/** Retires `live` and fails, if it crashed. */
			const failIfCrashed = (live: LiveBrowser) =>
				crashed(live)
					? retire(live).pipe(
							Effect.andThen(Effect.fail(new PageBrowserCrashed())),
						)
					: Effect.void;
			const closeContext = (live: LiveBrowser, context: BrowserContext) =>
				Effect.tryPromise(() => context.close()).pipe(
					Effect.timeoutOption(PAGE_BROWSER_CLOSE_WAIT_MS),
					// A browser that cannot close a context is wedged: replace it.
					Effect.flatMap((closed) =>
						Option.isNone(closed) ? retire(live) : Effect.void,
					),
					Effect.ignore,
				);

			const calls = yield* Ref.make(0);
			const slots = yield* Semaphore.make(PAGE_BROWSER_MAX_CONCURRENT_JOBS);

			const run = <A, E>(job: PageBrowserJob<A, E>) =>
				Effect.gen(function* () {
					const admitted = yield* Effect.acquireRelease(
						Ref.modify(calls, (count) =>
							count <
							PAGE_BROWSER_MAX_CONCURRENT_JOBS + PAGE_BROWSER_MAX_WAITING_CALLS
								? [true, count + 1]
								: [false, count],
						),
						(taken) =>
							taken ? Ref.update(calls, (count) => count - 1) : Effect.void,
					);
					if (!admitted) return yield* new PageBrowserBusy();
					// Every waiter shares one install wait and one launch.
					const first = yield* RcRef.get(browsers);
					const slot = yield* Effect.acquireRelease(
						slots.take(1),
						() => slots.release(1),
						{ interruptible: true },
					).pipe(Effect.timeoutOption(PAGE_BROWSER_MAX_QUEUE_WAIT_MS));
					if (Option.isNone(slot)) return yield* new PageBrowserBusy();
					const live = yield* relaunchIfCrashed(first);

					const refusals = yield* live.proxy.refusals;
					const requested = new Set<string>();
					const outcome = yield* Effect.exit(
						Effect.scoped(
							Effect.gen(function* () {
								const context = yield* Effect.acquireRelease(
									Effect.tryPromise({
										try: () =>
											live.browser.newContext({
												viewport: job.viewport,
												colorScheme: job.colorScheme,
												serviceWorkers: "block",
												acceptDownloads: false,
												permissions: [],
											}),
										catch: pageFailure,
									}),
									(context) => closeContext(live, context),
								);
								const page = yield* Effect.tryPromise({
									try: async () => {
										await context.addInitScript(NO_WEBRTC);
										await serve(context, job.document, requested);
										const page = await context.newPage();
										context.on(
											"page",
											(popup) => void popup.close().catch(() => {}),
										);
										return page;
									},
									catch: pageFailure,
								});
								return yield* job.run(page, DOCUMENT_URL);
							}),
						).pipe(Effect.timeoutOption(PAGE_LOAD_BUDGET_MS)),
					);
					if (Exit.isSuccess(outcome) && Option.isSome(outcome.value)) {
						const refused = yield* PubSub.takeUpTo(
							refusals,
							PAGE_PROXY_MAX_QUEUED_REFUSALS,
						);
						return {
							value: outcome.value.value,
							refusals: refused.filter((refusal) =>
								requested.has(refusal.host),
							),
						};
					}
					yield* failIfCrashed(live);
					if (Exit.isSuccess(outcome)) return yield* new PageBrowserTimedOut();
					return yield* Effect.failCause(outcome.cause);
				}).pipe(Effect.scoped);

			const lease = <Reason extends string = never>(
				policy: ProxyPolicy<Reason>,
			) =>
				Effect.gen(function* () {
					const live = yield* RcRef.get(browsers).pipe(
						Effect.flatMap(relaunchIfCrashed),
					);
					const proxy = yield* publicProxy({
						policy,
						certificate: live.certificate,
					}).pipe(
						Effect.mapError((error) =>
							unavailable(`The tab's proxy could not start: ${error.message}`),
						),
					);
					const context = yield* Effect.acquireRelease(
						Effect.tryPromise({
							try: () =>
								live.browser.newContext({
									// Explicit, so PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK
									// cannot send loopback around the proxy.
									proxy: {
										server: `socks5://127.0.0.1:${proxy.port}`,
										bypass: "<-loopback>",
									},
									serviceWorkers: "block",
									acceptDownloads: false,
									permissions: [],
									// Draws the page at the browser's density, for sharp frames.
									deviceScaleFactor: PAGE_BROWSER_DENSITY,
								}),
							catch: pageFailure,
						}).pipe(Effect.tapError(() => failIfCrashed(live))),
						(context) => closeContext(live, context),
					);
					yield* Effect.tryPromise({
						try: () => context.addInitScript(NO_WEBRTC),
						catch: pageFailure,
					}).pipe(Effect.tapError(() => failIfCrashed(live)));
					// Holding the lease keeps the browser from an idle close, so a
					// disconnect until release is a crash. Interrupted first on release.
					const crash = yield* Deferred.make<void>();
					yield* Effect.forkScoped(
						disconnected(live.browser).pipe(
							Effect.andThen(retire(live)),
							Effect.andThen(Deferred.succeed(crash, undefined)),
						),
					);
					return {
						context,
						crashed: Deferred.await(crash),
						refusals: proxy.refusals,
						refusalOf: proxy.refusalOf,
					};
				});

			return PageBrowser.of({ run, lease });
		}),
	);
