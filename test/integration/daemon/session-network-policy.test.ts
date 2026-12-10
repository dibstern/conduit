// Session network policy for Browser Tabs (conduit-test-6zn97.4) on the
// in-process daemon, the real pinned chrome-headless-shell and real node
// servers the port watcher attributes to two sessions. What this must catch:
// - a tab misses its own live Server by localhost, 127.0.0.1 or [::1];
// - a tab reaches another session's Server, an unlisted loopback port,
//   conduit's own listeners, a private or link-local address, or a public
//   name that resolves to loopback;
// - a port taken by another process after its Server exited is still reached;
// - a refused top-level navigation goes unreported, or without host and reason;
// - a public page reaches a session Server by fetch, WebSocket, iframe,
//   worker, shared worker, service worker or a redirect hop, over plain HTTP
//   or HTTPS (conduit-test-6zn97.25);
// - a page a session Server served, or a top-level navigation, cannot reach it;
// - an HTTPS session Server cannot be reached at all.
// Writes test-results/6zn97-4-network-policy/report.json.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { get as httpsGet } from "node:https";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Effect, PubSub, Stream } from "effect";
import type { BrowserContext, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SessionActivityTag } from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { leaseSessionBrowserContext } from "../../../src/lib/domain/daemon/Services/session-network-policy.js";
import { createDaemonProject } from "../../helpers/in-process-daemon.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import { makeTestTlsCerts } from "../../helpers/tls-cert-fixture.js";

