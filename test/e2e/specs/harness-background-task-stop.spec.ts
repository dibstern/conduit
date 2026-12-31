// Per-task stop travels from the real UI through the server and separate
// Claude runner. The fake SDK holds its confirmation and the foreground
// result independently, so removal and turn completion cannot race assertions.
// Recorded-query replay takes a stop and never reports it, so this uses the
// process harness rather than pretending a replayed task was killed.

import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page, TestInfo } from "@playwright/test";
import { Effect } from "effect";
import {
	responseChunks,
	taskStopFixture,
} from "../../helpers/fake-claude-process-sdk.js";
import type { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";
import { ChatPage } from "../page-objects/chat.page.js";

const foreground = "task-stop-foreground";
const [shell, agent, nested, unrelated] = taskStopFixture;

test.use({ harnessOptions: { restartProof: true } });

function readMarks(harness: ProcessHarness): Record<string, unknown>[] {
	const path = join(harness.root, "sdk-proof.ndjson");
	if (!existsSync(path)) return [];
	return readAppendedText(path)
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const value: unknown = JSON.parse(line);
			if (typeof value !== "object" || value === null || Array.isArray(value))
				throw new Error("Invalid SDK proof record");
			return Object.fromEntries(Object.entries(value));
		});
}

// Hooks run before fixture disposal, including when startTurn fails before
// the per-step recorder exists.
test.afterEach(async ({ harness }, testInfo) => {
	const marks = readMarks(harness);
	const missingStreaming = !marks.some(
		(mark) =>
			mark["kind"] === "task-stop-turn" && mark["phase"] === "streaming",
	);
	const path = testInfo.outputPath("task-stop-sdk-diagnostics.json");
	writeFileSync(
		path,
		JSON.stringify(
			{
				marks: marks.map((mark) =>
					mark["kind"] === "query"
						? {
								kind: mark["kind"],
								queryId: mark["queryId"],
								sessionId: mark["sessionId"],
								pid: mark["pid"],
								at: mark["at"],
								options: mark["options"],
							}
						: mark,
				),
				queries: harness
					.claudeOptions()
					.map(({ pid, prompt, resumeId, options }) => ({
						pid,
						prompt,
						resumeId,
						model: options["model"],
						effort: options["effort"],
						permissionMode: options["permissionMode"],
						perTaskStopAffordance: options["perTaskStopAffordance"],
					})),
				runnerPids: harness.runnerPids(),
				...(missingStreaming
					? {
							startup: {
								buildIdentity: harness.rpcDiagnostics.buildIdentity,
								generations: harness.generations.map(
									({ pid, port, fakeSdkActive, exitCode, signal }) => ({
										pid,
										port,
										fakeSdkActive,
										exitCode,
										signal,
									}),
								),
								runnerMarks: harness.marks
									.filter((mark) =>
										[
											"runner-started",
											"runner-spawned",
											"runner-command",
										].includes(mark.kind),
									)
									.slice(-20),
								logTail: harness.logTail.slice(-4000),
							},
						}
					: {}),
			},
			null,
			2,
		),
	);
	await testInfo.attach("task-stop-sdk-diagnostics.json", {
		path,
		contentType: "application/json",
	});
});

function requestedIds(harness: ProcessHarness): string[] {
	return readMarks(harness).flatMap((mark) =>
		mark["kind"] === "task-stop" &&
		mark["phase"] === "requested" &&
		typeof mark["taskId"] === "string"
			? [mark["taskId"]]
			: [],
	);
}

function release(harness: ProcessHarness, name: string): void {
	writeFileSync(join(harness.root, name), "release");
}

function assertTurnUntouched(harness: ProcessHarness, queryId: string): void {
	expect(
		readMarks(harness).filter(
			(mark) =>
				mark["queryId"] === queryId &&
				["query-interrupted", "query-closed"].includes(String(mark["kind"])),
		),
	).toEqual([]);
}

async function expectTasks(page: Page, descriptions: readonly string[]) {
	// An unconfirmed Stop keeps its row for the whole 10 s it waits for an answer.
	await expect(
		page
			.getByTestId("background-tasks-panel")
			.getByTestId("background-task-description"),
	).toHaveText(descriptions, { timeout: 30_000 });
	const count = descriptions.length;
	await expect(
		page.getByRole("button", {
			name: new RegExp(
				`^${count} background ${count === 1 ? "task" : "tasks"}(:|$)`,
			),
		}),
	).toBeVisible();
}

