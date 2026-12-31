// A step that launched a background task shows that task's real state, time
// and usage on one line, live and after a reload, and keeps telling the truth
// after the Claude process restarts. Spec: conduit-test-i7fy.7.
//
// Replays captured traces (no model call):
// - concurrent-background-work: a 40s shell, agent A (with two nested
//   background shells) and agent B, all launched before the parent's result,
//   then each finishing. Held at the parent's result and again while both of
//   agent A's nested shells are live, so "running" and "+2 tasks" are states
//   the test holds rather than races.
// - the same trace cut off by a restart before any launched task finishes, so
//   none of them ever reports an outcome.
// - foreground-agent-backgrounded: an agent started in the foreground and
//   moved to the background mid-run (its task_updated at line 34).
// - both of those cut off by the Claude process dying inside its live runner:
//   the stream throws, as the SDK's does when its CLI is killed. How that could
//   go wrong (conduit-test-hyx7k.8): the rows run on, or read off list a minute
//   later; the foreground one reads Run ended; the turn settles twice or never;
//   the runner dies with it; the next query's tasks end with the old one's.
//
// The report lists every launching row at each step, live and reloaded, with
// a screenshot per step.

import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Page, TestInfo } from "@playwright/test";
import { RUN_STATUS } from "../../helpers/run-status.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { gotoApp } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";
import { ChatPage } from "../page-objects/chat.page.js";

const SHELL = "toolu_01M42MfiCrNWfDuPGbsK4dUq";
const AGENT_A = "toolu_01U3biseGLup5XHSnDHKQqtC";
const AGENT_B = "toolu_015MfEiScHotw8NQSpASo57C";
const NESTED_SHELLS = [
	"toolu_012sQbH5FcjhYqyWS6bnMUHo",
	"toolu_01SZbHfa5rA1Ad32n4TCCjpQ",
];
const AGENT_F = "toolu_0183YenCXWVWywuLKM1XrPva";

type Row = {
	toolId: string;
	state: string | null;
	meta: string;
	step: string;
	nested: string;
	label: string;
};

/** Every tool row of the open session, with its launching-row fields. */
async function readRows(page: Page): Promise<Record<string, Row>> {
	// Finished turns fold their steps; open every log so each row renders. One
	// at a time: each click takes a toggle out of the matched set.
	const folded = page.locator(
		'.turn-activity-toggle[aria-expanded="false"]:visible',
	);
	while ((await folded.count()) > 0) await folded.first().click();
	const rows = await page
		.locator(".tool-item[data-tool-id]")
		.evaluateAll((nodes) =>
			nodes.map((node) => ({
				toolId: node.getAttribute("data-tool-id") ?? "",
				state: node.getAttribute("data-launch-state"),
				meta: node.querySelector(".launch-meta")?.textContent?.trim() ?? "",
				step: node.querySelector(".launch-step")?.textContent?.trim() ?? "",
				nested: node.querySelector(".launch-nested")?.textContent?.trim() ?? "",
				label: node.querySelector("button")?.getAttribute("aria-label") ?? "",
			})),
		);
	return Object.fromEntries(rows.map((row) => [row.toolId, row]));
}

function recorder(page: Page, testInfo: TestInfo) {
	const report: { step: string; rows: Record<string, Row> }[] = [];
	return {
		report,
		async record(step: string) {
			const rows = await readRows(page);
			report.push({ step, rows });
			const path = testInfo.outputPath(`${step}.png`);
			await page.screenshot({ path, animations: "disabled" });
			await testInfo.attach(`${step}.png`, { path, contentType: "image/png" });
			return rows;
		},
		async write(name: string) {
			const path = testInfo.outputPath(name);
			writeFileSync(path, JSON.stringify(report, null, 2));
			await testInfo.attach(name, { path, contentType: "application/json" });
		},
	};
}

/** Polls until the launching rows match, then records them. */
async function recordWhen(
	steps: ReturnType<typeof recorder>,
	page: Page,
	step: string,
	expected: Record<string, Partial<Record<keyof Row, unknown>>>,
) {
	await expect
		.poll(
			async () => {
				const rows = await readRows(page);
				return Object.fromEntries(
					Object.entries(expected).map(([id, fields]) => [
						id,
						Object.fromEntries(
							Object.keys(fields).map((key) => [
								key,
								rows[id]?.[key as keyof Row],
							]),
						),
					]),
				);
			},
			{ timeout: 30_000, message: step },
		)
		.toEqual(expected);
	return steps.record(step);
}

