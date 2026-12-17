// Native UI stand-ins (6zn97.22): a page's select menus and dialogs through the user's stream
// socket, in an in-process daemon with the real Page Browser and a session Server. What this
// must catch:
// - a click on a select, in the top frame or an iframe, opens Chromium's own (unseen) menu
//   instead of sending one, or sends options or a position that are not the select's;
// - a choice through the socket leaves the select unchanged, or changes it without the
//   change event a page listens for, or lands while the agent drives;
// - a choice for a menu that closed reaches the page, or the menu lingers after a choice;
// - a dialog kind never reaches the socket;
// - your answer to an alert, confirm, prompt, leave-page or sign-in does not reach the page
//   while you drive, or does while the agent drives;
// - a sign-in accepted without credentials, or by the agent, signs in; your credentials do not.
// Writes test-results/page-tools/browser-stand-ins/report.json.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Effect, Option, Schema, Stream } from "effect";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
	BROWSER_STREAM_FORMAT,
	BROWSER_STREAM_PATH,
	type BrowserDriver,
	BrowserStreamDown,
	type BrowserStreamUp,
	type BrowserTabEntry,
	type BrowserTabId,
	type PageDialog,
} from "../../../src/lib/contracts/browser.js";
import { BrowserTabs } from "../../../src/lib/domain/daemon/Services/browser-tabs.js";
import { SessionActivityTag } from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { createDaemonProject } from "../../helpers/in-process-daemon.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";

const RESULTS = join(
	process.cwd(),
	"test-results",
	"page-tools",
	"browser-stand-ins",
);
const report: Record<string, unknown> = { ticket: "conduit-test-6zn97.22" };
let executable = "";
let server: ReturnType<typeof spawn> | undefined;