async function startTurn(
	page: Page,
	harness: ProcessHarness,
	prompt = foreground,
) {
	const browser = await harness.connect();
	const sessionId = await browser.createSession("Task stop proof");
	const app = new AppPage(page);
	const chat = new ChatPage(page);
	await app.goto(`${harness.baseUrl}/s/${sessionId}`);
	await app.sendMessage(prompt);
	await expect
		.poll(() =>
			readMarks(harness).find(
				(mark) =>
					mark["kind"] === "task-stop-turn" && mark["phase"] === "streaming",
			),
		)
		.toBeDefined();
	const held = readMarks(harness).find(
		(mark) =>
			mark["kind"] === "task-stop-turn" && mark["phase"] === "streaming",
	);
	if (typeof held?.["queryId"] !== "string")
		throw new Error("No task-stop query ID");
	const queryId = held["queryId"];
	await expect(
		page.getByRole("button", { name: /^\d+ background tasks?(:|$)/ }),
	).toHaveAccessibleName(/^4 background tasks: /);
	await page
		.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
		.click();
	await expectTasks(
		page,
		taskStopFixture.map((task) => task.description),
	);
	await expect(
		page.getByTestId("background-task").filter({ hasText: nested.description }),
	).toHaveAttribute("data-depth", "1");
	const options = harness
		.claudeOptions()
		.find((call) => call.prompt === prompt);
	expect(options?.options["perTaskStopAffordance"]).toBe(true);
	expect(harness.runnerPids()).toContain(options?.pid);
	expect(options?.pid).not.toBe(harness.generations.at(-1)?.pid);
	return { browser, sessionId, app, chat, queryId };
}

function recorder(page: Page, harness: ProcessHarness, testInfo: TestInfo) {
	const steps: {
		step: string;
		rows: { description: string; depth: string | null }[];
		headerVisible: boolean;
		transcript: string;
		marks: Record<string, unknown>[];
	}[] = [];
	return {
		async record(step: string) {
			steps.push({
				step,
				rows: await page
					.getByTestId("background-tasks-panel")
					.getByTestId("background-task")
					.evaluateAll((nodes) =>
						nodes.map((node) => ({
							description:
								node
									.querySelector('[data-testid="background-task-description"]')
									?.textContent?.trim() ?? "",
							depth: node.getAttribute("data-depth"),
						})),
					),
				headerVisible: await page
					.getByTestId("background-tasks-row")
					.isVisible(),
				transcript: (await page.locator("#messages").innerText()).slice(-4000),
				marks: readMarks(harness),
			});
			const path = testInfo.outputPath(`${step}.png`);
			await page.screenshot({ path, animations: "disabled" });
			await testInfo.attach(`${step}.png`, { path, contentType: "image/png" });
		},
		async write() {
			const path = testInfo.outputPath("task-stop-report.json");
			writeFileSync(
				path,
				JSON.stringify(
					{
						steps,
						marks: readMarks(harness),
						runnerPids: harness.runnerPids(),
						queries: harness
							.claudeOptions()
							.map(({ pid, prompt, options }) => ({
								pid,
								prompt,
								perTaskStopAffordance: options["perTaskStopAffordance"],
							})),
					},
					null,
					2,
				),
			);
			await testInfo.attach("task-stop-report.json", {
				path,
				contentType: "application/json",
			});
		},
	};
}

test("stops exactly one shell only after the SDK confirms it to both clients", async ({
	page,
	harness,
}, testInfo) => {
	const { sessionId, queryId, chat } = await startTurn(page, harness);
	const second = await page.context().newPage();
	const secondApp = new AppPage(second);
	const steps = recorder(page, harness, testInfo);
	try {
		await secondApp.goto(`${harness.baseUrl}/s/${sessionId}`);
		await expect(second.getByTestId("background-tasks-row")).toBeVisible();
		await second
			.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
			.click();
		await steps.record("four-live-tasks");
		await page
			.getByTestId("background-tasks-panel")
			.getByRole("button", {
				name: `Stop background task ${shell.description}`,
				exact: true,
			})
			.click();
		await expect.poll(() => requestedIds(harness)).toEqual([shell.task_id]);
		await expectTasks(
			page,
			taskStopFixture.map((task) => task.description),
		);
		await expectTasks(
			second,
			taskStopFixture.map((task) => task.description),
		);
		await expect(page.getByTestId("task-drawer")).toHaveCount(0);
		assertTurnUntouched(harness, queryId);
		await steps.record("stop-acknowledged-tasks-still-live");
		release(harness, `task-stop-confirm-${shell.task_id}`);
		const remaining = taskStopFixture
			.filter((task) => task !== shell)
			.map((task) => task.description);
		await expectTasks(page, remaining);
		await expectTasks(second, remaining);
		await steps.record("one-task-confirmed-stopped");
		release(harness, "task-stop-release-result");
		await expect
			.poll(() => chat.getLastAssistantText())
			.toBe(responseChunks(foreground).join(""));
		await chat.waitForStreamingComplete();
		assertTurnUntouched(harness, queryId);
		await steps.record("foreground-result-preserved");
	} finally {
		await steps.write();
		await second.close();
	}
});

