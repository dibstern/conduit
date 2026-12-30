// A turn that left background work running says so: its head shows "N running"
// beside the cost (nested tasks included) and the launching steps keep
// breathing on the strip after the turn's result, until the tasks finish. The
// session lists background agents beside shells in its tasks row and
// pull-down, nests an agent's tasks under it, reads as Working
// while they run (8.2: agents and shells are work, CONTRACT.md 2778-2781). Task stops cross the real process runner in
// harness-background-task-stop.spec.ts; recorded replay has no stopTask replies.
// Spec: conduit-test-i7fy.8.
//
// Replays a captured trace (no model call): concurrent-background-work, a 40s
// shell, agent A (with two nested background shells) and agent B, all launched
// before the parent's result, then each finishing. Held at the parent's
// result (shell, A, B and A's first nested shell live) and again while both of
// A's nested shells are live, so each count is a state the test holds.
//
// At each held state the launching turn's Head chips, Tasks badge, Tasks tab
// groups, agent A's nested shells and Finished agree on what runs. The report
// lists the turn head, Tasks tab, strip and session surfaces at each step,
// with a screenshot per step.

import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { RUN_STATUS } from "../../helpers/run-status.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { gotoApp } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";
import { ChatPage } from "../page-objects/chat.page.js";

const AGENT_A_TASK = "ab898d312e2e126b5";

/** The live-task count sits in each turn's step-log footer: open the logs. */
async function openStepLogs(page: Page) {
	await expect(page.locator(".turn-activity-toggle").first()).toBeVisible();
	const collapsed = page.locator(
		'.turn-activity-toggle[aria-expanded="false"]',
	);
	while (await collapsed.count()) await collapsed.first().click();
	// A hovered head opens its tooltip, which repeats the count.
	await page.mouse.move(0, 0);
}

/** The turn's Tasks tab row for agent A. */
const agentARow = (turn: Locator) =>
	turn.getByTestId("turn-task").filter({
		has: turn
			.page()
			.getByTestId("turn-task-title")
			.getByText("agent A", { exact: true }),
	});

/** The launching turn's Head chips, as a screen reader reads them: phones hide only the noun. */
const readChips = (turn: Locator) =>
	turn.getByTestId("turn-task-chip").evaluateAll((chips) =>
		chips.map((chip) => {
			const copy = chip.cloneNode(true) as HTMLElement;
			for (const hidden of copy.querySelectorAll('[aria-hidden="true"]'))
				hidden.remove();
			return copy.textContent?.trim() ?? "";
		}),
	);

/** What the launching turn's Head chips and Tasks tab say runs, once it shows Tasks. */
async function expectTurnTasks(
	turn: Locator,
	want: {
		chips: string[];
		groups: string[];
		nested: number;
		finished: string | null;
	},
) {
	await expect.poll(() => readChips(turn)).toEqual(want.chips);
	await expect(
		turn.locator('[data-testid="turn-tasks-group"]:visible h3'),
	).toHaveText(want.groups);
	await expect(agentARow(turn).getByTestId("turn-task-nested")).toHaveCount(
		want.nested,
	);
	const finished = turn.getByTestId("turn-tasks-finished");
	if (want.finished) await expect(finished).toHaveText(want.finished);
	else await expect(finished).toHaveCount(0);
}

/** What the parent turn and the session say about live background work. */
async function readSurfaces(page: Page, sessionId: string) {
	const turn = page.locator(".turn-activity").first();
	const panel = page.getByTestId("background-tasks-panel");
	const finished = turn.locator('[data-testid="turn-tasks-finished"]:visible');
	return {
		chips: await readChips(turn),
		groups: await turn
			.locator('[data-testid="turn-tasks-group"]:visible h3')
			.allInnerTexts(),
		nested: await agentARow(turn)
			.locator('[data-testid="turn-task-nested"]:visible')
			.count(),
		finished: (await finished.count()) ? await finished.innerText() : null,
		badge: (await page.getByTestId("turn-tasks-badge").allTextContents()).map(
			(text) => text.replace(/\s+/g, " ").trim(),
		),
		breathing: await turn
			.locator('[aria-label^="Activity timeline"] .live-segment')
			.count(),
		sidebar: await page
			.locator(`#session-list [data-session-id="${sessionId}"]`)
			.getAttribute("aria-label"),
		tasksRow: (await page.getByTestId("background-tasks-row").isVisible())
			? await page.getByTestId("background-tasks-row").innerText()
			: null,
		pulldown: (await panel.isVisible())
			? await panel.getByTestId("background-task").evaluateAll((nodes) =>
					nodes.map((node) => ({
						description:
							node
								.querySelector('[data-testid="background-task-description"]')
								?.textContent?.trim() ?? "",
						kind:
							node
								.querySelector('[data-testid="background-task-kind"]')
								?.textContent?.trim() ?? "",
						depth: Number(node.getAttribute("data-depth")),
					})),
				)
			: [],
	};
}