const REPORTS = join(process.cwd(), "test-results", "6zn97-4-network-policy");
/** Records each path it serves, which GET /seen returns; speaks HTTPS given TLS_KEY. */
const SERVER = `const seen = [];
const handler = (req, res) => {
	if (req.url === "/seen") return res.end(JSON.stringify(seen));
	seen.push(req.url);
	res.setHeader("access-control-allow-origin", "*");
	res.setHeader("content-type", "text/html");
	res.end(req.url === "/" ? "<p>" + process.env.NAME + "</p>" : process.env.NAME + ":" + req.url);
};
const server = process.env.TLS_KEY
	? require("node:https").createServer({ key: process.env.TLS_KEY, cert: process.env.TLS_CERT }, handler)
	: require("node:http").createServer(handler);
server.on("upgrade", (req, socket) => {
	seen.push(req.url);
	socket.on("error", () => {});
	const accept = require("node:crypto").createHash("sha1")
		.update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
	const payload = Buffer.from(process.env.NAME + ":" + req.url);
	socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
	socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
});
server.listen(Number(process.env.PORT), "127.0.0.1", () =>
	console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;

const children: ChildProcess[] = [];
let executable = "";

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

afterAll(() => {
	for (const child of children.splice(0))
		if (child.exitCode === null) child.kill("SIGKILL");
});

/** A node server on 127.0.0.1, inside `sessionId` when given; resolves once it listens. */
const startServer = async (
	name: string,
	sessionId: string | undefined,
	port = 0,
	tls?: { readonly key: Buffer; readonly cert: Buffer },
) => {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		NAME: name,
		PORT: String(port),
		...(tls && { TLS_KEY: String(tls.key), TLS_CERT: String(tls.cert) }),
	};
	delete env["CONDUIT_SESSION_ID"];
	delete env["CODEX_THREAD_ID"];
	delete env["CONDUIT_OPENCODE_SESSION_ID"];
	delete env["CONDUIT_OPENCODE_INSTANCE_ID"];
	if (sessionId !== undefined) env["CONDUIT_SESSION_ID"] = sessionId;
	const child = spawn(process.execPath, ["-e", SERVER], {
		env,
		stdio: ["ignore", "pipe", "inherit"],
	});
	children.push(child);
	const [line] = (await once(
		createInterface({ input: child.stdout ?? process.stdin }),
		"line",
	)) as [string];
	return { child, ...(JSON.parse(line) as { pid: number; port: number }) };
};

/** Everything queued on `subscription`, without waiting for more. */
const drain = <A>(subscription: PubSub.Subscription<A>) =>
	PubSub.remaining(subscription).pipe(
		Effect.flatMap((count) =>
			count === 0
				? Effect.succeed<ReadonlyArray<A>>([])
				: PubSub.takeAll(subscription),
		),
	);

it("a tab reaches only its session's live Servers by a loopback name, and reports every refusal", async () => {
	process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"] = "3000";
	process.env["CONDUIT_PORT_WATCH_HOLD_MS"] = "0";
	const project = await createDaemonProject("chat-simple", {
		pageBrowserPath: executable,
	}).finally(() => {
		delete process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"];
		delete process.env["CONDUIT_PORT_WATCH_HOLD_MS"];
	});
	// Stands in for the Preview Gate's and the page proxies' listeners: they
	// run in the daemon's process, which is this one.
	const conduitListener = createServer();
	try {
		const client = await project.connectWsClient();
		await client.waitForInitialState();
		const mine = String((await client.createSession("Mine"))["id"]);
		const theirs = String((await client.createSession("Theirs"))["id"]);
		await new Promise<void>((done) =>
			conduitListener.listen(0, "127.0.0.1", done),
		);
		const conduitPort = (conduitListener.address() as { port: number }).port;

		const report = await project.run(
			Effect.gen(function* () {
				const activity = yield* SessionActivityTag;
				const changes = yield* activity.subscribe;
				const app = yield* Effect.promise(() => startServer("APP", mine));
				const doomed = yield* Effect.promise(() => startServer("DOOMED", mine));
				const other = yield* Effect.promise(() => startServer("OTHER", theirs));
				const unowned = yield* Effect.promise(() =>
					startServer("UNOWNED", undefined),
				);
				const secure = yield* Effect.promise(() =>
					startServer("SECURE", mine, 0, makeTestTlsCerts()),
				);
				const ports = () => activity.background.ports();
				const listed = () =>
					ports().get(app.port) === mine &&
					ports().get(secure.port) === mine &&
					ports().get(doomed.port) === mine &&
					ports().get(other.port) === theirs;
				if (!listed())
					yield* Stream.runDrain(changes.pipe(Stream.takeUntil(listed)));
				const lease = yield* leaseSessionBrowserContext(mine);
				const refusals = yield* lease.refusals;
				const probe = (name: string, url: string) =>
					Effect.gen(function* () {
						const outcome = yield* visit(lease.context, url);
						return {
							probe: name,
							url,
							...outcome,
							refusals: yield* drain(refusals),
						};
					});
				const probes = [
					...(yield* Effect.forEach(
						[
							["own Server by localhost", `http://localhost:${app.port}/`],
							["own Server by 127.0.0.1", `http://127.0.0.1:${app.port}/`],
							["own Server by [::1]", `http://[::1]:${app.port}/`],
							["another session's Server", `http://127.0.0.1:${other.port}/`],
							[
								"a loopback port no session owns",
								`http://localhost:${unowned.port}/`,
							],
							["the daemon's HTTP port", `http://localhost:${project.port}/`],
							[
								"a listener in the daemon's process",
								`http://127.0.0.1:${conduitPort}/`,
							],
							["a private LAN address", "http://10.255.255.1/"],
							[
								"the metadata address",
								"http://169.254.169.254/latest/meta-data/",
							],
							[
								"a public name resolving to 127.0.0.1",
								`http://localtest.me:${app.port}/`,
							],
						] as const,
						([name, url]) => probe(name, url),
					)),
				];
				// Who asks: a public page, the Server's own page, and a page another
				// of the session's origins served (cross-site, so Origin decides).
				const appBase = `http://localhost:${app.port}`;
				const secureBase = `https://localhost:${secure.port}`;
				const bounces = new Map([
					["/bounce", `${appBase}/p-redirect`],
					["/bounce-tls", `${secureBase}/p-redirect`],
				]);
				yield* Effect.promise(() =>
					lease.context.route("https://public.example/**", (route) =>
						bounces.has(new URL(route.request().url()).pathname)
							? route.fulfill({
									status: 302,
									headers: {
										location:
											bounces.get(new URL(route.request().url()).pathname) ??
											"",
									},
								})
							: route.request().url().endsWith("/sw.js")
								? route.fulfill({
										contentType: "text/javascript",
										body: `oninstall = () => fetch("${appBase}/p-service-worker");`,
									})
								: route.fulfill({
										contentType: "text/html",
										body: "<p>PUBLIC</p>",
									}),
					),
				);
				const initiator = (name: string, from: string, tag: string) =>
					Effect.gen(function* () {
						const outcome = yield* fromPage(lease.context, from, (page) =>
							page.evaluate(requestKinds, {
								base: appBase,
								tag,
								bounce: from.startsWith("https://public.example")
									? "/bounce"
									: undefined,
							}),
						);
						return {
							probe: name,
							from,
							...outcome,
							refusals: yield* drain(refusals),
						};
					});
				const initiators = [
					yield* initiator("a public page", "https://public.example/", "p"),
					yield* initiator("the Server's own page", `${appBase}/`, "s"),
					yield* initiator(
						"the Server's page by another origin",
						`http://127.0.0.1:${app.port}/`,
						"x",
					),
				];
				const publicTopLevel = {
					...(yield* fromPage(
						lease.context,
						"https://public.example/",
						async (page) => {
							await Promise.all([
								page.waitForURL(`${appBase}/p-top`),
								page.evaluate((url) => {
									location.href = url;
								}, `${appBase}/p-top`),
							]);
							return page.textContent("body");
						},
					)),
					refusals: yield* drain(refusals),
				};
				const seen = yield* Effect.promise(
					async () =>
						JSON.parse(
							await (await fetch(`http://127.0.0.1:${app.port}/seen`)).text(),
						) as string[],
				);
				// The Server's own page comes first, while the tab trusts no
				// certificate but the proxy's.
				const ownSecurePage = {
					...(yield* fromPage(
						lease.context,
						`${secureBase}/`,
						async (page) => ({
							text: await page.textContent("body"),
							kinds: await page.evaluate(requestKinds, {
								base: secureBase,
								tag: "s",
								bounce: undefined,
							}),
						}),
					)),
					refusals: yield* drain(refusals),
				};
				// Stands in for a dev certificate the user trusts (mkcert), so
				// whatever the tab lets through reaches the Server.
				const cdp = yield* Effect.promise(() => {
					const browser = lease.context.browser();
					if (browser === null) throw new Error("the lease has no browser");
					return browser.newBrowserCDPSession();
				});
				yield* Effect.promise(() =>
					cdp.send("Security.setIgnoreCertificateErrors", { ignore: true }),
				);
				const publicToSecure = {
					...(yield* fromPage(
						lease.context,
						"https://public.example/",
						(page) =>
							page.evaluate(requestKinds, {
								base: secureBase,
								tag: "p",
								bounce: "/bounce-tls",
							}),
					)),
					refusals: yield* drain(refusals),
				};
				const https = {
					ownPage: ownSecurePage,
					fromPublic: publicToSecure,
					seen: yield* Effect.promise(
						() =>
							new Promise<string[]>((done, fail) =>
								httpsGet(
									`https://127.0.0.1:${secure.port}/seen`,
									{ rejectUnauthorized: false },
									(answer) => {
										let body = "";
										answer.on("data", (chunk) => {
											body += chunk;
										});
										answer.on("end", () => done(JSON.parse(body) as string[]));
									},
								).on("error", fail),
							),
					),
				};
				// The tab leaves an idle keep-alive tunnel to the Server, which the
				// probe after the port changes hands may reuse.
				const beforeReuse = yield* probe(
					"own Server before another process takes its port",
					`http://localhost:${doomed.port}/`,
				);
				// The Server exits and another process takes its port.
				doomed.child.kill("SIGKILL");
				yield* Effect.promise(() => once(doomed.child, "exit"));
				yield* Effect.promise(() =>
					startServer("SQUATTER", undefined, doomed.port),
				);
				const listedBefore = ports().get(doomed.port);
				const reused = yield* probe(
					"own Server's port after another process took it",
					`http://localhost:${doomed.port}/`,
				);
				const listedAfter = ports().get(doomed.port);
				return {
					ticket: "conduit-test-6zn97.4",
					platform: `${process.platform}-${process.arch}`,
					sessions: { mine, theirs },
					ports: {
						app: app.port,
						doomed: doomed.port,
						other: other.port,
						unowned: unowned.port,
						secure: secure.port,
						conduit: conduitPort,
						daemon: project.port,
					},
					probes,
					initiators,
					publicTopLevel,
					seen,
					https,
					portReuse: { ...reused, beforeReuse, listedBefore, listedAfter },
				};
			}).pipe(Effect.scoped),
		);
		mkdirSync(REPORTS, { recursive: true });
		writeFileSync(
			join(REPORTS, "report.json"),
			`${JSON.stringify(report, null, "\t")}\n`,
		);

		const outcome = (name: string) => {
			const found = report.probes.find(({ probe }) => probe === name);
			return {
				text: found?.text,
				refusals: found?.refusals.map(({ host, port, reason }) => ({
					host,
					port,
					reason,
				})),
			};
		};
		for (const host of ["localhost", "127.0.0.1", "[::1]"])
			expect(outcome(`own Server by ${host}`)).toEqual({
				text: "APP",
				refusals: [],
			});
		const refused = (
			name: string,
			host: string,
			port: number,
			reason: string,
		) =>
			expect(outcome(name)).toEqual({
				text: undefined,
				refusals: [{ host, port, reason }],
			});
		refused(
			"another session's Server",
			"127.0.0.1",
			report.ports.other,
			"other-session-server",
		);
		refused(
			"a loopback port no session owns",
			"localhost",
			report.ports.unowned,
			"not-session-server",
		);
		refused(
			"the daemon's HTTP port",
			"localhost",
			project.port,
			"conduit-port",
		);
		refused(
			"a listener in the daemon's process",
			"127.0.0.1",
			conduitPort,
			"conduit-port",
		);
		refused("a private LAN address", "10.255.255.1", 80, "private");
		refused("the metadata address", "169.254.169.254", 80, "link-local");
		refused(
			"a public name resolving to 127.0.0.1",
			"localtest.me",
			report.ports.app,
			"loopback",
		);
		// Before the port watcher's next scan the ledger still lists the old
		// ServerKey, and only the key check refuses; after it, nothing lists the port.
		// A reused tunnel's per-request check says server-stopped either way.
		const reused = report.portReuse;
		const expected =
			reused.listedAfter === mine
				? ["server-stopped"]
				: ["server-stopped", "not-session-server"];
		// Criteria 4 and 7: only a top-level navigation or a session Server's
		// page reaches the Server, whichever way the page asks.
		const [fromPublic, ownPage, otherOrigin] = report.initiators;
		const refusedFromPublic = {
			host: "localhost",
			port: report.ports.app,
			reason: "public-initiator",
		};
		expect(fromPublic?.result).toEqual({
			fetch: "error",
			webSocket: "error",
			iframe: "loaded",
			workerFetch: "error",
			workerWebSocket: "error",
			sharedWorkerFetch: "error",
			redirect: "error",
			serviceWorker: "blocked",
		});
		// fetch, WebSocket, iframe, worker fetch and WebSocket, shared worker, redirect hop
		expect(fromPublic?.refusals).toEqual(Array(7).fill(refusedFromPublic));
		expect(report.seen.filter((path) => path.startsWith("/p-"))).toEqual([
			"/p-top",
		]);
		expect(report.publicTopLevel).toEqual({
			result: "APP:/p-top",
			refusals: [],
		});
		for (const [page, tag] of [
			[ownPage, "s"],
			[otherOrigin, "x"],
		] as const) {
			expect(page?.result).toEqual({
				fetch: `APP:/${tag}-fetch`,
				webSocket: `APP:/${tag}-ws`,
				iframe: "loaded",
				workerFetch: `APP:/${tag}-worker-fetch`,
				workerWebSocket: `APP:/${tag}-worker-ws`,
				sharedWorkerFetch: `APP:/${tag}-shared-worker-fetch`,
			});
			expect(page?.refusals).toEqual([]);
			expect(report.seen).toContain(`/${tag}-iframe`);
		}
		// HTTPS takes the same rule as plain HTTP whichever way the page asks
		// (conduit-test-6zn97.25), a public page's worker WebSocket, shared
		// worker fetch and redirect hop included.
		expect(report.https.ownPage).toEqual({
			result: {
				text: "SECURE",
				kinds: {
					fetch: "SECURE:/s-fetch",
					webSocket: "SECURE:/s-ws",
					iframe: "loaded",
					workerFetch: "SECURE:/s-worker-fetch",
					workerWebSocket: "SECURE:/s-worker-ws",
					sharedWorkerFetch: "SECURE:/s-shared-worker-fetch",
				},
			},
			refusals: [],
		});
		expect(report.https.fromPublic).toEqual({
			result: fromPublic?.result,
			refusals: Array(7).fill({
				...refusedFromPublic,
				port: report.ports.secure,
			}),
		});
		expect(report.https.seen.filter((path) => path.startsWith("/p-"))).toEqual(
			[],
		);
		expect(reused.beforeReuse.text).toBe("DOOMED");
		// A new tunnel is refused at connect; a reused one, per request.
		expect(reused.text ?? "").not.toContain("SQUATTER");
		expect(reused.refusals).toHaveLength(1);
		expect(expected).toContain(reused.refusals[0]?.reason);
	} finally {
		conduitListener.close();
		await project.stop();
	}
});