test("Stop all includes nested IDs and the foreground keeps streaming to its result", async ({
	page,
	harness,
}, testInfo) => {
	const { queryId, chat } = await startTurn(page, harness);
	const steps = recorder(page, harness, testInfo);
	try {
		await page.getByTestId("background-tasks-stop-all").click();
		await expect
			.poll(() => requestedIds(harness).slice().sort())
			.toEqual(taskStopFixture.map((task) => task.task_id).sort());
		await expectTasks(
			page,
			taskStopFixture.map((task) => task.description),
		);
		assertTurnUntouched(harness, queryId);
		await steps.record("all-stop-requests-tasks-still-live");
		release(harness, "task-stop-confirm-all");
		await expect(page.getByTestId("background-tasks-row")).toBeHidden();
		await expect(page.getByTestId("background-tasks-panel")).toBeHidden();
		await expect
			.poll(() => chat.getLastAssistantText())
			.toBe(responseChunks(foreground).slice(0, 2).join("").trimEnd());
		assertTurnUntouched(harness, queryId);
		await steps.record("tasks-gone-turn-still-streaming");
		release(harness, "task-stop-release-result");
		await expect
			.poll(() => chat.getLastAssistantText())
			.toBe(responseChunks(foreground).join(""));
		await chat.waitForStreamingComplete();
		assertTurnUntouched(harness, queryId);
		await steps.record("original-result");
	} finally {
		await steps.write();
	}
});

test("a steering message survives Stop all and runs after the original result", async ({
	page,
	harness,
}, testInfo) => {
	const { browser, sessionId, queryId, chat } = await startTurn(page, harness);
	const steer = "task-stop-follow-up-steer";
	const steps = recorder(page, harness, testInfo);
	try {
		const accepted = await Effect.runPromise(
			browser.rpc["input.submit"]({
				sessionId,
				originId: browser.originId,
				inputId: randomUUID(),
				text: steer,
				delivery: "steer",
			}),
		);
		expect(accepted.ok).toBe(true);
		await page.getByTestId("background-tasks-stop-all").click();
		await expect.poll(() => requestedIds(harness)).toHaveLength(4);
		await steps.record("steer-pending-after-stop-all");
		expect(
			readMarks(harness).filter(
				(mark) => mark["kind"] === "enqueue" && mark["request"] === steer,
			),
		).toEqual([]);
		assertTurnUntouched(harness, queryId);
		release(harness, "task-stop-confirm-all");
		await expect(page.getByTestId("background-tasks-row")).toBeHidden();
		expect(
			readMarks(harness).filter(
				(mark) => mark["kind"] === "enqueue" && mark["request"] === steer,
			),
		).toEqual([]);
		await steps.record("tasks-cleared-steer-still-pending");
		release(harness, "task-stop-release-result");
		await expect
			.poll(() => chat.getLastAssistantText())
			.toBe(responseChunks(steer).join(""));
		await chat.waitForStreamingComplete();
		const marks = readMarks(harness);
		const resultIndex = marks.findIndex(
			(mark) => mark["kind"] === "task-stop-turn" && mark["phase"] === "result",
		);
		const steerIndex = marks.findIndex(
			(mark) => mark["kind"] === "enqueue" && mark["request"] === steer,
		);
		expect(resultIndex).toBeGreaterThan(-1);
		expect(steerIndex).toBeGreaterThan(resultIndex);
		expect(marks[steerIndex]?.["queryId"]).toBe(queryId);
		expect(
			marks.filter(
				(mark) => mark["kind"] === "enqueue" && mark["request"] === steer,
			),
		).toHaveLength(1);
		await expect(chat.assistantMessages).toContainText([
			responseChunks(foreground).join(""),
			responseChunks(steer).join(""),
		]);
		assertTurnUntouched(harness, queryId);
		await steps.record("steer-completed-after-original-result");
	} finally {
		await steps.write();
	}
});

