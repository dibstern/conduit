// Browser Tabs (conduit-test-6zn97.5) in an in-process daemon with the real
// Page Browser, driven over the RPC socket. What this must catch:
// - a tab opened on a session's Server never loads, or a client on another
//   project never sees it in the tab list;
// - a tab reaches a loopback port none of its session's Servers hold;
// - the fifth tab in a session, or one past the daemon's cap, is let through,
//   or refused without saying why;
// - two Driver switches carrying the same epoch both land;
// - a Run ending hands the tab back to the agent;
// - an agent's tab lists no Page Visit id;
// - a popup is lost, blocked, slips past the cap, or stays listed after it
//   closes itself;
// - a session's last tab, its removal or its detach leaves the context open
//   or its tabs listed;
// - a fork inherits its source's tabs;
// - killing Chromium leaves tabs listed as healthy, or stops new tabs opening;
// - an unwatched tab outlives the idle time, or a used one doesn't.
// Writes test-results/6zn97-5-browser-tabs/report.json.

import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Deferred, Effect, Fiber, Option, Schema, Stream } from "effect";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
	BrowserOpenTarget,
	BrowserTabEntry,
	BrowserTabId,
} from "../../../src/lib/contracts/browser.js";
import {
	BROWSER_TABS_MAX,
	BROWSER_TABS_PER_SESSION_MAX,
} from "../../../src/lib/contracts/page-constants.js";
import { BrowserTabs } from "../../../src/lib/domain/daemon/Services/browser-tabs.js";
import { OwnerScopes } from "../../../src/lib/domain/daemon/Services/owner-scopes.js";
import {
	addWithoutOpening,
	openRegisteredProject,
} from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import { SessionActivityTag } from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { createDaemonProject } from "../../helpers/in-process-daemon.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import { TestWsClient } from "../helpers/test-ws-client.js";