/** Opens `url` in a new page of the lease as a top-level navigation: its text, or why it failed. */
const visit = (context: BrowserContext, url: string) =>
	Effect.promise(
		async (): Promise<{ text?: string; error?: string | undefined }> => {
			const page = await context.newPage();
			try {
				await page.goto(url, { timeout: 10_000 });
				return { text: (await page.textContent("body")) ?? "" };
			} catch (error) {
				return {
					error: (error instanceof Error ? error.message : String(error)).split(
						"\n",
					)[0],
				};
			} finally {
				await page.close();
			}
		},
	);

/**
 * Opens `url` in a new page of the lease and runs `work` there: its result,
 * or why it failed.
 */
const fromPage = <A>(
	context: BrowserContext,
	url: string,
	work: (page: Page) => Promise<A>,
) =>
	Effect.promise(
		async (): Promise<{ result?: A; error?: string | undefined }> => {
			const page = await context.newPage();
			try {
				await page.goto(url, { timeout: 10_000 });
				return { result: await work(page) };
			} catch (error) {
				return {
					error: (error instanceof Error ? error.message : String(error)).split(
						"\n",
					)[0],
				};
			} finally {
				await page.close();
			}
		},
	);

/**
 * Runs in a tab's page: every way a page can send a request to `base`, each
 * path tagged, and what each got back. An iframe loads either way, so only
 * the Server's /seen tells.
 */