test("stopping an agent also stops its live descendants and leaves unrelated work", async ({
	page,
	harness,
}, testInfo) => {
	const { queryId, chat } = await startTurn(page, harness);
	const steps = recorder(page, harness, testInfo);
	try {
		await page
			.getByTestId("background-tasks-panel")
			.getByRole("button", {
				name: `Stop background task ${agent.description}`,
				exact: true,
			})
			.click();
		// The server issues stops in its own snapshot's order, which 8.4 leaves open (82tn.32.24).
		await expect
			.poll(() => requestedIds(harness).sort())
			.toEqual([agent.task_id, nested.task_id].sort());
		await expectTasks(
			page,
			taskStopFixture.map((task) => task.description),
		);
		await expect(page.getByTestId("task-drawer")).toHaveCount(0);
		await steps.record("agent-and-child-stop-requested");
		release(harness, "task-stop-confirm-all");
		await expectTasks(
			page,
			taskStopFixture
				.filter((task) => task !== agent && task !== nested)
				.map((task) => task.description),
		);
		assertTurnUntouched(harness, queryId);
		await steps.record("agent-subtree-gone-unrelated-shells-live");
		release(harness, "task-stop-release-result");
		await chat.waitForStreamingComplete();
		assertTurnUntouched(harness, queryId);
	} finally {
		await steps.write();
	}
});

test("Stop on a Tasks row stops the agent's subtree; the row leaves only once the snapshot drops it", async ({
	page,
	harness,
}, testInfo) => {
	const { queryId, chat } = await startTurn(page, harness);
	const steps = recorder(page, harness, testInfo);
	const toggle = page.getByRole("button", {
		name: /^\d+ background tasks?(:|$)/,
	});
	const row = page
		.locator("#messages")
		.getByTestId("turn-task")
		.filter({ hasText: agent.description });
	try {
		// The pull-down floats over the transcript; close it to reach the turn card.
		await toggle.click();
		await expect(page.getByTestId("background-tasks-panel")).toHaveCount(0);
		await chat.expandTurnActivity();
		// Phones fold the turn's views into the Show menu once it has tasks.
		const showMenu = page.locator("#messages").getByTestId("surfacing-level");
		if (await showMenu.isVisible()) {
			await showMenu.click();
			await page.getByRole("menuitemradio", { name: "Tasks" }).click();
		} else {
			await page
				.locator("#messages")
				.getByRole("tab", { name: /^Tasks/ })
				.click();
		}
		await row
			.getByRole("button", { name: `Stop ${agent.description},` })
			.click();
		await expect
			.poll(() => requestedIds(harness).sort())
			.toEqual([agent.task_id, nested.task_id].sort());
		await expect(
			row.getByRole("button", {
				name: `Stopping ${agent.description},`,
			}),
		).toBeVisible();
		// The nested shell has no Tasks row; the pull-down shows it stopping.
		await toggle.click();
		await expect(
			page.getByTestId("background-tasks-panel").getByRole("button", {
				name: `Stopping background task ${nested.description}`,
				exact: true,
			}),
		).toBeVisible();
		await steps.record("tasks-row-stop-requested");
		release(harness, "task-stop-confirm-all");
		await expectTasks(
			page,
			taskStopFixture
				.filter((task) => task !== agent && task !== nested)
				.map((task) => task.description),
		);
		await expect(row).toHaveCount(0);
		assertTurnUntouched(harness, queryId);
		await steps.record("tasks-row-gone-after-snapshot");
		release(harness, "task-stop-release-result");
		await chat.waitForStreamingComplete();
	} finally {
		await steps.write();
	}
});

