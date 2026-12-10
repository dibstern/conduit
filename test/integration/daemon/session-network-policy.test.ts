// Session network policy for Browser Tabs (conduit-test-6zn97.4) on the
// in-process daemon, the real pinned chrome-headless-shell and real node
// servers the port watcher attributes to two sessions. What this must catch:
// - a tab misses its own live Server by localhost, 127.0.0.1 or [::1];
// - a tab reaches another session's Server, an unlisted loopback port,
//   conduit's own listeners, a private or link-local address, or a public
//   name that resolves to loopback;
// - a port taken by another process after its Server exited is still reached;
// - a refused top-level navigation goes unreported, or without host and reason.
// Writes test-results/6zn97-4-network-policy/report.json.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Effect, PubSub, Stream } from "effect";
import type { BrowserContext } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SessionActivityTag } from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { leaseSessionBrowserContext } from "../../../src/lib/domain/daemon/Services/session-network-policy.js";
import { createDaemonProject } from "../../helpers/in-process-daemon.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";

const REPORTS = join(process.cwd(), "test-results", "6zn97-4-network-policy");
const SERVER = `const http = require("node:http");
const server = http.createServer((req, res) => {
	res.setHeader("content-type", "text/html");
	res.end("<p>" + process.env.NAME + "</p>");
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
) => {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		NAME: name,
		PORT: String(port),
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
				const ports = () => activity.background.ports();
				const listed = () =>
					ports().get(app.port) === mine &&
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
						conduit: conduitPort,
						daemon: project.port,
					},
					probes,
					portReuse: { ...reused, listedBefore, listedAfter },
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
		const reused = report.portReuse;
		const expected =
			reused.listedAfter === mine
				? ["server-stopped"]
				: reused.listedBefore === mine
					? ["server-stopped", "not-session-server"]
					: ["not-session-server"];
		expect(reused.text).toBeUndefined();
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