function recorder(
	page: Page,
	testInfo: TestInfo,
	sessionId: string,
	eventsDbPath: string,
) {
	const report: {
		step: string;
		surfaces: Awaited<ReturnType<typeof readSurfaces>>;
	}[] = [];
	return {
		async record(step: string) {
			const surfaces = await readSurfaces(page, sessionId);
			report.push({ step, surfaces });
			const path = testInfo.outputPath(`${step}.png`);
			await page.screenshot({ path, animations: "disabled" });
			await testInfo.attach(`${step}.png`, { path, contentType: "image/png" });
			return surfaces;
		},
		async write(name: string) {
			const path = testInfo.outputPath(name);
			const db = new DatabaseSync(eventsDbPath, { readOnly: true });
			try {
				const sessions = db
					.prepare(
						`SELECT id, parent_id, side_thread, ${RUN_STATUS} AS status FROM sessions`,
					)
					.all();
				const statuses = db
					.prepare(
						`SELECT sequence, session_id, created_at,
							json_extract(data, '$.status') AS status
						FROM events WHERE type = 'session.status'
						ORDER BY sequence DESC LIMIT 20`,
					)
					.all();
				writeFileSync(
					path,
					JSON.stringify({ sessionId, report, sessions, statuses }, null, 2),
				);
			} finally {
				db.close();
			}
			await testInfo.attach(name, { path, contentType: "application/json" });
		},
	};
}