test("Stop all works after the foreground result and leaves the same query usable", async ({
	page,
	harness,
}, testInfo) => {
	const { sessionId, queryId, app, chat } = await startTurn(
		page,
		harness,
		"task-stop-foreground-idle",
	);
	const sidebarRow = page.locator(
		`#session-list [data-session-id="${sessionId}"]`,
	);
	const steps = recorder(page, harness, testInfo);
	try {
		release(harness, "task-stop-release-result");
		await chat.waitForStreamingComplete();
		await expect
			.poll(() =>
				readMarks(harness).find(
					(mark) =>
						mark["kind"] === "task-stop-turn" &&
						mark["phase"] === "after-result",
				),
			)
			.toBeDefined();
		await expectTasks(
			page,
			taskStopFixture.map((task) => task.description),
		);
		await steps.record("foreground-ended-tasks-live");
		// 8.2 (CONTRACT.md 2778-2781): shells and subagents are work.
		await expect(sidebarRow).toHaveAttribute("aria-label", /^Working/);
		await page.getByTestId("background-tasks-stop-all").click();
		await expect.poll(() => requestedIds(harness)).toHaveLength(4);
		await expectTasks(
			page,
			taskStopFixture.map((task) => task.description),
		);
		release(harness, "task-stop-confirm-all");
		await expect(page.getByTestId("background-tasks-row")).toBeHidden();
		await expect(
			page.getByRole("button", { name: /^\d+ background tasks?(:|$)/ }),
		).toHaveCount(0);
		await expect(
			sidebarRow,
			"Stop all left the sidebar row working",
		).not.toHaveAttribute("aria-label", /^Working/);
		assertTurnUntouched(harness, queryId);
		await steps.record("idle-tasks-confirmed-stopped");
		release(harness, "task-stop-release-input");
		const next = "task-stop-next-turn";
		await app.sendMessage(next);
		await expect
			.poll(() => chat.getLastAssistantText())
			.toBe(responseChunks(next).join(""));
		await chat.waitForStreamingComplete();
		const nextInput = readMarks(harness).find(
			(mark) => mark["kind"] === "enqueue" && mark["request"] === next,
		);
		expect(nextInput?.["queryId"]).toBe(queryId);
		assertTurnUntouched(harness, queryId);
		await steps.record("same-query-next-turn");
	} finally {
		await steps.write();
	}
});

test("a failed stop is noticed and its row reads stopping, a second client's press changes nothing, and finished IDs are refused", async ({
	page,
	harness,
}, testInfo) => {
	const { browser, sessionId, queryId, chat } = await startTurn(page, harness);
	const second = await page.context().newPage();
	const steps = recorder(page, harness, testInfo);
	const row = (on: Page, name: string) =>
		on
			.getByTestId("background-tasks-panel")
			.getByRole("button", { name, exact: true });
	const all = taskStopFixture.map((task) => task.description);
	const without = (...gone: { description: string }[]) =>
		all.filter((name) => !gone.some((task) => task.description === name));
	try {
		await new AppPage(second).goto(`${harness.baseUrl}/s/${sessionId}`);
		await second
			.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
			.click();
		release(harness, `task-stop-fail-${shell.task_id}`);
		await row(page, `Stop background task ${shell.description}`).click();
		// 8.4 (2866): a failed stop is a timeline notice, shown whenever it lands.
		await expect(
			page.getByText("Could not stop sleep 600 (shell); it is still running", {
				exact: true,
			}),
		).toBeVisible();
		// Its run stays Stopping until its deadline, on every client.
		for (const client of [page, second])
			await expect(
				row(client, `Stopping background task ${shell.description}`),
			).toBeVisible();
		await expectTasks(page, all);
		await steps.record("failure-notice-row-stopping");

		await row(page, `Stop background task ${unrelated.description}`).click();
		await expect(
			row(second, `Stopping background task ${unrelated.description}`),
		).toBeVisible();
		expect(
			await Effect.runPromise(
				browser.rpc.StopTasks({ sessionId, tasks: [unrelated.task_id] }),
			),
		).toEqual({ ok: true });
		await expect
			.poll(() => requestedIds(harness))
			.toEqual([shell.task_id, unrelated.task_id]);
		await steps.record("second-press-changes-nothing");
		release(harness, `task-stop-confirm-${unrelated.task_id}`);
		// Nobody confirmed the shell's stop, so its deadline ends it too.
		for (const client of [page, second])
			await expectTasks(client, without(unrelated, shell));
		// The ledger no longer lists it, so the stop is refused with its reason and nothing is sent.
		const finished = await Effect.runPromise(
			Effect.flip(
				browser.rpc.StopTasks({ sessionId, tasks: [unrelated.task_id] }),
			),
		);
		expect(finished.message).toBe("That background task is not running");
		expect(requestedIds(harness)).toEqual([shell.task_id, unrelated.task_id]);
		await expect(second.locator('[role="alert"]')).toHaveCount(0);
		assertTurnUntouched(harness, queryId);
		await steps.record("finished-id-refused");
		release(harness, "task-stop-release-result");
		await chat.waitForStreamingComplete();
		assertTurnUntouched(harness, queryId);
	} finally {
		await steps.write();
		await second.close();
	}
});
