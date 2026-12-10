// The Browser Tools an agent calls (6zn97.8), answered as every runner's bridge answers them, by
// an in-process daemon with the real Page Browser. What this must catch:
// - browser_close closes a tab the user drives;
// - a call with no tab id, or one the session has never had, runs against some tab, or its error
//   does not list the session's tabs;
// - any permission mode, plan included, asks the user before a browser tool runs;
// - after a restart, a tab id from before it reaches anything but the "gone, open it again" error.
// Writes test-results/page-tools/browser-tool-calls/report.json.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { BrowserTabId } from "../../../src/lib/contracts/browser.js";
import type { PageToolReply } from "../../../src/lib/contracts/page.js";
import { ProviderAdapters } from "../../../src/lib/domain/daemon/Services/provider-adapters.js";
import { answerConduitTool } from "../../../src/lib/provider/conduit-tools.js";
import type { SessionPermissionMode } from "../../../src/lib/shared-types.js";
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
	"browser-tool-calls",
);
const MODES: readonly SessionPermissionMode[] = [
	"ask",
	"acceptEdits",
	"auto",
	"full",
	"plan",
	"dontAsk",
];
const report: Record<string, unknown> = { ticket: "conduit-test-6zn97.8" };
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

/** The agent's call, answered in `mode` by a bridge whose approval prompt fails the test if raised. */
const call = (
	project: DaemonProject,
	sessionId: string,
	toolName: string,
	args: unknown,
	mode: SessionPermissionMode = "ask",
) =>
	project.run(
		Effect.flatMap(ProviderAdapters, ({ browserTools }) =>
			answerConduitTool(
				{
					browserTools,
					approvals: {
						mode: () => Effect.succeed(mode),
						ask: () => Effect.die(`${toolName} asked for approval in ${mode}`),
					},
				},
				sessionId,
				{ toolName, arguments: args },
			),
		),
	);

const errorOf = (reply: PageToolReply) => (reply.ok ? undefined : reply.error);

// test-waits-allow timeout-override: two daemons start and launch the real browser.
it("answers the session's tabs by id, without approval, refusing a user-driven close and a tab from before a restart", async () => {
	const configDir = mkdtempSync(join(tmpdir(), "browser-tool-calls-"));
	const start = () =>
		createDaemonProject("chat-simple", {
			configDir,
			pageBrowserPath: executable,
		});
	try {
		const project = await start();
		let sessionId = "";
		let tabId = "" as BrowserTabId;
		try {
			const user = await project.connectWsClient();
			await user.waitForInitialState();
			sessionId = user.getActiveSessionId() ?? "";
			tabId = await user
				.rpcCall((rpc) =>
					rpc.OpenBrowserTab({
						sessionId,
						target: { _tag: "url", url: "about:blank" },
					}),
				)
				.then(({ tabId }) => tabId);
			const listing = `This session's tabs: [{"tabId":"${tabId}"`;

			// Every mode answers every read without asking.
			const reads: readonly (readonly [string, object])[] = [
				["browser_list", {}],
				["browser_status", { tabId }],
				["browser_snapshot", { tabId }],
			];
			const replies = await Promise.all(
				MODES.flatMap((mode) =>
					reads.map(([tool, args]) =>
						call(project, sessionId, tool, args, mode),
					),
				),
			);
			report["modes"] = replies.map(errorOf);
			expect(replies.map(errorOf)).toEqual(replies.map(() => undefined));

			// The user drives the tab, so the agent cannot close it, in any mode.
			const closes = await Promise.all(
				MODES.map((mode) =>
					call(project, sessionId, "browser_close", { tabId }, mode),
				),
			);
			report["userDrivenClose"] = closes.map(errorOf);
			for (const close of closes)
				expect(errorOf(close)).toBe(
					"The user is driving this tab, so it was not closed. browser_status says who drives.",
				);

			// A missing or unknown id names the session's tabs.
			const missing = errorOf(
				await call(project, sessionId, "browser_snapshot", {}),
			);
			const unknown = errorOf(
				await call(project, sessionId, "browser_close", {
					tabId: "tab-unknown",
				}),
			);
			report["missingId"] = missing;
			report["unknownId"] = unknown;
			expect(missing).toContain(`browser_snapshot needs a tabId. ${listing}`);
			expect(unknown).toContain(
				`Browser tab tab-unknown is gone; open it again. ${listing}`,
			);
		} finally {
			await project.stop();
		}

		// The daemon restarts; the tab it had is gone.
		const restarted = await start();
		try {
			const gone = errorOf(
				await call(restarted, sessionId, "browser_snapshot", { tabId }),
			);
			report["afterRestart"] = gone;
			expect(gone).toBe(
				`Browser tab ${tabId} is gone; open it again. This session has no tabs; browser_open opens one.`,
			);
		} finally {
			await restarted.stop();
		}
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
}, 180_000);