// Claude runs in its runner process, as in production: the ledger takes task
// snapshots only from a labelled runner (CONTRACT 6.1, 8.2).
test.describe("Claude running tasks", () => {
	test.use({
		harnessOptions: {
			claudeReplay: {
				turns: ["concurrent-background-work-turn"],
				plan: {
					holdAfterResult: true,
					// Both of agent A's nested shells are live; the first is about to end.
					holdBefore: { turn: 1, message: 104 },
				},
				subagentReads: true,
			},
		},
	});

	test("the step log counts its live tasks and the session reads Working until its agents finish", async ({
		page,
		harness,
	}, testInfo) => {
		test.setTimeout(120_000);
		const sessionId = await (await harness.connect()).createSession();
		const appUrl = `${harness.baseUrl}/s/${sessionId}?p=process-test`;
		const app = new AppPage(page);
		const chat = new ChatPage(page);
		const replayer = harness.claudeReplayer;
		if (!replayer) throw new Error("no Claude replayer");
		const steps = recorder(
			page,
			testInfo,
			sessionId,
			harness.daemonStorePath(),
		);
		// One rule for every count (F14): the turn's own tasks and those running under its agents.
		const badge = page.getByTestId("turn-tasks-badge");
		const tasksRow = page.getByRole("button", {
			name: /^\d+ background tasks?(:|$)/,
		});
		const sidebarRow = page.locator(
			`#session-list [data-session-id="${sessionId}"]`,
		);
		try {
			await app.goto(appUrl);
			await app.sendMessage("Launch the background work");
			await expect
				.poll(() => chat.getLastAssistantText(), { timeout: 30_000 })
				.toContain("launched.");
			await replayer.held();
			await openStepLogs(page);

			// The parent's result: the shell, both agents and agent A's first
			// nested shell are live. The three launching steps still breathe.
			// Agent A's row opens in the Tasks tab with that shell under it.
			const launchingTurn = page.locator(".turn-activity").first();
			const agentA = agentARow(launchingTurn);
			await expect(badge).toHaveText(/^\s*4\s+running\s*$/);
			await expect(tasksRow).toHaveAccessibleName(/^4 background tasks: /);
			await expect(
				page.getByRole("button", { name: /^4 background tasks(:|$)/ }),
			).toBeVisible();
			await launchingTurn.getByRole("tab", { name: /^Tasks/ }).click();
			await agentA.getByTestId("turn-task-toggle").click();
			await expect(agentA).toHaveAttribute("data-open", "true");
			await page.mouse.move(0, 0);
			await expectTurnTasks(launchingTurn, {
				chips: ["2 subagents", "2 shells"],
				groups: ["Subagents 2 running", "Shells 2 running"],
				nested: 1,
				finished: null,
			});
			const atResult = await steps.record("parent-result");
			expect.soft(atResult.breathing, "launching steps breathing").toBe(3);

			replayer.release();
			await replayer.held();
			await chat.waitForStreamingComplete();

			// Both of agent A's nested shells are live: the header, the badge and
			// the chips count each, and the agent's row lists both.
			await expect(badge).toHaveText(/^\s*5\s+running\s*$/);
			await expectTurnTasks(launchingTurn, {
				chips: ["2 subagents", "3 shells"],
				groups: ["Subagents 2 running", "Shells 3 running"],
				nested: 2,
				finished: null,
			});
			await expect(
				sidebarRow,
				"background agents ran after the turn but the session did not read as working",
			).toHaveAttribute("aria-label", /^Working/);
			await expect(tasksRow).toHaveAccessibleName(/^5 background tasks: /);
			await expect(
				page.getByRole("button", { name: /^5 background tasks(:|$)/ }),
			).toBeVisible();
			await tasksRow.click();
			await expect(page.getByTestId("background-tasks-panel")).toBeVisible();
			const nested = await steps.record("nested-running");
			expect.soft(nested.breathing, "launching steps breathing").toBe(3);
			// Agent A's two shells sit right under it, one level in; the rest
			// stand on their own.
			const depths = nested.pulldown.map((task) => task.depth);
			const agentRows = nested.pulldown.filter(
				(task) => task.kind === "subagent",
			);
			expect.soft(agentRows, "agents in the pull-down").toHaveLength(2);
			expect.soft(depths.filter((depth) => depth === 1)).toHaveLength(2);
			const firstNested = depths.indexOf(1);
			expect.soft(nested.pulldown[firstNested - 1]?.kind).toBe("subagent");
			expect.soft(nested.pulldown[firstNested + 1]?.depth).toBe(1);
			await tasksRow.click();

			// Agent A's row stays open in place: the prompt it was given, and
			// both of its nested shells under Started.
			await expect(agentA).toHaveAttribute("data-open", "true");
			await expect(agentA.getByTestId("turn-task-nested")).toHaveCount(2);
			await expect(agentA.getByTestId("task-prompt")).toBeVisible();
			await page.mouse.move(0, 0);
			await steps.record("agent-a-open");

			// Agent A's Child Session reads the root's list: its own launches.
			const db = new DatabaseSync(harness.daemonStorePath(), {
				readOnly: true,
			});
			const childId = (() => {
				try {
					return String(
						db
							.prepare(
								"SELECT id FROM sessions WHERE parent_id = ? AND provider_sid = ?",
							)
							.get(sessionId, AGENT_A_TASK)?.["id"],
					);
				} finally {
					db.close();
				}
			})();
			await gotoApp(
				page,
				`${harness.baseUrl}/s/${encodeURIComponent(childId)}?p=process-test`,
			);
			await expect(page.getByTestId("parent-session-status")).toHaveText(
				"Working",
			);
			await openStepLogs(page);
			// Each of the agent's turns counts the shells it launched: one turn
			// with both, or two with one each, as the agent's turns fell.
			await expect
				.poll(
					async () =>
						(await badge.allTextContents()).reduce(
							(sum, text) => sum + Number.parseInt(text.trim(), 10),
							0,
						),
					{ message: "agent A's Child Session counts its nested shells" },
				)
				.toBe(2);
			await steps.record("child-session");
			await gotoApp(page, appUrl);
			await openStepLogs(page);
			await expect(badge).toHaveText(/^\s*5\s+running\s*$/);

			// Every task finishes: the badge goes, the strip settles, the session
			// stops working.
			replayer.release();
			await expect
				.poll(() => chat.getLastAssistantText(), { timeout: 60_000 })
				.toContain("The top-level 40-second shell finished.");
			await chat.waitForStreamingComplete();
			await expect(badge).toHaveCount(0);
			await expect(tasksRow).toBeHidden();
			await expect(
				page.getByRole("button", { name: /^\d+ background tasks?(:|$)/ }),
			).toHaveCount(0);
			await expect(sidebarRow).not.toHaveAttribute("aria-label", /^Working/);
			// Nothing runs, so the chips go; the Tasks tab keeps all three under Finished.
			await launchingTurn.getByRole("tab", { name: /^Tasks/ }).click();
			await page.mouse.move(0, 0);
			await expectTurnTasks(launchingTurn, {
				chips: [],
				groups: [],
				nested: 0,
				finished: "Finished (3)",
			});
			const finished = await steps.record("finished");
			expect.soft(finished.breathing, "launching steps breathing").toBe(0);

			// A reload does not bring a finished task back.
			await page.reload();
			await expect
				.poll(() => chat.getLastAssistantText(), { timeout: 30_000 })
				.toContain("The top-level 40-second shell finished.");
			await openStepLogs(page);
			await expect(badge).toHaveCount(0);
			const reloaded = await steps.record("reloaded");
			expect.soft(reloaded.breathing, "launching steps breathing").toBe(0);
		} finally {
			await steps.write("running-tasks-report.json");
		}
	});
});
