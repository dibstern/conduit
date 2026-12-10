// Page dialogs, size and appearance (6zn97.13) through the agent's Browser Tools and the user's
// stream socket, in an in-process daemon with the real Page Browser. What this must catch:
// - a leave-page dialog is answered by Playwright before anyone sees it, or never shows in
//   browser_status, or browser_snapshot reads past it;
// - the user's answer lands while the agent drives, or the agent's while the user does;
// - two answers to one dialog both reach the page, or the second is told anything but
//   "already answered", whoever sent it;
// - a stale dialog id from the user answers the dialog now showing;
// - browser_dialog runs in plan mode without asking, or resize or appearance ask;
// - after the user picks follow and the agent sets dark, the page is not dark;
// - a size or appearance set while a dialog holds the page never returns, or is lost;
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
			`ws://127.0.0.1:${project.port}${BROWSER_STREAM_PATH}?tabId=${tabId}&viewer=mini`,
		);
		const down: BrowserStreamDown[] = [];
		viewer.on("message", (data: Buffer) => {
			down.push(decodeDown(data.toString()));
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

		// The dialog holds the page, yet the user's follow and the agent's size return at once.
		const opened = page.viewportSize();
		await user.rpcCall((rpc) =>
			rpc.SetBrowserTabAppearance({ tabId, appearance: "follow" }),
		);
		const sized = await call("browser_resize", { width: 500, height: 700 });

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

		// After the user's follow, the agent's dark wins. The size held; Fill gives the first back.
		const dark = await call("browser_set_appearance", { appearance: "dark" });
		const darkPage = await page.evaluate(
			() =>
				`${matchMedia("(prefers-color-scheme: dark)").matches} ${innerWidth}x${innerHeight}`,
		);
		const filled = await call("browser_resize", { viewport: "fill" });
		report["settings"] = { opened, dark, sized, darkPage, filled };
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
		expect(darkPage).toBe("true 500x700");
		expect(filled["viewport"]).toEqual({ _tag: "fill" });
		expect(page.viewportSize()).toEqual(opened);
		expect(asked).toEqual(["browser_dialog", "browser_dialog"]);

		// The user drives: the agent's dialog answer, resize and appearance are refused.
		await drive("user");
		const confirmed = page.evaluate('confirm("Sure?")');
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

		// The user's stale id answers nothing; the right one answers the confirm, once.
		send({ _tag: "dialogAnswer", dialogId: leave.dialogId, accept: false });
		send({ _tag: "dialogAnswer", dialogId: confirm.dialogId, accept: true });
		expect(await confirmed).toBe(true);
		await drive("agent");
		const late = await call("browser_dialog", { accept: false });
		report["agentLateAnswer"] = late;
		expect(late).toEqual({
			error: "This dialog was already answered, or none is open.",
		});
		viewer.close();
	} finally {
		await project.stop();
		rmSync(configDir, { recursive: true, force: true });
	}
}, 180_000);
