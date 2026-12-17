// Page dialogs, size and appearance (6zn97.13) through the agent's Browser Tools and the user's
// stream socket, in an in-process daemon with the real Page Browser. What this must catch:
// - a leave-page dialog is answered by Playwright before anyone sees it, or never shows in
//   browser_status, or browser_snapshot reads past it;
// - the agent's act, evaluate, navigate or wait_for runs while a dialog holds the page, or
//   runs once it is answered after being refused, or its click that opens one waits out its
//   timeout;
// - the user's answer lands while the agent drives, or the agent's while the user does;
// - two answers to one dialog both reach the page, or the second is told anything but
//   "already answered", whoever sent it;
// - a stale dialog id from the user answers the dialog now showing;
// - browser_dialog runs in plan mode without asking, or resize or appearance ask;
// - after the user picks follow and the agent sets dark, the page is not dark;
// - a size or appearance set while a dialog holds the page never returns, is lost, or
//   lands out of order, so a resize then Fill leaves the resize;
// - the user's click that opens a dialog holds up their answer to it;
// - the user's navigation while a dialog is open wedges the page, or the dialog lingers;
// - Fill does not give back the size the tab opened at;
// - resize or appearance work while the user drives.
// Writes test-results/page-tools/browser-dialogs/report.json.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
} from "../../../src/lib/contracts/browser.js";
import type { PageToolReply } from "../../../src/lib/contracts/page.js";
import { BrowserTabs } from "../../../src/lib/domain/daemon/Services/browser-tabs.js";
import { ProviderAdapters } from "../../../src/lib/domain/daemon/Services/provider-adapters.js";
import { answerConduitTool } from "../../../src/lib/provider/conduit-tools.js";
import {
	createDaemonProject,
	type DaemonProject,
} from "../../helpers/in-process-daemon.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";

const RESULTS = join(
	process.cwd(),
	"test-results",
	"page-tools",
	"browser-dialogs",
);
const report: Record<string, unknown> = { ticket: "conduit-test-6zn97.13" };
let executable = "";

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

afterAll(() => {
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(
		join(RESULTS, "report.json"),
		`${JSON.stringify(report, null, "\t")}\n`,
	);
});

const decodeDown = Schema.decodeUnknownSync(
	Schema.fromJsonString(BrowserStreamDown),
);

