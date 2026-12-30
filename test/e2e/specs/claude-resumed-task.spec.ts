// The bug that started Task Runs (conduit-test-hyx7k): in ses_7b244 the header counted four active
// subagents while the turn's activity counted three, because a finished agent resumed through
// SendMessage had no row of its own and its launch row still read done.
//
// Replays a composed trace (no model call): four agents launched in one turn, the first ends and is
// resumed. Held after the launches, after the first run ends, while the resumed run and the other
// three are active, and once the resumed run has ended.
//
// At each step the header, its pull-down, the turn's chips, badge and Tasks tab, the sidebar row and
// the launch rows agree on what runs (F1).
//
// The artifact lists, at each step, the root message the browser held to, what those surfaces show, and how many times the Run Ledger wrote; with a screenshot per step.

import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { Schema } from "effect";
import {
	type RootMessage,
	RootMessageSchema,
} from "../../../src/lib/contracts/root-tasks.js";
import { find } from "../helpers/detail-wire.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";
import { ChatPage } from "../page-objects/chat.page.js";

const AGENT_ONE = "toolu_01Jt1b4DRi4yDi2YmHdrsxcz";
const RESUME = "toolu_01CCTa1G5dgJSDF6My8kwGwg";

const isListed = Schema.is(
	Schema.Struct({
		_tag: Schema.Literal("roots"),
		roots: Schema.Array(RootMessageSchema),
	}),
);

/** Every root message the page receives, in order: the opened root's and those of the session list. */
const rootMessages = (page: Page) => {
	const received = { opened: [] as RootMessage[], listed: [] as RootMessage[] };
	page.on("websocket", (socket) =>
		socket.on("framereceived", ({ payload }) => {
			let frame: unknown;
			try {
				frame = JSON.parse(String(payload));
			} catch {
				return;
			}
			const listed = find(frame, isListed)
				.filter(isListed)
				.flatMap(({ roots }) => roots);
			received.listed.push(...listed);
			received.opened.push(
				...find(frame, Schema.is(RootMessageSchema))
					.filter(Schema.is(RootMessageSchema))
					.filter((message) => !listed.includes(message)),
			);
		}),
	);
	return received;
};

test.describe("Claude resumed task", () => {
	test.use({
		harnessOptions: {
			claudeReplay: {
				turns: ["task-runs-resume-among-four"],
				plan: {
					holdAfterResult: true,
					holdBefore: [
						{ turn: 1, message: 38 },
						{ turn: 1, message: 41 },
						{ turn: 1, message: 60 },
					],
				},
			},
		},
	});

	test("the header and the turn both count four active subagents, the resumed run on the SendMessage row", async ({
		page,
		harness,
	}, testInfo) => {
		const received = rootMessages(page);
		const sessionId = await (await harness.connect()).createSession();
		const replayer = harness.claudeReplayer;
		if (!replayer) throw new Error("no Claude replayer");
		const app = new AppPage(page);
		const chat = new ChatPage(page);
		const turn = page.locator(".turn-activity").first();
		const chips = turn.getByTestId("turn-task-chip");
		const sidebarRow = page.locator(
			`#session-list [data-session-id="${sessionId}"]`,
		);
		const row = (toolId: string) =>
			turn.locator(`.tool-item[data-tool-id="${toolId}"]`);

		const report: object[] = [];
		const step = async (
			name: string,
			want: { active: number; rows: Record<string, string> },
		) => {
			await test.step(name, async () => {
				const header = page.getByRole("button", {
					name: new RegExp(`^${want.active} background tasks(:|$)`),
				});
				await expect(header).toBeVisible();
				await expect(sidebarRow).toHaveAttribute("aria-label", /^Working,/);
				await expect(chips.first()).toHaveText(
					new RegExp(`^\\s*${want.active}\\s+subagents?\\s*$`),
					{ useInnerText: true },
				);
				// A running turn lists its last few steps, and a finished one folds them all.
				await chat.expandTurnActivity();
				// The turn settles on the last tab picked while it ran.
				await turn.getByRole("tab", { name: /^Log/ }).click();
				const earlier = turn.getByRole("button", {
					name: /\d+ earlier steps?/,
				});
				if (await earlier.isVisible()) await earlier.click();
				for (const [toolId, state] of Object.entries(want.rows))
					await expect(row(toolId)).toHaveAttribute("data-launch-state", state);
				const running = turn.locator(
					'.tool-item[data-launch-state="running"]:visible',
				);
				await expect(running).toHaveCount(want.active);
				await expect(turn.getByTestId("turn-tasks-badge")).toHaveText(
					new RegExp(`^\\s*${want.active}\\s+running\\s*$`),
				);
				await turn.getByRole("tab", { name: /^Tasks/ }).click();
				const group = turn.locator(
					'[data-testid="turn-tasks-group"]:visible h3',
				);
				await expect(group).toHaveText([`Subagents ${want.active} running`]);
				const listed = turn
					.locator('[data-testid="turn-tasks-group"]:visible')
					.getByTestId("turn-task-title");
				const tasksTab = (await listed.allInnerTexts()).sort();
				await header.click();
				const pulldown = page.getByTestId("background-task-description");
				await expect(pulldown).toHaveCount(want.active);
				const headerTasks = (await pulldown.allInnerTexts()).sort();
				// The same runs, not only as many of them.
				expect(tasksTab).toEqual(headerTasks);
				const path = testInfo.outputPath(`${name}.png`);
				await page.screenshot({ path, animations: "disabled" });
				await testInfo.attach(`${name}.png`, {
					path,
					contentType: "image/png",
				});
				const db = new DatabaseSync(harness.daemonStorePath(), {
					readOnly: true,
				});
				try {
					report.push({
						step: name,
						active: {
							header: headerTasks,
							turn: await chips.first().innerText(),
							tasksTab,
							tasksTabGroup: await group.allTextContents(),
							launchRows: await running.count(),
							sidebar: await sidebarRow.getAttribute("aria-label"),
						},
						rows: want.rows,
						rootMessage: received.opened.at(-1),
						listedRootMessage: received.listed.at(-1),
						ledgerWrites: db
							.prepare(
								"SELECT count(*) AS n FROM run_ledger_entries WHERE session_id = ?",
							)
							.get(sessionId)?.["n"],
					});
				} finally {
					db.close();
				}
				await header.click();
			});
		};

		try {
			await app.goto(`${harness.baseUrl}/s/${sessionId}?p=process-test`);
			await app.sendMessage("Count with four agents");
			await replayer.held();
			await step("four-launched", {
				active: 4,
				rows: { [AGENT_ONE]: "running" },
			});

			replayer.release();
			await replayer.held();
			await step("first-run-ended", {
				active: 3,
				rows: { [AGENT_ONE]: "completed" },
			});

			replayer.release();
			await replayer.held();
			await chat.waitForStreamingComplete();
			await step("resumed-among-four", {
				active: 4,
				rows: { [AGENT_ONE]: "completed", [RESUME]: "running" },
			});

			replayer.release();
			await replayer.held();
			await step("resumed-run-ended", {
				active: 3,
				rows: { [AGENT_ONE]: "completed", [RESUME]: "completed" },
			});
		} finally {
			replayer.release();
			const path = testInfo.outputPath("resumed-task.json");
			writeFileSync(path, JSON.stringify(report, null, 2));
			await testInfo.attach("resumed-task.json", {
				path,
				contentType: "application/json",
			});
		}
	});
});