const REPORTS = join(process.cwd(), "test-results", "6zn97-5-browser-tabs");
const IDLE_CLOSE_MS = 1_500;
const report: Record<string, unknown> = {
	ticket: "conduit-test-6zn97.5",
	platform: `${process.platform}-${process.arch}`,
	caps: { perSession: BROWSER_TABS_PER_SESSION_MAX, daemon: BROWSER_TABS_MAX },
};
let executable = "";
/** A page with a popup link, and the popup; GET /hits counts the rest. */
const SERVER = `let hits = 0;
require("node:http").createServer((req, res) => {
	if (req.url === "/hits") return res.end(String(hits));
	hits++;
	res.setHeader("content-type", "text/html");
	res.end(req.url === "/popup"
		? "<title>Popup</title>popup"
		: \`<title>\${process.env.TITLE}</title><a id="pop" href="/popup" target="_blank">pop</a>\`);
}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;
const children: ReturnType<typeof spawn>[] = [];

/** A node server on 127.0.0.1, inside `sessionId` when given; resolves to its port once it listens. */
const startServer = async (title: string, sessionId: string | undefined) => {
	const env: NodeJS.ProcessEnv = { ...process.env, TITLE: title };
	delete env["CONDUIT_SESSION_ID"];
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
	return Number(line);
};

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

afterAll(() => {
	for (const child of children.splice(0))
		if (child.exitCode === null) child.kill("SIGKILL");
	mkdirSync(REPORTS, { recursive: true });
	writeFileSync(
		join(REPORTS, "report.json"),
		`${JSON.stringify(report, null, "\t")}\n`,
	);
});

/** The first tab list the predicate accepts. */
const listWhere = (
	client: TestWsClient,
	predicate: (tabs: readonly BrowserTabEntry[]) => boolean,
) =>
	client
		.rpcCall((rpc) =>
			rpc.SubscribeBrowserTabs({}).pipe(
				Stream.map(({ tabs }) => tabs),
				Stream.filter(predicate),
				Stream.runHead,
			),
		)
		.then(Option.getOrThrow);

const openTab = (
	client: TestWsClient,
	sessionId: string,
	target: BrowserOpenTarget,
) =>
	client
		.rpcCall((rpc) => rpc.OpenBrowserTab({ sessionId, target }))
		.then(({ tabId }) => tabId);

/** The RPC's error message; fails if it succeeded. */
const refusal = <A, E extends { readonly message: string }>(
	client: TestWsClient,
	call: (
		rpc: Parameters<Parameters<TestWsClient["rpcCall"]>[0]>[0],
	) => Effect.Effect<A, E>,
) =>
	client
		.rpcCall((rpc) => Effect.flip(call(rpc)))
		.then(({ message }) => message);

const BLANK: BrowserOpenTarget = { _tag: "url", url: "about:blank" };

const LaunchRecord = Schema.fromJsonString(
	Schema.Struct({ browser: Schema.Struct({ pid: Schema.Number }) }),
);

describe("Browser Tabs", () => {
	// test-waits-allow timeout-override: one walk opens 23 real tabs across six sessions and runs a turn.
	it("opens, lists, caps, switches, adopts popups and closes tabs with their sessions", async () => {
		process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"] = "1000";
		process.env["CONDUIT_PORT_WATCH_HOLD_MS"] = "0";
		const project = await createDaemonProject("chat-simple", {
			pageBrowserPath: executable,
		}).finally(() => {
			delete process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"];
			delete process.env["CONDUIT_PORT_WATCH_HOLD_MS"];
		});
		const otherRoot = mkdtempSync(join(tmpdir(), "browser-tabs-other-"));
		try {
			const { run } = project;
			const user = await project.connectWsClient();
			await user.waitForInitialState();
			const first = user.getActiveSessionId() ?? "";
			await run(
				Effect.andThen(
					addWithoutOpening(
						{ slug: "other", title: "other", folders: [otherRoot] },
						{ silent: true },
					),
					openRegisteredProject("other"),
				),
			);
			const other = new TestWsClient(
				`ws://127.0.0.1:${project.port}/rpc?p=other`,
			);
			await other.waitForOpen();
			const tabsOf = (tabs: readonly BrowserTabEntry[], sessionId: string) =>
				tabs.filter((tab) => tab.sessionId === sessionId);
			const pageOf = (tabId: BrowserTabId) =>
				run(BrowserTabs.use((tabs) => tabs.page(tabId)));
			const contextCount = (page: Page) =>
				page.context().browser()?.contexts().length;

			// One of the session's Servers, once the port watcher lists it.
			const serverPort = await startServer("Tabs fixture", first);
			await run(
				Effect.scoped(
					Effect.gen(function* () {
						const activity = yield* SessionActivityTag;
						const changes = yield* activity.subscribe;
						const listed = () =>
							activity.background.ports().get(serverPort) === first;
						if (!listed())
							yield* Stream.runDrain(changes.pipe(Stream.takeUntil(listed)));
					}),
				),
			);

			// You open a tab on the session's Server; another project's client sees it load.
			const served = await openTab(user, first, {
				_tag: "server",
				port: serverPort,
			});
			const seen = await listWhere(other, (tabs) =>
				tabs.some((tab) => tab.tabId === served && !tab.loading),
			);
			const servedEntry = seen.find((tab) => tab.tabId === served);
			report["openOnServer"] = { seenFromOtherProject: servedEntry };
			expect(servedEntry).toMatchObject({
				projectSlug: project.slug,
				sessionId: first,
				url: `http://localhost:${serverPort}/`,
				title: "Tabs fixture",
				driver: "user",
				driverEpoch: 0,
				visitId: null,
				crashed: false,
			});

			// A tab on a loopback port no session's Server holds never reaches it.
			const unownedPort = await startServer("Unowned", undefined);
			const refusedTab = await openTab(user, first, {
				_tag: "server",
				port: unownedPort,
			});
			const refusedEntry = (
				await listWhere(other, (tabs) =>
					tabs.some((tab) => tab.tabId === refusedTab && !tab.loading),
				)
			).find((tab) => tab.tabId === refusedTab);
			const unownedHits = await fetch(
				`http://127.0.0.1:${unownedPort}/hits`,
			).then((response) => response.text());
			report["unownedPort"] = { entry: refusedEntry, hits: unownedHits };
			expect(refusedEntry?.title).not.toBe("Unowned");
			expect(unownedHits).toBe("0");
			await user.rpcCall((rpc) => rpc.CloseBrowserTab({ tabId: refusedTab }));

			// The agent's open starts a Page Visit, which the list entry carries.
			const agentEntry = await run(
				BrowserTabs.use((tabs) =>
					tabs.open({ sessionId: first, target: BLANK, by: "agent" }),
				),
			);
			const listedVisit = (
				await listWhere(other, (tabs) =>
					tabs.some((tab) => tab.tabId === agentEntry.tabId),
				)
			).find((tab) => tab.tabId === agentEntry.tabId)?.visitId;
			report["pageVisit"] = { opened: agentEntry.visitId, listed: listedVisit };
			expect(agentEntry.visitId).toMatch(/^visit-/);
			expect(listedVisit).toBe(agentEntry.visitId);

			// Two switches carrying the same epoch: one lands, the other loses.
			const switches = await Promise.allSettled(
				(["agent", "user"] as const).map((driver) =>
					user.rpcCall((rpc) =>
						rpc
							.SetBrowserDriver({ tabId: served, driver, epoch: 0 })
							.pipe(Effect.flip),
					),
				),
			);
			const outcomes = switches.map((outcome) =>
				outcome.status === "fulfilled" ? outcome.value.message : "accepted",
			);
			const afterSwitch = (
				await listWhere(other, (tabs) =>
					tabs.some((tab) => tab.tabId === served && tab.driverEpoch === 1),
				)
			).find((tab) => tab.tabId === served);
			report["driverRace"] = { outcomes, after: afterSwitch };
			expect(outcomes.filter((outcome) => outcome === "accepted")).toHaveLength(
				1,
			);
			expect(outcomes).toContain(
				"Someone else switched who drives this tab first.",
			);
			expect(afterSwitch?.driver).toBe("agent");

			// You take the agent's tab; the Run ending leaves it yours.
			await user.rpcCall((rpc) =>
				rpc.SetBrowserDriver({
					tabId: agentEntry.tabId,
					driver: "user",
					epoch: 0,
				}),
			);
			await user.sendMessage("Reply with just the word 'pong'. Nothing else.");
			await user.waitForTurnEnd(first, 20_000);
			const afterRun = (await listWhere(other, () => true)).find(
				(tab) => tab.tabId === agentEntry.tabId,
			);
			report["runEnd"] = {
				driver: afterRun?.driver,
				epoch: afterRun?.driverEpoch,
			};
			expect(afterRun).toMatchObject({ driver: "user", driverEpoch: 1 });

			// The page's popup becomes the session's third tab, driven as its opener is.
			const opener = await pageOf(served);
			await opener.click("#pop");
			const withPopup = tabsOf(
				await listWhere(other, (tabs) =>
					tabsOf(tabs, first).some((tab) => tab.title === "Popup"),
				),
				first,
			);
			const popup = withPopup.find((tab) => tab.title === "Popup");
			report["popupAdopted"] = popup;
			expect(withPopup).toHaveLength(3);
			expect(popup).toMatchObject({
				url: `http://localhost:${serverPort}/popup`,
				driver: "agent",
				visitId: null,
			});

			// A popup that closes itself leaves the list; the next one is adopted again.
			if (popup === undefined) throw new Error("The popup is not listed.");
			await (await pageOf(popup.tabId)).evaluate(() => window.close());
			const afterSelfClose = tabsOf(
				await listWhere(other, (tabs) => tabsOf(tabs, first).length === 2),
				first,
			);
			report["popupSelfClosed"] = { sessionTabs: afterSelfClose.length };
			await opener.click("#pop");
			await listWhere(other, (tabs) => tabsOf(tabs, first).length === 3);

			// The fourth fills the session; its next popup is closed, not listed.
			await openTab(user, first, BLANK);
			const refusedPopup = new Promise<string>((resolve) =>
				opener
					.context()
					.once("page", (page) =>
						page.once("close", () => resolve(page.url())),
					),
			);
			await opener.click("#pop");
			const closedPopupUrl = await refusedPopup;
			const atCap = tabsOf(await listWhere(other, () => true), first).length;
			report["popupAtCap"] = { closedPopupUrl, sessionTabs: atCap };
			expect(atCap).toBe(BROWSER_TABS_PER_SESSION_MAX);

			// The fifth tab in a session is refused by name.
			const sessionFull = await refusal(user, (rpc) =>
				rpc.OpenBrowserTab({ sessionId: first, target: BLANK }),
			);
			report["sessionCap"] = sessionFull;
			expect(sessionFull).toBe(
				`This session already has ${BROWSER_TABS_PER_SESSION_MAX} tabs open; close one first.`,
			);

			// Four more sessions fill the daemon; one more tab anywhere is refused.
			const sessions: string[] = [];
			for (
				let index = 0;
				index < BROWSER_TABS_MAX / BROWSER_TABS_PER_SESSION_MAX - 1;
				index++
			)
				sessions.push(
					String((await user.createSession(`Tabs ${index}`))["id"]),
				);
			for (const sessionId of sessions)
				for (let tab = 0; tab < BROWSER_TABS_PER_SESSION_MAX; tab++)
					await openTab(user, sessionId, BLANK);
			const spare = String((await user.createSession("Spare"))["id"]);
			const daemonFull = await refusal(user, (rpc) =>
				rpc.OpenBrowserTab({ sessionId: spare, target: BLANK }),
			);
			const total = (
				await listWhere(other, (tabs) => tabs.length === BROWSER_TABS_MAX)
			).length;
			report["daemonCap"] = { refusedTab: total + 1, message: daemonFull };
			expect(daemonFull).toBe(
				`Conduit already has ${BROWSER_TABS_MAX} tabs open; close one first.`,
			);

			// Each session's tabs share one context, discarded with its last tab.
			const [removed = "", detached = "", emptied = ""] = sessions;
			const contextsBefore = contextCount(opener);
			const emptiedTabs = tabsOf(await listWhere(other, () => true), emptied);
			for (const { tabId } of emptiedTabs)
				await user.rpcCall((rpc) => rpc.CloseBrowserTab({ tabId }));
			const contextsAfterLastTab = contextCount(opener);

			// Removing a session closes its tabs and its context.
			await user.deleteSession(removed);
			const afterRemove = await listWhere(
				other,
				(tabs) => tabsOf(tabs, removed).length === 0,
			);
			const contextsAfterRemove = contextCount(opener);

			// Detaching a session does the same.
			await run(
				OwnerScopes.use((owners) =>
					owners.close({ kind: "session", sessionId: detached }, "detach"),
				),
			);
			const afterDetach = await listWhere(
				other,
				(tabs) => tabsOf(tabs, detached).length === 0,
			);
			const contextsAfterDetach = contextCount(opener);
			report["sessionEnds"] = {
				contexts: {
					before: contextsBefore,
					afterLastTabClosed: contextsAfterLastTab,
					afterRemove: contextsAfterRemove,
					afterDetach: contextsAfterDetach,
				},
				tabsAfterRemove: afterRemove.length,
				tabsAfterDetach: afterDetach.length,
			};
			expect(contextsBefore).toBe(sessions.length + 1);
			expect(contextsAfterLastTab).toBe(sessions.length);
			expect(contextsAfterRemove).toBe(sessions.length - 1);
			expect(contextsAfterDetach).toBe(sessions.length - 2);
			expect(afterDetach).toHaveLength(
				BROWSER_TABS_MAX - 3 * BROWSER_TABS_PER_SESSION_MAX,
			);

			// A fork starts with no tabs.
			const fork = String((await user.forkSession({ sessionId: first }))["id"]);
			const forkTabs = tabsOf(await listWhere(other, () => true), fork);
			report["fork"] = { source: first, fork, forkTabs: forkTabs.length };
			expect(fork).not.toBe(first);
			expect(forkTabs).toEqual([]);

			// Killing Chromium marks every tab crashed; a closed one makes room for a new browser.
			const processes = join(project.configDir, "page-browser", "processes");
			const pids = readdirSync(processes).map(
				(name) =>
					Schema.decodeUnknownSync(LaunchRecord)(
						readFileSync(join(processes, name), "utf8"),
					).browser.pid,
			);
			expect(pids).toHaveLength(1);
			process.kill(pids[0] ?? 0, "SIGKILL");
			const crashed = await listWhere(
				other,
				(tabs) => tabs.length > 0 && tabs.every((tab) => tab.crashed),
			);
			const crashedPage = await run(
				Effect.flip(BrowserTabs.use((tabs) => tabs.page(served))),
			);
			await user.rpcCall((rpc) => rpc.CloseBrowserTab({ tabId: served }));
			const reopened = await openTab(user, first, {
				_tag: "server",
				port: serverPort,
			});
			const recovered = (
				await listWhere(other, (tabs) =>
					tabs.some(
						(tab) => tab.tabId === reopened && tab.title === "Tabs fixture",
					),
				)
			).find((tab) => tab.tabId === reopened);
			report["crash"] = {
				crashedTabs: crashed.length,
				pageError: crashedPage._tag,
				reopened: recovered,
			};
			expect(crashed).toHaveLength(afterDetach.length);
			expect(crashedPage._tag).toBe("BrowserTabCrashed");
			expect(recovered?.crashed).toBe(false);
			await other.close();
		} finally {
			await project.stop();
			rmSync(otherRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it("keeps a stopped agent action on the tab until it settles, so the next waits for it", async () => {
		const project = await createDaemonProject("chat-simple", {
			pageBrowserPath: executable,
		});
		try {
			const user = await project.connectWsClient();
			await user.waitForInitialState();
			const sessionId = user.getActiveSessionId() ?? "";
			const order = await project.run(
				Effect.gen(function* () {
					const tabs = yield* BrowserTabs;
					const { tabId } = yield* tabs.open({
						sessionId,
						target: BLANK,
						by: "agent",
					});
					const began = yield* Deferred.make<void>();
					const settle = yield* Deferred.make<void>();
					const order: string[] = [];
					const stopped = yield* Effect.forkChild(
						tabs.act(tabId, () =>
							Deferred.succeed(began, undefined).pipe(
								Effect.andThen(Deferred.await(settle)),
								Effect.andThen(
									Effect.sync(() => order.push("stopped settled")),
								),
							),
						),
					);
					yield* Deferred.await(began);
					yield* Fiber.interrupt(stopped);
					const next = yield* Effect.forkChild(
						tabs.act(tabId, () => Effect.sync(() => order.push("next ran"))),
					);
					yield* Deferred.succeed(settle, undefined);
					yield* Fiber.join(next);
					return order;
				}),
			);
			report["stoppedAction"] = order;
			expect(order).toEqual(["stopped settled", "next ran"]);
		} finally {
			await project.stop();
		}
	});

	it("reaps a tab nobody uses after the idle time, and keeps one in use", async () => {
		const project = await createDaemonProject("chat-simple", {
			pageBrowserPath: executable,
			browserTabIdleCloseMs: IDLE_CLOSE_MS,
		});
		try {
			const user = await project.connectWsClient();
			await user.waitForInitialState();
			const sessionId = user.getActiveSessionId() ?? "";
			const openedAt = Date.now();
			const unwatched = await openTab(user, sessionId, BLANK);
			const used = await openTab(user, sessionId, BLANK);
			const keepUsing = setInterval(
				() =>
					void project
						.run(BrowserTabs.use((tabs) => tabs.markUsed(used)))
						.catch(() => {}),
				IDLE_CLOSE_MS / 5,
			);
			try {
				const reaped = await listWhere(
					user,
					(tabs) => !tabs.some((tab) => tab.tabId === unwatched),
				);
				const reapedAfterMs = Date.now() - openedAt;
				report["idle"] = {
					idleCloseMs: IDLE_CLOSE_MS,
					reapedAfterMs,
					remaining: reaped.map((tab) => tab.tabId),
					unwatched,
					used,
				};
				expect(reapedAfterMs).toBeGreaterThanOrEqual(IDLE_CLOSE_MS);
				expect(reaped.map((tab) => tab.tabId)).toEqual([used]);
			} finally {
				clearInterval(keepUsing);
			}
			const gone = await refusal(user, (rpc) =>
				rpc.CloseBrowserTab({ tabId: unwatched }),
			);
			report["goneTab"] = gone;
			expect(gone).toBe(`Browser tab ${unwatched} is gone; open it again.`);
		} finally {
			await project.stop();
		}
	});
});