// test-waits-allow timeout-override: the daemon starts and launches the real browser.
it("holds each dialog for whoever drives, answers it once, and sets size and appearance only for the driver", async () => {
	const configDir = mkdtempSync(join(tmpdir(), "browser-dialogs-"));
	const project: DaemonProject = await createDaemonProject("chat-simple", {
		configDir,
		pageBrowserPath: executable,
	});
	try {
		const user = await project.connectWsClient();
		await user.waitForInitialState();
		const sessionId = user.getActiveSessionId() ?? "";
		const tabId: BrowserTabId = await user
			.rpcCall((rpc) =>
				rpc.OpenBrowserTab({
					sessionId,
					target: { _tag: "url", url: "about:blank" },
				}),
			)
			.then((opened) => opened.tabId);
		const page: Page = await project.run(
			BrowserTabs.use((tabs) => tabs.page(tabId)),
		);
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

		// The agent's calls, in plan mode, recording which ones ask.
		const asked: string[] = [];
		const call = (toolName: string, args: object) =>
			project
				.run(
					Effect.flatMap(ProviderAdapters, ({ browserTools }) =>
						answerConduitTool(
							{
								browserTools,
								approvals: {
									mode: () => Effect.succeed("plan"),
									ask: () =>
										Effect.sync(() => {
											asked.push(toolName);
											return "allowed" as const;
										}),
								},
							},
							sessionId,
							{ toolName, arguments: { tabId, ...args } },
						),
					),
				)
				.then((reply: PageToolReply): Record<string, unknown> => {
					if (!reply.ok) return { error: reply.error };
					const [first] = reply.content;
					return first?.type === "text" ? JSON.parse(first.text) : {};
				});
		/** The user's late answer, through the same service function the stream uses. */
		const userAnswers = (dialogId: string) =>
			project.run(
				BrowserTabs.use((tabs) =>
					Effect.flip(
						tabs.answerDialog(tabId, { dialogId, accept: true }, "user"),
					),
				),
			);

		// The user's viewer, which is told about each dialog and answers it.
		const viewer = new WebSocket(
			`ws://127.0.0.1:${project.port}${BROWSER_STREAM_PATH}?tabId=${tabId}&viewer=mini&format=${BROWSER_STREAM_FORMAT}`,
		);
		const down: BrowserStreamDown[] = [];
		// Frames come as bytes, which this test has no use for.
		viewer.on("message", (data: Buffer, isBinary: boolean) => {
			if (!isBinary) down.push(decodeDown(data.toString()));
		});
		await new Promise((resolve, reject) => {
			viewer.once("open", resolve);
			viewer.once("error", reject);
		});
		const send = (message: BrowserStreamUp) =>
			viewer.send(JSON.stringify(message));

		// A page that asks before it is left, with the sticky activation the browser wants.
		await entryWhere((entry) => !entry.loading);
		await page.setContent(
			`<p>Unsaved</p><script>addEventListener("beforeunload", (event) => event.preventDefault())</script>`,
		);
		await page.click("p");
		await drive("agent");
		await page.evaluate("setTimeout(() => location.reload())");
		const leaving = await entryWhere((entry) => entry.dialog !== undefined);
		const leave = leaving.dialog;
		report["leaveDialog"] = leave;
		expect(leave?.kind).toBe("beforeunload");
		if (leave === undefined) return;
		expect((await call("browser_status", {}))["dialog"]).toEqual(leave);
		expect(await call("browser_snapshot", {})).toEqual({
			error:
				"The page has a pending beforeunload dialog: answer it with browser_dialog first.",
		});

		// The agent drives, so the user's answer leaves the dialog pending.
		send({ _tag: "dialogAnswer", dialogId: leave.dialogId, accept: true });
		const userWhileAgent = await userAnswers(leave.dialogId);
		report["userWhileAgentDrives"] = userWhileAgent.message;
		expect(userWhileAgent._tag).toBe("BrowserTabAgentDrives");
		expect((await entryWhere(() => true)).dialog).toEqual(leave);

		// The dialog holds the page, yet the user's follow and the agent's sizes return at once.
		const opened = page.viewportSize();
		await user.rpcCall((rpc) =>
			rpc.SetBrowserTabAppearance({ tabId, appearance: "follow" }),
		);
		const sized = await call("browser_resize", { width: 500, height: 700 });
		const filledWhileAsked = await call("browser_resize", { viewport: "fill" });

		// Two answers at once: one leaves the page, the other was too late, as is the user's.
		const answers = await Promise.all([
			call("browser_dialog", { accept: true }),
			call("browser_dialog", { accept: true }),
		]);
		report["concurrentAnswers"] = answers;
		expect(answers).toContainEqual({
			tabId,
			visitId: leaving.visitId,
			answered: {
				kind: "beforeunload",
				message: leave.message,
				accepted: true,
			},
		});
		expect(answers).toContainEqual({
			error: "This dialog was already answered, or none is open.",
		});
		expect((await userAnswers(leave.dialogId))._tag).toBe(
			"BrowserDialogAnswered",
		);
		await page.waitForFunction(
			() => !document.body.textContent?.includes("Unsaved"),
		);
		expect(down.filter((message) => message._tag === "dialog")).toEqual([
			{ _tag: "dialog", dialog: leave },
			{ _tag: "dialog", dialog: null },
		]);
		expect(asked).toEqual(["browser_dialog", "browser_dialog"]);

		// After the user's follow, the agent's dark wins, and Fill after the size. A size
		// holds until Fill, which gives back the size the tab opened at.
		const dark = await call("browser_set_appearance", { appearance: "dark" });
		const pageLooks = () =>
			page.evaluate(
				() =>
					`${matchMedia("(prefers-color-scheme: dark)").matches} ${innerWidth}x${innerHeight}`,
			);
		const afterAnswer = await pageLooks();
		const resized = await call("browser_resize", { width: 500, height: 700 });
		const darkPage = await pageLooks();
		const filled = await call("browser_resize", { viewport: "fill" });
		report["settings"] = {
			opened,
			sized,
			filledWhileAsked,
			dark,
			afterAnswer,
			resized,
			darkPage,
			filled,
		};
		expect(dark).toEqual({
			tabId,
			visitId: leaving.visitId,
			appearance: "dark",
		});
		expect(sized["viewport"]).toEqual({
			_tag: "size",
			width: 500,
			height: 700,
		});
		expect(filledWhileAsked["viewport"]).toEqual({ _tag: "fill" });
		expect(afterAnswer).toBe(`true ${opened?.width}x${opened?.height}`);
		expect(resized["viewport"]).toEqual(sized["viewport"]);
		expect(darkPage).toBe("true 500x700");
		expect(filled["viewport"]).toEqual({ _tag: "fill" });
		expect(page.viewportSize()).toEqual(opened);
		expect(asked).toEqual(["browser_dialog", "browser_dialog"]);

		// The user drives and clicks a button that asks; the agent's dialog answer, resize
		// and appearance are refused.
		await drive("user");
		await page.setContent(
			`<button style="width: 200px; height: 100px" onclick="document.title = confirm('Sure?')">Save</button>`,
		);
		const button = await page.evaluate(() => {
			const rect = document.querySelector("button")?.getBoundingClientRect();
			return { x: (rect?.x ?? 0) + 100, y: (rect?.y ?? 0) + 50 };
		});
		const modifiers = { alt: false, ctrl: false, meta: false, shift: false };
		for (const kind of ["down", "up"] as const)
			send({
				_tag: "pointer",
				kind,
				...button,
				button: "left",
				clickCount: 1,
				modifiers,
			});
		const { dialog: confirm } = await entryWhere(
			(entry) => entry.dialog !== undefined,
		);
		expect(confirm?.kind).toBe("confirm");
		if (confirm === undefined) return;
		const refused = {
			dialog: await call("browser_dialog", { accept: false }),
			resize: await call("browser_resize", { viewport: "phone" }),
			appearance: await call("browser_set_appearance", { appearance: "light" }),
		};
		report["refusedWhileUserDrives"] = refused;
		expect(refused).toEqual({
			dialog: {
				error:
					"The user is driving this tab, so the dialog was not answered. browser_status says who drives.",
			},
			resize: {
				error:
					"The user is driving this tab, so the viewport did not change. browser_status says who drives.",
			},
			appearance: {
				error:
					"The user is driving this tab, so the appearance did not change. browser_status says who drives.",
			},
		});

		// After the click on the same socket, the user's stale id answers nothing and the
		// right one answers the confirm, once.
		send({ _tag: "dialogAnswer", dialogId: leave.dialogId, accept: false });
		send({ _tag: "dialogAnswer", dialogId: confirm.dialogId, accept: true });
		await page.waitForFunction(() => document.title === "true");
		await drive("agent");
		const late = await call("browser_dialog", { accept: false });
		report["agentLateAnswer"] = late;
		expect(late).toEqual({
			error: "This dialog was already answered, or none is open.",
		});

		// The user leaves a page whose dialog is open: leaving dismisses it.
		await drive("user");
		await page.evaluate('setTimeout(() => confirm("Stay?"))');
		await entryWhere((entry) => entry.dialog?.message === "Stay?");
		await user.rpcCall((rpc) =>
			rpc.NavigateBrowserTab({
				tabId,
				navigation: { _tag: "url", url: "about:blank" },
			}),
		);
		const left = await entryWhere(
			(entry) => entry.dialog === undefined && !entry.loading,
		);
		const leftPage = await page.evaluate(() => document.body.textContent);
		report["leftWithDialogOpen"] = { url: left.url, leftPage };
		expect(leftPage).toBe("");

		// The agent clicks a button that asks: the click returns once the dialog shows, and
		// the agent's other actions are refused until it is answered.
		await drive("agent");
		await page.setContent(
			`<button style="width: 200px; height: 100px" onclick="document.title = confirm('Delete?')">Delete</button>`,
		);
		const held = {
			act: await call("browser_act", { action: "click", ...button }),
			evaluate: await call("browser_evaluate", {
				expression: "document.body.dataset.ran = 'yes'",
			}),
			navigate: await call("browser_navigate", { history: "reload" }),
			waitFor: await call("browser_wait_for", { text: "Delete" }),
		};
		report["agentHeldByDialog"] = held;
		const pending = {
			error:
				"The page has a pending confirm dialog: answer it with browser_dialog first.",
		};
		expect(held).toEqual({
			act: pending,
			evaluate: pending,
			navigate: pending,
			waitFor: pending,
		});
		expect(
			(await call("browser_dialog", { accept: true }))["answered"],
		).toEqual({ kind: "confirm", message: "Delete?", accepted: true });
		await page.waitForFunction(() => document.title === "true");
		// The agent's actions run in turn, so this one runs after any refused one that lingered.
		await call("browser_evaluate", { expression: "1" });
		const refusedLater = await page.evaluate(() => ({
			title: document.title,
			ran: document.body.dataset["ran"] ?? "no",
		}));
		report["refusedActionsStayRefused"] = refusedLater;
		expect(refusedLater).toEqual({ title: "true", ran: "no" });
		viewer.close();
	} finally {
		await project.stop();
		rmSync(configDir, { recursive: true, force: true });
	}
}, 180_000);
