// A Claude session whose turn has ended while a backgrounded shell still runs
// reads as working in the sidebar until the shell ends (a shell is work, CONTRACT.md 2778-2781), and lists the shell
// in the session header's tasks row (with a dot on the composer), whose "Stop
// all" ends the whole session. Bug: it read as done, because the shell's
// liveness lives in memory and nothing re-sent the row.
// Specs: conduit-test-0mmk, conduit-test-nvv6, conduit-test-od8e, conduit-test-va96.1.
//
// Replays a captured trace (no model call): Bash `sleep 8` with
// run_in_background, the turn's result, then the shell ending and the SDK's
// wake-up turn. The replay holds after the result, so "turn over, shell
// alive" is a state the test holds rather than races.
//
// The row is read in a second window with no session open: an open session
// gets its own push, which would mask the sidebar stream this is about. Its
// spoken status at each step is attached as a report, with a screenshot.

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { responseChunks } from "../../helpers/fake-claude-process-sdk.js";
import { RUN_STATUS } from "../../helpers/run-status.js";
import { test as processTest } from "../helpers/process-harness-fixture.js";
import { expect, gotoApp, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";
import { ChatPage } from "../page-objects/chat.page.js";
import { SidebarPage } from "../page-objects/sidebar.page.js";

// Claude runs in its runner process, as in production: the ledger takes task
// snapshots only from a labelled runner (CONTRACT 6.1, 8.2).
processTest.describe("Claude background work", () => {
	processTest.use({
		harnessOptions: {
			claudeReplay: {
				turns: ["background-shell-turn"],
				plan: { holdAfterResult: true },
			},
		},
	});

	processTest.beforeEach(({ page }) => {
		const viewport = page.viewportSize();
		processTest.skip(
			!viewport || viewport.width < 1440,
			"The sidebar is checked on desktop only",
		);
	});

	processTest(
		"keeps the session working until its background shell ends",
		async ({ page, browser, harness }, testInfo) => {
			const sessionId = await (await harness.connect()).createSession();
			// Wake-up results complete messages after the run's one terminal.
			const stored = () => {
				const db = new DatabaseSync(harness.daemonStorePath(), {
					readOnly: true,
				});
				try {
					const row = db
						.prepare(
							`SELECT ${RUN_STATUS} AS status,
						 (SELECT COUNT(*) FROM events WHERE session_id = sessions.id AND type IN ('turn.completed', 'message.completed')) AS completedSegments,
						 (SELECT COUNT(*) FROM events WHERE session_id = sessions.id AND type = 'turn.completed') AS terminals
						 FROM sessions WHERE id = ?`,
						)
						.get(sessionId);
					return {
						status: row?.["status"],
						completedSegments: Number(row?.["completedSegments"]),
						terminals: Number(row?.["terminals"]),
						runs: db
							.prepare("SELECT status FROM provider_runs WHERE session_id = ?")
							.all(sessionId)
							.map((run) => run["status"]),
					};
				} finally {
					db.close();
				}
			};
			const report: {
				step: string;
				label: string | null;
				stored: ReturnType<typeof stored>;
			}[] = [];
			const record = async (step: string) => {
				report.push({
					step,
					label: await row.getAttribute("aria-label"),
					stored: stored(),
				});
				const path = testInfo.outputPath(`${step}.png`);
				await sidebar.screenshot({ path, animations: "disabled" });
				await testInfo.attach(`${step}.png`, {
					path,
					contentType: "image/png",
				});
			};

			const sidebar = await (
				await browser.newContext({ viewport: page.viewportSize() })
			).newPage();
			const row = sidebar.locator(
				`#session-list [data-session-id="${sessionId}"]`,
			);

			try {
				const app = new AppPage(page);
				await app.goto(`${harness.baseUrl}/s/${sessionId}?p=process-test`);
				await gotoApp(sidebar, `${harness.baseUrl}/?p=process-test`);
				await expect(row).not.toHaveClass(/(?:^|\s)active(?:\s|$)/);
				await app.sendMessage("Run sleep 8 in the background");

				// The idle status is written just after the turn end, not with it.
				// Wait for both, or the row is read while still busy from the turn.
				await expect.poll(stored).toEqual({
					status: "idle",
					completedSegments: 1,
					terminals: 1,
					runs: ["completed"],
				});
				// The sidebar stream is ordered, so once the second window shows a
				// rename made after that, it has had the idle status too.
				await page.getByTestId("session-bar-overflow").click();
				await page.getByTestId("session-ctx-rename").click();
				const name = page.getByRole("textbox", { name: "Session name" });
				await name.fill("Background shell");
				await name.press("Enter");
				await expect(row).toHaveAttribute("aria-label", /Background shell/);
				await expect(
					row,
					"the turn ended but the sidebar stopped saying working while its background shell ran",
				).toHaveAttribute("aria-label", /^Working/);
				await expect(
					page
						.getByTestId("background-tasks-row")
						.getByTestId("background-task-chip"),
					"the pill names the task; its command shows on hover",
				).toHaveAttribute("title", /sleep 8/);
				const tasksButton = page.getByRole("button", {
					name: /^1 background task(:|$)/,
				});
				const age = page
					.getByTestId("background-tasks-panel")
					.getByTestId("background-task-age");
				await tasksButton.click();
				// Ages count from when the server first saw the task, so a reload
				// must not restart them.
				const seconds = async () =>
					Number.parseInt((await age.textContent()) ?? "", 10);
				await expect.poll(seconds).toBeGreaterThanOrEqual(2);
				const before = await seconds();
				await page.reload();
				await tasksButton.click();
				await expect(age).toBeVisible();
				expect(
					await seconds(),
					"reloading the page restarted the background task's age",
				).toBeGreaterThanOrEqual(before);
				await tasksButton.click();
				await record("turn-ended-shell-running");
				const composer = testInfo.outputPath("composer-monitoring.png");
				await page.locator("#input-area").screenshot({
					path: composer,
					animations: "disabled",
				});
				await testInfo.attach("composer-monitoring.png", {
					path: composer,
					contentType: "image/png",
				});

				// The shell ending wakes the SDK into a turn of its own. Read the row
				// once that has settled too, not in the gap before it starts.
				harness.claudeReplayer?.release();
				await expect.poll(stored).toEqual({
					status: "idle",
					completedSegments: 2,
					terminals: 1,
					runs: ["completed"],
				});
				await expect(
					row,
					"the background shell ended but the sidebar still says working",
				).toHaveAttribute("aria-label", /^Done, unread/);
				await expect(page.getByTestId("background-tasks-row")).toBeHidden();
				await expect(
					page.getByRole("button", { name: /^\d+ background tasks?(:|$)/ }),
				).toHaveCount(0);
				await record("shell-ended");
			} finally {
				const path = testInfo.outputPath("background-work-report.json");
				writeFileSync(path, JSON.stringify({ sessionId, report }, null, 2));
				await testInfo.attach("background-work-report.json", {
					path,
					contentType: "application/json",
				});
			}
		},
	);

	// conduit-test-hyx7k.6: an archived session has no row of its own, so what runs in it reaches a
	// search result only through the session list's root messages.
	processTest(
		"an archived session found by search reads working until its background shell ends",
		async ({ page, browser, harness }, testInfo) => {
			const sessionId = await (await harness.connect()).createSession();
			const app = new AppPage(page);
			await app.goto(`${harness.baseUrl}/s/${sessionId}?p=process-test`);
			await app.sendMessage("Run sleep 8 in the background");
			await harness.claudeReplayer?.held();
			await new ChatPage(page).waitForStreamingComplete();

			// A window with no session open, which so has no stream of the session's own.
			const other = await (
				await browser.newContext({ viewport: page.viewportSize() })
			).newPage();
			await gotoApp(other, `${harness.baseUrl}/?p=process-test`);
			const sidebar = new SidebarPage(other);
			const row = other.locator(
				`#session-list [data-session-id="${sessionId}"]`,
			);
			const title = (
				await row.locator(".session-title-inner").innerText()
			).trim();
			await sidebar.openContextMenu(sessionId);
			await other.getByTestId("session-ctx-archive").click();
			await expect(row).toHaveCount(0);

			await sidebar.searchSessions(title);
			await other.getByTestId("search-include-archived").check();
			await expect(row.getByTestId("session-archived-badge")).toBeVisible();
			await expect(row).toHaveAttribute("aria-label", /^Working,/);
			const shot = async (name: string) => {
				const path = testInfo.outputPath(name);
				await other.screenshot({ path, animations: "disabled" });
				await testInfo.attach(name, { path, contentType: "image/png" });
			};
			await shot("archived-shell-running.png");

			harness.claudeReplayer?.release();
			await expect(row).toBeVisible();
			await expect(row).not.toHaveAttribute("aria-label", /^Working,/);
			await expect(row.getByTestId("session-archived-badge")).toBeVisible();
			await shot("archived-shell-ended.png");
		},
	);

	// Stop all stops the tasks, not the turn (conduit-test-va96.2). Recorded
	// replay has no stopTask replies, so the stop, the row clearing and the
	// sidebar leaving Working are proven in harness-background-task-stop.spec.ts.
});

processTest.describe("Claude wake-up turn inbox", () => {
	processTest.use({ harnessOptions: { restartProof: true } });

	processTest(
		"queues a send visibly until the wake-up turn ends, then answers it",
		async ({ page, harness }, testInfo) => {
			const browser = await harness.connect();
			const sessionId = await browser.createSession("Wake-up inbox");
			const foreground = "notification-parent-turn";
			const text = "queued-during-wake-up";
			const inputId = randomUUID();
			const app = new AppPage(page);
			const chat = new ChatPage(page);
			const ledger = () => {
				const db = new DatabaseSync(join(harness.configDir, "events.db"), {
					readOnly: true,
				});
				try {
					return {
						runs: db
							.prepare(
								"SELECT status FROM provider_runs WHERE session_id = ? ORDER BY requested_at, rowid",
							)
							.all(sessionId),
						input: db
							.prepare("SELECT state FROM pending_inputs WHERE input_id = ?")
							.get(inputId),
						sent: db
							.prepare(
								"SELECT sequence FROM events WHERE session_id = ? AND type = 'input.sent' AND json_extract(data, '$.inputId') = ?",
							)
							.all(sessionId, inputId),
					};
				} finally {
					db.close();
				}
			};
			const report: Record<string, unknown> = {
				bead: "conduit-test-s7zo",
				sessionId,
				inputId,
				assertionsPassed: false,
			};
			try {
				await app.goto(`${harness.baseUrl}/s/${sessionId}?p=process-test`);
				await app.sendMessage(foreground);
				await expect
					.poll(() => ledger().runs)
					.toEqual([{ status: "completed" }]);
				await expect(page.getByTestId("background-task-chip")).toBeVisible();
				writeFileSync(
					join(harness.root, "release-notification-parent"),
					"release",
				);
				await expect(
					chat.assistantMessages.filter({
						hasText: "Notification parent message.",
					}),
				).toBeVisible();
				// The wake-up is held before its result and has no provider run of its own.
				report["wakeUp"] = ledger();
				expect(ledger().runs).toEqual([{ status: "completed" }]);
				expect(
					await Effect.runPromise(
						browser.rpc["input.submit"]({
							sessionId,
							originId: browser.originId,
							inputId,
							text,
							delivery: "queue",
						}),
					),
				).toMatchObject({ ok: true });
				await expect(page.getByTestId("pending-input-text")).toHaveText(text);
				await expect(page.getByTestId("pending-input-state")).toHaveText(
					"Queued",
				);
				await expect(chat.userMessages.filter({ hasText: text })).toHaveCount(
					0,
				);
				report["queued"] = {
					...ledger(),
					chip: await page.getByTestId("pending-input-row").innerText(),
				};
				expect(ledger()).toMatchObject({
					runs: [{ status: "completed" }],
					input: { state: "queued" },
					sent: [],
				});
				await page.reload();
				await expect(page.getByTestId("pending-input-text")).toHaveText(text);
				await expect(page.getByTestId("pending-input-state")).toHaveText(
					"Queued",
				);
				writeFileSync(
					join(harness.root, "release-notification-result"),
					"release",
				);
				await expect(chat.userMessages.filter({ hasText: text })).toHaveCount(
					1,
				);
				await expect(
					chat.assistantMessages.filter({
						hasText: responseChunks(text).join("").trim(),
					}),
				).toBeVisible();
				await expect(page.getByTestId("pending-input-tray")).toHaveCount(0);
				await expect
					.poll(() => ledger().runs)
					.toEqual([{ status: "completed" }, { status: "completed" }]);
				expect(ledger().sent).toHaveLength(1);
				const transcript = await browser.history(sessionId);
				expect(
					transcript.filter((message) => message.text === text),
				).toHaveLength(1);
				expect(
					transcript.filter(
						(message) => message.text === responseChunks(text).join(""),
					),
				).toHaveLength(1);
				report["answered"] = {
					...ledger(),
					transcript: transcript.map(({ role, text }) => ({ role, text })),
				};
				report["assertionsPassed"] = true;
			} finally {
				const path = testInfo.outputPath("wake-up-inbox.json");
				writeFileSync(path, JSON.stringify(report, null, 2));
				await testInfo.attach("wake-up-inbox", {
					path,
					contentType: "application/json",
				});
			}
		},
	);
});

// A shell completion before the wake-up used to reopen the finished run, with
// no owned terminal left to close it (conduit-test-jyr9.14). Include the complete
// wake-up result: 85d8a0ca correctly queues the next input while native work runs.
// Failure cases: the ended run reopens, or the next input never drains.
test.describe("Claude background shell ending between turns", () => {
	test.use({
		claudeReplay: {
			turns: ["background-shell-turn", "pong-thinking-text-turn"],
		},
	});

	test("leaves the finished turn finished, so the next message sends", async ({
		page,
		appUrl,
		harness,
	}, testInfo) => {
		const sessionId = decodeURIComponent(
			harness.projectUrl.slice("/s/".length),
		);
		const ledger = () => {
			const db = new DatabaseSync(harness.eventsDbPath, { readOnly: true });
			try {
				const column = (sql: string) =>
					db
						.prepare(sql)
						.all(sessionId)
						.map((row) => String(row["value"]));
				return {
					turns: column(
						"SELECT state AS value FROM turns WHERE session_id = ? ORDER BY requested_at, rowid",
					),
					toolEventsAfterTurnEnd: column(
						"SELECT type AS value FROM events WHERE session_id = ?1 AND type IN ('tool.started', 'tool.completed') AND sequence > (SELECT MIN(sequence) FROM events WHERE session_id = ?1 AND type = 'turn.completed') ORDER BY sequence",
					),
					queued: column(
						"SELECT input_id AS value FROM pending_inputs WHERE session_id = ? AND state = 'queued'",
					),
					sent: column(
						"SELECT json_extract(data, '$.inputId') AS value FROM events WHERE session_id = ? AND type = 'input.sent'",
					).length,
				};
			} finally {
				db.close();
			}
		};
		const report: Record<string, ReturnType<typeof ledger>> = {};
		try {
			const app = new AppPage(page);
			await app.goto(appUrl);
			await app.sendMessage("Run sleep 8 in the background");
			await expect
				.poll(() => ledger().toolEventsAfterTurnEnd)
				.toEqual(["tool.completed"]);
			report["shellEnded"] = ledger();
			expect(
				report["shellEnded"],
				"the shell ending between turns reopened the finished turn",
			).toMatchObject({ turns: ["completed"], queued: [], sent: 1 });

			await app.sendMessage("ping");
			await expect
				.poll(ledger, { message: "the next message queued behind the turn" })
				.toMatchObject({
					turns: ["completed", "completed"],
					queued: [],
					sent: 2,
				});
			report["nextSent"] = ledger();
		} finally {
			const path = testInfo.outputPath("between-turns-report.json");
			writeFileSync(path, JSON.stringify({ sessionId, report }, null, 2));
			await testInfo.attach("between-turns-report.json", {
				path,
				contentType: "application/json",
			});
		}
	});
});