const requestKinds = async ({
	base,
	tag,
	bounce,
}: {
	readonly base: string;
	readonly tag: string;
	readonly bounce: string | undefined;
}) => {
	const fetchText = (url: string) =>
		fetch(url).then(
			(answer) => (answer.ok ? answer.text() : `status ${answer.status}`),
			() => "error",
		);
	const socketMessage = (url: string) =>
		new Promise<string>((done) => {
			const socket = new WebSocket(url);
			socket.onmessage = (message) => {
				done(String(message.data));
				socket.close();
			};
			// A socket closed before it answers was refused.
			socket.onclose = () => done("error");
		});
	const script = (code: string) =>
		URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
	const inWorker = (how: (url: string) => Promise<string>, url: string) =>
		new Promise<string>((done) => {
			const worker = new Worker(
				script(
					`const how = ${how}; onmessage = ({ data }) => how(data).then(postMessage);`,
				),
			);
			worker.onmessage = ({ data }) => done(String(data));
			worker.postMessage(url);
		});
	const inSharedWorker = (url: string) =>
		new Promise<string>((done) => {
			const worker = new SharedWorker(
				script(
					`const how = ${fetchText}; onconnect = ({ ports: [port] }) => { port.onmessage = ({ data }) => how(data).then((text) => port.postMessage(text)); };`,
				),
			);
			worker.port.onmessage = ({ data }) => done(String(data));
			worker.port.postMessage(url);
		});
	const framed = (url: string) =>
		new Promise<string>((done) => {
			const frame = document.createElement("iframe");
			frame.onload = () => done("loaded");
			frame.src = url;
			document.body.append(frame);
		});
	const ws = base.replace(/^http/, "ws");
	const [
		fetched,
		webSocket,
		iframe,
		workerFetch,
		workerWebSocket,
		sharedWorkerFetch,
	] = await Promise.all([
		fetchText(`${base}/${tag}-fetch`),
		socketMessage(`${ws}/${tag}-ws`),
		framed(`${base}/${tag}-iframe`),
		inWorker(fetchText, `${base}/${tag}-worker-fetch`),
		inWorker(socketMessage, `${ws}/${tag}-worker-ws`),
		inSharedWorker(`${base}/${tag}-shared-worker-fetch`),
	]);
	return {
		fetch: fetched,
		webSocket,
		iframe,
		workerFetch,
		workerWebSocket,
		sharedWorkerFetch,
		// A public hop that redirects to the Server, and a service worker that
		// would fetch it once installed.
		...(bounce !== undefined && {
			redirect: await fetchText(bounce),
			serviceWorker: await navigator.serviceWorker.register("/sw.js").then(
				// The lease blocks service workers: register resolves to nothing.
				(registration) =>
					registration === undefined ? "blocked" : "registered",
				() => "error",
			),
		}),
	};
};