// Claude runs in its runner process, as in production: the ledger takes task
// snapshots only from a labelled runner (CONTRACT 6.1, 8.2).
test.describe("Claude launching rows", () => {
	test.describe("finish", () => {
		test.use({
			harnessOptions: {
				claudeReplay: {
					turns: [
						"concurrent-background-work-turn",
						"concurrent-background-work-after-restart-turn",
					],
					plan: {
						holdAfterResult: true,
						// Both of agent A's nested shells are live; the first is about to end.
						holdBefore: { turn: 1, message: 104 },
					},
					subagentReads: true,
				},
			},
		});

		test("rows run, fold to their outcomes with real times, and survive a reload and a restart", async ({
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
			const steps = recorder(page, testInfo);
			try {
				await app.goto(appUrl);
				await app.sendMessage("Launch the background work");
				await expect
					.poll(() => chat.getLastAssistantText(), { timeout: 30_000 })
					.toContain("launched.");
				await replayer.held();
				const launched = await recordWhen(steps, page, "parent-result", {
					[SHELL]: { state: "running" },
					[AGENT_A]: { state: "running" },
					[AGENT_B]: { state: "running" },
				});
				// A running row counts up from its start: a duration, no status word.
				expect.soft(launched[SHELL]?.meta).toMatch(/^(\d+ms|\d+s|\d+m \d+s)$/);
				expect.soft(launched[SHELL]?.label).toContain("running");

				replayer.release();
				await replayer.held();
				await chat.waitForStreamingComplete();
				// (d) agent A's nested shells are a count on agent A's row, not rows
				// of the parent.
				const nested = await recordWhen(steps, page, "nested-running", {
					[AGENT_A]: { state: "running", nested: "+2 tasks" },
					[AGENT_B]: { state: "running", nested: "" },
					[SHELL]: { state: "running", nested: "" },
				});
				for (const id of NESTED_SHELLS)
					expect
						.soft(nested[id], `nested shell ${id} in the parent`)
						.toBeUndefined();
				expect.soft(nested[AGENT_A]?.label).toContain("2 nested tasks running");

				// Each row's launch states from here on, as "state" or "ended: <endedBy>".
				await page.evaluate(() => {
					const seen: Record<string, string[]> = {};
					Object.assign(window, { launchStates: seen });
					const record = () => {
						for (const node of document.querySelectorAll(
							".tool-item[data-launch-state]",
						)) {
							const id = node.getAttribute("data-tool-id") ?? "";
							const state = node.getAttribute("data-launch-state");
							const entry =
								state === "ended"
									? `ended: ${node.getAttribute("data-tool-ended-by")}`
									: `${state}`;
							const states = (seen[id] ??= []);
							if (states.at(-1) !== entry) states.push(entry);
						}
					};
					record();
					new MutationObserver(record).observe(document.body, {
						subtree: true,
						childList: true,
						attributes: true,
						attributeFilter: ["data-launch-state", "data-tool-ended-by"],
					});
				});
				replayer.release();
				await expect
					.poll(() => chat.getLastAssistantText(), { timeout: 60_000 })
					.toContain("The top-level 40-second shell finished.");
				await chat.waitForStreamingComplete();
				// (a) each folds to its outcome with the SDK's time and usage. The
				// 40s shell reads seconds, not the milliseconds of its launch.
				const finished = await recordWhen(steps, page, "finished", {
					[SHELL]: { state: "completed", nested: "" },
					[AGENT_A]: { state: "completed", nested: "" },
					[AGENT_B]: { state: "completed", nested: "" },
				});
				expect.soft(finished[SHELL]?.meta).toMatch(/^done · (3[89]|4\d)s$/);
				expect
					.soft(finished[AGENT_A]?.meta)
					.toBe("done · 18s · 24k tokens · 6 tools");
				expect
					.soft(finished[AGENT_B]?.meta)
					.toBe("done · 22s · 18k tokens · 1 tool");
				expect.soft(finished[AGENT_A]?.label).toMatch(/done, 18s$/);
				// The SDK drops each task from its live list one message before its
				// outcome. A row may end there, as No longer listed, and then take its
				// outcome (conduit-test-819ve.4); it never runs again or ends otherwise.
				const states = await page.evaluate(
					() =>
						(window as unknown as { launchStates: Record<string, string[]> })
							.launchStates,
				);
				for (const id of [SHELL, AGENT_A, AGENT_B])
					expect
						.soft(states[id]?.join(" → "), `${id} launch states`)
						.toMatch(/^running( → ended: delisted)? → completed$/);

				// (e) a reload derives the same rows from stored data.
				await page.reload();
				await expect
					.poll(() => chat.getLastAssistantText(), { timeout: 30_000 })
					.toContain("The top-level 40-second shell finished.");
				const reloaded = await recordWhen(steps, page, "reloaded", {
					[SHELL]: { state: "completed" },
				});
				for (const id of [SHELL, AGENT_A, AGENT_B])
					expect.soft(reloaded[id], `${id} after reload`).toEqual(finished[id]);

				// An outcome outlives the restart that empties the live list.
				await harness.terminate();
				await harness.restart();
				// The restarted daemon listens on a new port.
				await gotoApp(page, `${harness.baseUrl}/s/${sessionId}?p=process-test`);
				await app.sendMessage("Reply with only: ok, still here.");
				await expect
					.poll(() => chat.getLastAssistantText(), { timeout: 30_000 })
					.toContain("ok, still here.");
				const restarted = await steps.record("after-restart");
				for (const id of [SHELL, AGENT_A, AGENT_B])
					expect
						.soft(restarted[id], `${id} after restart`)
						.toEqual(finished[id]);
			} finally {
				await steps.write("launching-rows-report.json");
			}
		});
	});

	test.describe("restart", () => {
		test.use({
			harnessOptions: {
				claudeReplay: {
					turns: [
						"concurrent-background-work-turn",
						"concurrent-background-work-after-restart-turn",
					],
					// Agent A's nested shells are done; nothing the parent launched is.
					plan: { holdBefore: { turn: 1, message: 112 } },
					subagentReads: true,
					turnsOutliveRunner: true,
				},
			},
		});

		test("rows with no outcome read lost with their process after a restart", async ({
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
			const steps = recorder(page, testInfo);
			const statusReport: { step: string; statuses: string[] }[] = [];
			const childStatuses = () => {
				const db = new DatabaseSync(harness.daemonStorePath(), {
					readOnly: true,
				});
				try {
					return db
						.prepare(
							`SELECT ${RUN_STATUS} AS status FROM sessions WHERE parent_id = ? ORDER BY id`,
						)
						.all(sessionId)
						.map((row) => String(row["status"]));
				} finally {
					db.close();
				}
			};
			try {
				await app.goto(appUrl);
				await app.sendMessage("Launch the background work");
				await expect
					.poll(() => chat.getLastAssistantText(), { timeout: 30_000 })
					.toContain("launched.");
				await replayer.held();
				await chat.waitForStreamingComplete();
				await recordWhen(steps, page, "before-restart", {
					[SHELL]: { state: "running" },
					[AGENT_A]: { state: "running", nested: "" },
					[AGENT_B]: { state: "running" },
				});
				await expect.poll(childStatuses).toEqual(["busy", "busy"]);
				statusReport.push({
					step: "before-restart",
					statuses: childStatuses(),
				});

				// (c) the restart cuts the held trace off: no task reports an outcome.
				// The runner outlives a daemon restart, so the machine's restart ends
				// it too.
				for (const pid of harness.remainingRunnerPids())
					expect(harness.signalOwnedRunner(pid, "SIGTERM")).toBe(true);
				await expect.poll(() => harness.remainingRunnerPids()).toEqual([]);
				await harness.terminate();
				await harness.restart();
				// The restarted daemon listens on a new port.
				await gotoApp(page, `${harness.baseUrl}/s/${sessionId}?p=process-test`);
				await app.sendMessage("Reply with only: ok, still here.");
				await expect
					.poll(() => chat.getLastAssistantText(), { timeout: 30_000 })
					.toContain("ok, still here.");
				// Nobody asked for the runner's end, so its tasks are lost and say why (F9,
				// F10; conduit-test-hyx7k.8).
				const lost = { state: "interrupted", nested: "" };
				const restarted = await recordWhen(steps, page, "after-restart", {
					[SHELL]: lost,
					[AGENT_A]: lost,
					[AGENT_B]: lost,
				});
				await expect.poll(childStatuses).toEqual(["idle", "idle"]);
				statusReport.push({ step: "after-restart", statuses: childStatuses() });
				// Whatever usage an agent reported while running stays; no outcome is
				// made up for it.
				for (const id of [SHELL, AGENT_A, AGENT_B])
					expect
						.soft(restarted[id]?.meta, id)
						.toMatch(/^interrupted: process ended( · |$)/);
				await page.reload();
				await expect
					.poll(() => chat.getLastAssistantText(), { timeout: 30_000 })
					.toContain("ok, still here.");
				const reloaded = await recordWhen(
					steps,
					page,
					"after-restart-reloaded",
					{
						[SHELL]: lost,
					},
				);
				for (const id of [SHELL, AGENT_A, AGENT_B])
					expect
						.soft(reloaded[id], `${id} after reload`)
						.toEqual(restarted[id]);
			} finally {
				await steps.write("launching-rows-restart-report.json");
				const statusPath = testInfo.outputPath("child-status-restart.json");
				writeFileSync(statusPath, JSON.stringify(statusReport, null, 2));
				await testInfo.attach("child-status-restart.json", {
					path: statusPath,
					contentType: "application/json",
				});
			}
		});
	});

	test.describe("process killed", () => {
		for (const { name, turn, message, running, prompt } of [
			{
				name: "background",
				turn: "concurrent-background-work-turn",
				// The parent's turn is over; nothing it launched is.
				message: 112,
				running: [SHELL, AGENT_A, AGENT_B],
				prompt: "Launch the background work",
			},
			{
				name: "foreground",
				turn: "foreground-agent-backgrounded-turn",
				// Agent F still runs in the foreground, inside its open turn.
				message: 32,
				running: [AGENT_F],
				prompt: "Run agent F in the foreground",
			},
		] as const)
			test.describe(name, () => {
				test.use({
					harnessOptions: {
						claudeReplay: {
							turns: [turn, "concurrent-background-work-after-restart-turn"],
							plan: { holdBefore: { turn: 1, message } },
							subagentReads: true,
						},
					},
				});

				test(`${name} rows read process ended at once when the Claude process dies in a live runner`, async ({
					page,
					harness,
				}, testInfo) => {
					const sessionId = await (await harness.connect()).createSession();
					const app = new AppPage(page);
					const chat = new ChatPage(page);
					const replayer = harness.claudeReplayer;
					if (!replayer) throw new Error("no Claude replayer");
					const steps = recorder(page, testInfo);
					const facts = () => {
						const db = new DatabaseSync(harness.daemonStorePath(), {
							readOnly: true,
						});
						try {
							return db
								.prepare(
									"SELECT sequence, type, data FROM events WHERE session_id = ? AND (type LIKE 'evidence.%' OR type LIKE 'turn.%') ORDER BY sequence",
								)
								.all(sessionId)
								.map((row) => ({
									sequence: Number(row["sequence"]),
									type: String(row["type"]),
									data: JSON.parse(String(row["data"])) as Record<
										string,
										unknown
									>,
								}));
						} finally {
							db.close();
						}
					};
					try {
						await app.goto(`${harness.baseUrl}/s/${sessionId}?p=process-test`);
						await app.sendMessage(prompt);
						await replayer.held();
						if (name === "foreground") await chat.expandTurnActivity();
						await recordWhen(
							steps,
							page,
							`${name}-running`,
							Object.fromEntries(
								running.map((id) => [id, { state: "running" }]),
							),
						);
						const runners = harness.remainingRunnerPids();
						expect(runners).toHaveLength(1);

						replayer.fail();
						// Well inside the off-list minute, and with no Stop or next send.
						const ended = await recordWhen(
							steps,
							page,
							`${name}-ended`,
							Object.fromEntries(
								running.map((id) => [id, { state: "interrupted" }]),
							),
						);
						for (const id of running)
							expect
								.soft(ended[id]?.meta, id)
								.toMatch(/^interrupted: process ended( · |$)/);
						await chat.waitForStreamingComplete();
						expect(harness.remainingRunnerPids()).toEqual(runners);

						// The runner lives on: the next prompt opens a new query in it.
						await app.sendMessage("Reply with only: ok, still here.");
						await expect
							.poll(() => chat.getLastAssistantText(), { timeout: 30_000 })
							.toContain("ok, still here.");
						await chat.waitForStreamingComplete();
						expect(harness.remainingRunnerPids()).toEqual(runners);
						const after = await steps.record(`${name}-next-turn`);
						for (const id of running)
							expect.soft(after[id], id).toEqual(ended[id]);

						const seen = facts();
						const at = (type: string) =>
							seen.flatMap((fact, index) =>
								fact.type === type ? [index] : [],
							);
						// One end, unasked, before the settlement of the turn it cut off.
						expect(at("evidence.query_ended")).toHaveLength(1);
						const [end = -1] = at("evidence.query_ended");
						expect(seen[end]?.data).toMatchObject({ asked: false });
						expect(at("evidence.process_lost")).toEqual([]);
						if (name === "foreground") {
							const errors = at("turn.error");
							expect(errors).toHaveLength(1);
							expect(errors[0]).toBeGreaterThan(end);
						}
					} finally {
						const path = testInfo.outputPath(`${name}-facts.json`);
						writeFileSync(path, JSON.stringify(facts(), null, 2));
						await testInfo.attach(`${name}-facts.json`, {
							path,
							contentType: "application/json",
						});
						await steps.write(`${name}-process-killed-report.json`);
					}
				});
			});
	});

	test.describe("backgrounded mid-run", () => {
		test.use({
			harnessOptions: {
				claudeReplay: {
					turns: ["foreground-agent-backgrounded-turn"],
					plan: {
						// Before the background list that first names agent F: the ledger
						// moves it to the background there, one message before its task_updated.
						holdBefore: { turn: 1, message: 33 },
						holdAfterResult: true,
					},
					subagentReads: true,
				},
			},
		});

		test("a foreground agent keeps its launching row when it moves to the background", async ({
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
			const steps = recorder(page, testInfo);
			try {
				await app.goto(appUrl);
				await app.sendMessage("Run agent F in the foreground");
				await replayer.held();
				// The live turn starts collapsed; its steps render once it is open.
				await chat.expandTurnActivity();
				// (b) a foreground agent's row shows its run already.
				await expect(
					page.locator(`.tool-item[data-tool-id="${AGENT_F}"]`),
				).toHaveCount(1, {
					timeout: 30_000,
				});
				const foreground = await recordWhen(steps, page, "foreground", {
					[AGENT_F]: { state: "running", meta: "" },
				});
				// Its label names the run and its state, and the running clock beside
				// it stands in for the time and usage a background row reads.
				expect
					.soft(foreground[AGENT_F]?.label)
					.toMatch(/^Running agent F, running(,|$)/);

				replayer.release();
				await replayer.held();
				await recordWhen(steps, page, "backgrounded", {
					[AGENT_F]: { state: "running" },
				});

				replayer.release();
				await expect
					.poll(() => chat.getLastAssistantText(), { timeout: 60_000 })
					.toContain("done");
				await chat.waitForStreamingComplete();
				const finished = await recordWhen(steps, page, "finished", {
					[AGENT_F]: {
						state: "completed",
						meta: "done · 31s · 25k tokens · 5 tools",
					},
				});
				await page.reload();
				await expect
					.poll(() => chat.getLastAssistantText(), { timeout: 30_000 })
					.toContain("done");
				const reloaded = await recordWhen(steps, page, "reloaded", {
					[AGENT_F]: { state: "completed" },
				});
				expect.soft(reloaded[AGENT_F]).toEqual(finished[AGENT_F]);
			} finally {
				await steps.write("launching-rows-backgrounded-report.json");
			}
		});
	});
});