// The session's Server: a select in the page and one in an iframe, each counting its
// changes, and a page behind HTTP sign-in.
const SERVER = `const select = (id) => \`<select id="\${id}" onchange="window.changes = (window.changes ?? 0) + 1" style="font-size:16px;width:220px">
	<option value="standard">Standard</option><option value="express">Express</option><option value="pickup" disabled>Pickup</option>
	<optgroup label="Later" disabled><option value="tomorrow">Tomorrow</option></optgroup>
</select>\`;
require("node:http").createServer((req, res) => {
	res.setHeader("content-type", "text/html");
	if (req.url === "/frame") return res.end(\`<body style="margin:20px">\${select("inner")}</body>\`);
	if (req.url === "/private") {
		const signedIn = req.headers.authorization === "Basic " + Buffer.from("ada:secret").toString("base64");
		if (signedIn) return res.end("<title>Signed in</title>signed in");
		res.writeHead(401, { "www-authenticate": 'Basic realm="fixture"' });
		return res.end("sign in first");
	}
	res.end(\`<title>Checkout</title><body style="margin:40px">\${select("top")}
<iframe src="/frame" style="position:absolute;left:60px;top:200px;width:320px;height:120px;border:0"></iframe></body>\`);
}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;

/** Starts the fixture inside `sessionId`; resolves to its port once it listens. */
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

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

afterAll(() => {
	if (server?.exitCode === null) server.kill("SIGKILL");
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(
		join(RESULTS, "report.json"),
		`${JSON.stringify(report, null, "\t")}\n`,
	);
});

const decodeDown = Schema.decodeUnknownSync(
	Schema.fromJsonString(BrowserStreamDown),
);

type Down<Tag extends BrowserStreamDown["_tag"]> = Extract<
	BrowserStreamDown,
	{ _tag: Tag }
>;

const NO_MODIFIERS = { alt: false, ctrl: false, meta: false, shift: false };

// test-waits-allow timeout-override: the daemon starts, launches the real browser and watches the Server's port.
it("sends select menus and dialogs to your viewer, and applies your choices and answers only while you drive", async () => {
	// The port watcher lists the session's Server within a second.
	process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"] = "1000";
	process.env["CONDUIT_PORT_WATCH_HOLD_MS"] = "0";
	const project = await createDaemonProject("chat-simple", {
		pageBrowserPath: executable,
	}).finally(() => {
		delete process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"];
		delete process.env["CONDUIT_PORT_WATCH_HOLD_MS"];
	});
	try {
		const user = await project.connectWsClient();
		await user.waitForInitialState();
		const sessionId = user.getActiveSessionId() ?? "";
		const serverPort = await startServer(sessionId);
		await project.run(
			Effect.scoped(
				Effect.gen(function* () {
					const activity = yield* SessionActivityTag;
					const changes = yield* activity.subscribe;
					const ours = () =>
						activity.background.ports().get(serverPort) === sessionId;
					if (!ours())
						yield* Stream.runDrain(changes.pipe(Stream.takeUntil(ours)));
				}),
			),
		);
		const tabId: BrowserTabId = await user
			.rpcCall((rpc) =>
				rpc.OpenBrowserTab({
					sessionId,
					target: { _tag: "server", port: serverPort },
				}),
			)
			.then((opened) => opened.tabId);
		const page: Page = await project.run(
			BrowserTabs.use((tabs) => tabs.page(tabId)),
		);
		await page.waitForLoadState("load");
		const entryWhere = (predicate: (entry: BrowserTabEntry) => boolean) =>
			user
				.rpcCall((rpc) =>
					rpc.SubscribeBrowserTabs({}).pipe(
						Stream.map(({ tabs }) => tabs.find((tab) => tab.tabId === tabId)),
						Stream.filter(
							(entry): entry is BrowserTabEntry =>
								entry !== undefined && predicate(entry),
						),
						Stream.runHead,
					),
				)
				.then(Option.getOrThrow);
		const drive = async (driver: BrowserDriver) => {
			const { driverEpoch } = await entryWhere(() => true);
			await user.rpcCall((rpc) =>
				rpc.SetBrowserDriver({ tabId, driver, epoch: driverEpoch }),
			);
			await entryWhere((entry) => entry.driver === driver);
		};
		const agentAnswers = (answer: { accept: boolean; promptText?: string }) =>
			project.run(
				BrowserTabs.use((tabs) => tabs.answerDialog(tabId, answer, "agent")),
			);

		// Your viewer, which waits on what the socket sends next.
		const viewer = new WebSocket(
			`ws://127.0.0.1:${project.port}${BROWSER_STREAM_PATH}?tabId=${tabId}&viewer=full&format=${BROWSER_STREAM_FORMAT}`,
		);
		const waiting = new Set<(message: BrowserStreamDown) => boolean>();
		// Frames come as bytes, which this test has no use for.
		viewer.on("message", (data: Buffer, isBinary: boolean) => {
			if (isBinary) return;
			const message = decodeDown(data.toString());
			for (const take of waiting) if (take(message)) waiting.delete(take);
		});
		await new Promise((resolve, reject) => {
			viewer.once("open", resolve);
			viewer.once("error", reject);
		});
		const next = <Tag extends BrowserStreamDown["_tag"]>(
			tag: Tag,
			found: (message: Down<Tag>) => boolean,
		) =>
			new Promise<Down<Tag>>((resolve) => {
				waiting.add((message) => {
					if (message._tag !== tag || !found(message as Down<Tag>))
						return false;
					resolve(message as Down<Tag>);
					return true;
				});
			});
		const send = (message: BrowserStreamUp) =>
			viewer.send(JSON.stringify(message));
		const click = (box: {
			x: number;
			y: number;
			width: number;
			height: number;
		}) => {
			const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
			for (const kind of ["down", "up"] as const)
				send({
					_tag: "pointer",
					kind,
					...at,
					button: "left",
					clickCount: 1,
					modifiers: NO_MODIFIERS,
				});
		};

		expect((await entryWhere(() => true)).driver).toBe("user");
		const top = page.locator("#top");
		const inner = page.frameLocator("iframe").locator("#inner");
		await inner.waitFor();
		const innerFrame = page.frame({ url: /\/frame$/ });
		if (innerFrame === null) throw new Error("the iframe never loaded");

		// Your click on the top select sends its menu, and your choice changes it once.
		const topBox = await top.boundingBox();
		if (topBox === null) throw new Error("the top select has no box");
		const topOpened = next("selectMenu", ({ menu }) => menu !== null);
		click(topBox);
		const topMenu = (await topOpened).menu;
		report["topMenu"] = topMenu;
		expect(topMenu?.options).toEqual([
			{ value: "standard", label: "Standard", selected: true, disabled: false },
			{ value: "express", label: "Express", selected: false, disabled: false },
			{ value: "pickup", label: "Pickup", selected: false, disabled: true },
			{ value: "tomorrow", label: "Tomorrow", selected: false, disabled: true },
		]);
		expect(topMenu?.anchor).toEqual(topBox);
		if (topMenu === null || topMenu === undefined) return;
		const topClosed = next("selectMenu", ({ menu }) => menu === null);
		send({
			_tag: "selectChoice",
			selectId: topMenu.selectId,
			values: ["express"],
		});
		await topClosed;
		expect(await top.inputValue()).toBe("express");
		expect(await page.evaluate("window.changes")).toBe(1);
		// A choice for the menu that closed reaches nothing.
		send({
			_tag: "selectChoice",
			selectId: topMenu.selectId,
			values: ["standard"],
		});

		// The iframe's select sends its options and its position in the page, not the frame.
		const innerBox = await inner.boundingBox();
		if (innerBox === null) throw new Error("the iframe's select has no box");
		const innerOpened = next("selectMenu", ({ menu }) => menu !== null);
		click(innerBox);
		const innerMenu = (await innerOpened).menu;
		report["iframeMenu"] = innerMenu;
		expect(innerMenu?.anchor).toEqual(innerBox);
		expect(innerMenu?.anchor.x).toBeGreaterThanOrEqual(80);
		expect(innerMenu?.anchor.y).toBeGreaterThanOrEqual(220);
		if (innerMenu === null || innerMenu === undefined) return;

		// Handing the agent control closes the menu, as the agent may change the
		// select; your choice from it is dropped, and once you drive again a new
		// menu's choice lands.
		const handedOver = next("selectMenu", ({ menu }) => menu === null);
		await drive("agent");
		await handedOver;
		send({
			_tag: "selectChoice",
			selectId: innerMenu.selectId,
			values: ["express"],
		});
		await drive("user");
		expect(await inner.inputValue()).toBe("standard");
		const innerReopened = next("selectMenu", ({ menu }) => menu !== null);
		click(innerBox);
		const reopenedMenu = (await innerReopened).menu;
		if (reopenedMenu === null || reopenedMenu === undefined) return;
		const innerClosed = next("selectMenu", ({ menu }) => menu === null);
		send({
			_tag: "selectChoice",
			selectId: reopenedMenu.selectId,
			values: ["express"],
		});
		await innerClosed;
		expect(await inner.inputValue()).toBe("express");
		expect(await innerFrame.evaluate("window.changes")).toBe(1);
		expect(await top.inputValue()).toBe("express");
		expect(await page.evaluate("window.changes")).toBe(1);

		// A menu closes when its iframe navigates away.
		const reopened = next("selectMenu", ({ menu }) => menu !== null);
		click(innerBox);
		await reopened;
		const leftClosed = next("selectMenu", ({ menu }) => menu === null);
		await innerFrame.goto(innerFrame.url());
		await leftClosed;

		// Conduit's hooks in the page answer it nothing, so focus moving and menus
		// opening log no errors there.
		const { consoleErrors } = await project.run(
			BrowserTabs.use((tabs) => tabs.diagnostics(tabId)),
		);
		expect(consoleErrors).toEqual([]);

		// Each page dialog reaches the socket. Your answer reaches the page while you drive;
		// while the agent drives it is dropped, and the agent's own answer lands instead.
		const asked = async (open: () => Promise<unknown>) => {
			const shown = next("dialog", ({ dialog }) => dialog !== null);
			await open();
			const { dialog } = await shown;
			if (dialog === null) throw new Error("no dialog");
			return dialog;
		};
		const answered = (dialog: PageDialog) =>
			next("dialog", ({ dialog }) => dialog === null).then(() => dialog);
		const ask = (script: string) => () =>
			page.evaluate(
				`window.answer = undefined; setTimeout(() => { window.answer = ${script}; })`,
			);
		const kinds = [
			{
				kind: "alert",
				script: `alert("Saved") ?? "closed"`,
				user: "closed",
				agent: "closed",
			},
			{
				kind: "confirm",
				script: `confirm("Discard?")`,
				user: true,
				agent: false,
			},
			{
				kind: "prompt",
				script: `prompt("Name?", "Ada")`,
				user: "Grace",
				agent: null,
			},
		] as const;
		const results: Record<string, unknown> = {};
		for (const { kind, script, user: yours, agent } of kinds) {
			const dialog = await asked(ask(script));
			expect(dialog.kind).toBe(kind);
			send({
				_tag: "dialogAnswer",
				dialogId: dialog.dialogId,
				accept: true,
				promptText: "Grace",
			});
			await answered(dialog);
			const byYou = await page.evaluate("window.answer");
			expect(byYou).toEqual(yours);

			await drive("agent");
			const held = await asked(ask(script));
			send({
				_tag: "dialogAnswer",
				dialogId: held.dialogId,
				accept: true,
				promptText: "Grace",
			});
			expect((await entryWhere(() => true)).dialog).toEqual(held);
			const closed = answered(held);
			await agentAnswers({ accept: false });
			await closed;
			const byAgent = await page.evaluate("window.answer");
			expect(byAgent).toEqual(agent);
			await drive("user");
			results[kind] = { dialog, byYou, whileAgentDrives: byAgent };
		}

		// A leave-page dialog, with the sticky activation the browser wants.
		await page.evaluate(
			`addEventListener("beforeunload", (event) => event.preventDefault())`,
		);
		await page.mouse.click(5, 5);
		const leave = await asked(() =>
			page.evaluate("setTimeout(() => location.reload())"),
		);
		expect(leave.kind).toBe("beforeunload");
		await drive("agent");
		send({ _tag: "dialogAnswer", dialogId: leave.dialogId, accept: true });
		expect((await entryWhere(() => true)).dialog).toEqual(leave);
		await drive("user");
		const left = page.waitForEvent("load");
		send({ _tag: "dialogAnswer", dialogId: leave.dialogId, accept: true });
		await answered(leave);
		await left;
		expect(await page.evaluate("window.changes")).toBeUndefined();
		results["beforeunload"] = { dialog: leave, byYou: "left the page" };

		// A sign-in: accepting without credentials, or with yours while the agent drives,
		// signs nobody in; your credentials while you drive do.
		const signIn = await asked(() =>
			page.goto(`http://localhost:${serverPort}/private`),
		);
		expect(signIn).toMatchObject({
			kind: "httpAuth",
			message: `localhost:${serverPort} asks you to sign in.`,
		});
		const credentials = { username: "ada", password: "secret" };
		send({ _tag: "dialogAnswer", dialogId: signIn.dialogId, accept: true });
		await drive("agent");
		send({
			_tag: "dialogAnswer",
			dialogId: signIn.dialogId,
			accept: true,
			signIn: credentials,
		});
		const signInRefused = await project.run(
			BrowserTabs.use((tabs) =>
				Effect.flip(tabs.answerDialog(tabId, { accept: true }, "agent")),
			),
		);
		expect(signInRefused._tag).toBe("BrowserSignInDismissOnly");
		expect((await entryWhere(() => true)).dialog).toEqual(signIn);
		await drive("user");
		const signedIn = page.waitForURL(/\/private$/, { waitUntil: "load" });
		send({
			_tag: "dialogAnswer",
			dialogId: signIn.dialogId,
			accept: true,
			signIn: credentials,
		});
		await answered(signIn);
		await signedIn;
		await page.waitForFunction(() => document.title === "Signed in");
		results["httpAuth"] = { dialog: signIn, byYou: await page.title() };
		report["dialogs"] = results;
		viewer.close();
	} finally {
		await project.stop();
	}
});
