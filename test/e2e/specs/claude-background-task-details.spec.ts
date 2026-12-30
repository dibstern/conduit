import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page, TestInfo } from "@playwright/test";
import type { RootTaskRun } from "../../../src/lib/contracts/root-tasks.js";
import type { ListedRootsFrame } from "../../../src/lib/contracts/ws-rpc.js";
import {
	activeTasks,
	applyListedRoots,
	type ListedRoots,
	runsOf,
} from "../../../src/lib/root-tasks.js";
import { isRecord } from "../../../src/lib/utils.js";
import { RUN_STATUS_OF_SESSION } from "../../helpers/run-status.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

const TRACE = "concurrent-background-work-turn";
const MONITOR_TOOL = "toolu_01SZbHfa5rA1Ad32n4TCCjpQ";
const LONG_COMMAND = `printf '%s\\n' '${"router-check ".repeat(24)}<script>task detail</script>'\necho finished`;

// Keep the capture's ownership ordering. Repeat known launchers with sparse
// observations, and add one unjoinable task to non-empty level snapshots.
const tracesDir = mkdtempSync(join(tmpdir(), "va96-task-details-"));
const endedTracesDir = mkdtempSync(join(tmpdir(), "va96-task-stream-end-"));
const fixtureDir = join(process.cwd(), "test/fixtures/claude-sdk-traces");
const rewriteInput = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(rewriteInput);
	if (!isRecord(value)) return value;
	if (value["type"] === "tool_use" && value["id"] === MONITOR_TOOL)
		return { ...value, input: { command: `${LONG_COMMAND}\necho initial` } };
	return Object.fromEntries(
		Object.entries(value).map(([key, child]) => [key, rewriteInput(child)]),
	);
};
const capturedTrace = readFileSync(join(fixtureDir, `${TRACE}.jsonl`), "utf8");
const messages = capturedTrace
	.trim()
	.split("\n")
	.map((line) => {
		const message: unknown = rewriteInput(JSON.parse(line));
		if (!isRecord(message)) throw new Error("invalid trace message");
		if (
			message["subtype"] === "background_tasks_changed" &&
			Array.isArray(message["tasks"]) &&
			message["tasks"].length > 0
		)
			message["tasks"].push({
				task_id: "unjoinable",
				task_type: "local_workflow",
				description: "Unjoinable workflow",
			});
		return message;
	});

function launcherObservations(
	frame: Record<string, unknown> | undefined,
	inputs: readonly unknown[],
) {
	if (!frame || !isRecord(frame["message"]))
		throw new Error("missing launcher frame");
	const message = frame["message"];
	const content = message["content"];
	const tool = Array.isArray(content)
		? content.find(
				(block: unknown) => isRecord(block) && block["type"] === "tool_use",
			)
		: undefined;
	if (!isRecord(tool)) throw new Error("missing launcher tool");
	return inputs.map((input) => ({
		...frame,
		uuid: randomUUID(),
		message: {
			...message,
			id: `msg_${randomUUID()}`,
			content: [{ ...tool, input }],
		},
	}));
}

const monitorObservations = launcherObservations(messages[90], [
	{ command: LONG_COMMAND }, // A usable update must replace the original value.
	{},
	{ command: "" },
	{ command: 42 },
	null,
	{ command: " \n\t " },
]);
const sparseFrames = [
	...launcherObservations(messages[42], [
		{},
		{ subagent_type: "" },
		{ subagent_type: 42 },
		{ subagent_type: " \n\t " },
	]),
	// Stream input starts usable and ends sparse.
	...[
		{
			type: "content_block_start",
			index: 0,
			content_block: {
				type: "tool_use",
				id: "toolu_01M42MfiCrNWfDuPGbsK4dUq",
				name: "Bash",
				input: { command: "sleep 40; echo top-shell-done" },
			},
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: {
				type: "input_json_delta",
				partial_json: JSON.stringify({ command: " \n\t " }),
			},
		},
		{ type: "content_block_stop", index: 0 },
	].map((event) => ({
		type: "stream_event",
		event,
		parent_tool_use_id: null,
		session_id: messages[0]?.["session_id"],
		uuid: randomUUID(),
	})),
	...monitorObservations,
];
messages.splice(103, 0, ...sparseFrames);
writeFileSync(
	join(tracesDir, `${TRACE}.jsonl`),
	messages.map((message) => JSON.stringify(message)).join("\n"),
);
const capturedReads = readFileSync(
	join(fixtureDir, `${TRACE}.subagent-reads.json`),
	"utf8",
);
const reads: unknown = rewriteInput(JSON.parse(capturedReads));
if (!Array.isArray(reads)) throw new Error("invalid transcript reads");
writeFileSync(
	join(tracesDir, `${TRACE}.subagent-reads.json`),
	JSON.stringify(
		reads.map((read: unknown) => {
			if (
				!isRecord(read) ||
				typeof read["afterMessage"] !== "number" ||
				!Array.isArray(read["messages"])
			)
				throw new Error("invalid transcript read");
			return {
				...read,
				afterMessage:
					read["afterMessage"] >= 104
						? read["afterMessage"] + sparseFrames.length
						: read["afterMessage"],
				messages:
					read["afterMessage"] >= 103 && read["agentId"] === "ab898d312e2e126b5"
						? [
								...read["messages"],
								...monitorObservations.map((frame) => ({
									...frame,
									parent_tool_use_id: null,
									parent_agent_id: null,
								})),
							]
						: read["messages"],
			};
		}),
	),
);
// End with a non-empty live set after agent A's notification and parent result.
writeFileSync(
	join(endedTracesDir, `${TRACE}.jsonl`),
	capturedTrace.trim().split("\n").slice(0, 124).join("\n"),
);
writeFileSync(
	join(endedTracesDir, `${TRACE}.subagent-reads.json`),
	capturedReads,
);
process.on("exit", () => {
	rmSync(tracesDir, { recursive: true, force: true });
	rmSync(endedTracesDir, { recursive: true, force: true });
});

function observeTasks(page: Page, sessionId: string) {
	let roots: ListedRoots = new Map();
	const visit = (value: unknown): void => {
		if (Array.isArray(value)) {
			for (const child of value) visit(child);
		} else if (isRecord(value)) {
			if (value["_tag"] === "roots")
				roots = applyListedRoots(roots, value as unknown as ListedRootsFrame);
			for (const child of Object.values(value)) visit(child);
		}
	};
	// Read only the root messages SubscribeShell carries: the opened root's own stream sends
	// them too, and last arrival across both streams could show one the UI never renders.
	const frames = (payload: string | Buffer) =>
		String(payload)
			.trim()
			.split("\n")
			.flatMap((line) => {
				try {
					const frame: unknown = JSON.parse(line);
					return isRecord(frame) ? [frame] : [];
				} catch {
					return []; // Non-JSON data-plane frames carry no root messages.
				}
			});
	page.on("websocket", (socket) => {
		const shellRequests = new Set<string>();
		socket.on("framesent", ({ payload }) => {
			for (const frame of frames(payload))
				if (frame["_tag"] === "Request" && frame["tag"] === "SubscribeShell")
					shellRequests.add(String(frame["id"]));
		});
		socket.on("framereceived", ({ payload }) => {
			for (const frame of frames(payload))
				if (shellRequests.has(String(frame["requestId"]))) visit(frame);
		});
	});
	return {
		get tasks() {
			return activeTasks(runsOf(roots.get(sessionId), sessionId));
		},
		clear() {
			roots = new Map();
		},
	};
}

function evidence(page: Page, testInfo: TestInfo) {
	const steps: {
		step: string;
		tasks: readonly RootTaskRun[];
		rows: unknown;
		state?: unknown;
	}[] = [];
	return {
		async record(step: string, tasks: readonly RootTaskRun[], state?: unknown) {
			const rows = await page
				.locator(
					'[data-testid="background-tasks-panel"], [data-testid="task-drawer"]',
				)
				.getByTestId("background-task")
				.evaluateAll((nodes) =>
					nodes.map((node) => {
						const detail = node.querySelector<HTMLElement>(
							'[data-testid="background-task-detail"]',
						);
						return {
							description: node.querySelector(
								'[data-testid="background-task-description"]',
							)?.textContent,
							kind: node.querySelector('[data-testid="background-task-kind"]')
								?.textContent,
							age: node.querySelector('[data-testid="background-task-age"]')
								?.textContent,
							depth: node.getAttribute("data-depth"),
							detail: detail?.textContent,
							title: detail?.title,
							width: detail?.clientWidth,
							fullWidth: detail?.scrollWidth,
							whiteSpace: detail && getComputedStyle(detail).whiteSpace,
							textOverflow: detail && getComputedStyle(detail).textOverflow,
						};
					}),
				);
			steps.push({
				step,
				tasks,
				rows,
				...(state === undefined ? {} : { state }),
			});
			const path = testInfo.outputPath(`${step}.png`);
			await page.screenshot({ path, animations: "disabled" });
			await testInfo.attach(step, { path, contentType: "image/png" });
		},
		async write() {
			const path = testInfo.outputPath("task-details-report.json");
			writeFileSync(path, JSON.stringify({ trace: TRACE, steps }, null, 2));
			await testInfo.attach("task-details-report", {
				path,
				contentType: "application/json",
			});
		},
	};
}

test.describe("Claude background task ages", () => {
	test.use({
		harnessOptions: {
			claudeReplay: {
				turns: [TRACE],
				plan: { holdAfterResult: true },
				subagentReads: true,
			},
		},
	});
	test("reload restores the original task timestamps and advancing ages", async ({
		page,
		harness,
	}, testInfo) => {
		test.setTimeout(120_000);
		const sessionId = await (await harness.connect()).createSession();
		const snapshots = observeTasks(page, sessionId);
		const report = evidence(page, testInfo);
		const app = new AppPage(page);
		const replayer = harness.claudeReplayer;
		if (!replayer) throw new Error("no Claude replayer");
		try {
			await app.goto(`${harness.baseUrl}/s/${sessionId}?p=process-test`);
			await app.sendMessage("Launch the background work");
			await replayer.held();
			await expect.poll(() => snapshots.tasks.length).toBe(4);
			await expect(
				page.getByRole("button", { name: /^4 background tasks(:|$)/ }),
			).toBeVisible();
			await page
				.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
				.click();
			await report.record("original", snapshots.tasks);
			const originalTasks = snapshots.tasks;
			const original = snapshots.tasks.map(({ key, openedAt }) => ({
				key,
				openedAt,
			}));
			// A browser clock an hour ahead must not change an age: the page reads
			// the server's clock (ADR-0018).
			await page.clock.install({ time: Date.now() + 3_600_000 });
			snapshots.clear();
			await page.reload();
			await expect.poll(() => snapshots.tasks.length).toBe(4);
			await page
				.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
				.click();
			await report.record("restored", snapshots.tasks);
			expect(
				snapshots.tasks.map(({ key, openedAt }) => ({ key, openedAt })),
			).toEqual(original);
			for (const task of originalTasks) {
				const age = page
					.getByTestId("background-tasks-panel")
					.getByTestId("background-task")
					.filter({
						has: page
							.getByTestId("background-task-description")
							.filter({ hasText: task.description }),
					})
					.getByTestId("background-task-age");
				const matchesServerAge = async () => {
					const shown = await age.textContent();
					const seconds = (Date.now() - task.openedAt) / 1000;
					// The page redraws once a second, so it may trail by a tick.
					return [seconds, seconds - 1, seconds - 2].some(
						(value) =>
							shown ===
							(value < 60
								? `${Math.floor(value)}s`
								: `${Math.floor(value / 60)}m`),
					);
				};
				await expect.poll(matchesServerAge).toBe(true);
				const before = (await age.textContent()) ?? "";
				await expect(age).not.toHaveText(before, { timeout: 61_000 });
				await expect.poll(matchesServerAge).toBe(true);
			}
		} finally {
			replayer.release();
			await report.write();
		}
	});
});

for (const transcriptOnlySubagents of [false, true]) {
	test.describe(`Claude task detail via ${transcriptOnlySubagents ? "transcript feeds" : "SDK frames"}`, () => {
		test.use({
			harnessOptions: {
				claudeReplay: {
					turns: [TRACE],
					tracesDir,
					plan: {
						holdAfterResult: true,
						holdBefore: { turn: 1, message: 104 + sparseFrames.length },
						transcriptOnlySubagents,
					},
					subagentReads: true,
				},
			},
		});
		test("retains usable commands and agent types through sparse observations, later turns and reload", async ({
			page,
			harness,
		}, testInfo) => {
			test.setTimeout(120_000);
			await page.setViewportSize({ width: 393, height: 852 });
			const sessionId = await (await harness.connect()).createSession();
			const snapshots = observeTasks(page, sessionId);
			const report = evidence(page, testInfo);
			const app = new AppPage(page);
			const replayer = harness.claudeReplayer;
			if (!replayer) throw new Error("no Claude replayer");
			try {
				await app.goto(`${harness.baseUrl}/s/${sessionId}?p=process-test`);
				await app.sendMessage("Launch the background work");
				await replayer.held();
				await expect.poll(() => snapshots.tasks.length).toBe(5);
				await page
					.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
					.click();
				const panel = page.getByTestId("background-tasks-panel");
				const row = (description: string) =>
					panel.getByTestId("background-task").filter({
						has: page
							.getByTestId("background-task-description")
							.filter({ hasText: description }),
					});
				await expect(
					row("Sleep 40 seconds then print done marker"),
				).toHaveCount(1);
				await expect(
					row("Sleep 40 seconds then print done marker").getByTestId(
						"background-task-detail",
					),
				).toHaveText("sleep 40; echo top-shell-done");
				for (const name of ["agent A", "agent B"])
					await expect(
						row(name).getByTestId("background-task-detail"),
					).toHaveText("general-purpose");
				await expect(
					row("Sleep 15 seconds then print a marker").getByTestId(
						"background-task-detail",
					),
				).toHaveText("sleep 15; echo nested-shell-done");
				await expect(
					row("Unjoinable workflow").getByTestId("background-task-kind"),
				).toHaveText("workflow");
				await expect(
					row("Unjoinable workflow").getByTestId("background-task-detail"),
				).toHaveCount(0);
				await report.record("parent-result", snapshots.tasks);
				await page
					.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
					.click();
				replayer.release();
				await replayer.held();
				await expect.poll(() => snapshots.tasks.length).toBe(6);
				await page
					.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
					.click();
				await expect(
					row("Sleep 40 seconds then print done marker").getByTestId(
						"background-task-detail",
					),
				).toHaveText("sleep 40; echo top-shell-done");
				await expect(
					row("agent A").getByTestId("background-task-detail"),
				).toHaveText("general-purpose");
				const detail = row(
					"wait for nested-shell-done in background task output",
				).getByTestId("background-task-detail");
				await expect(detail).toHaveAttribute("title", LONG_COMMAND);
				await expect(detail).toHaveText(LONG_COMMAND);
				await expect(detail.locator("script")).toHaveCount(0);
				const layout = await detail.evaluate((node) => ({
					width: node.clientWidth,
					fullWidth: node.scrollWidth,
					whiteSpace: getComputedStyle(node).whiteSpace,
					textOverflow: getComputedStyle(node).textOverflow,
				}));
				expect(layout.whiteSpace).toBe("nowrap");
				expect(layout.textOverflow).toBe("ellipsis");
				expect(layout.fullWidth).toBeGreaterThan(layout.width);
				// A child run starts after its task is listed; it links the agent's session and shells.
				await expect
					.poll(() =>
						snapshots.tasks
							.filter((task) => !task.childSessionId && !task.parent)
							.map((task) => task.description)
							.sort(),
					)
					.toEqual([
						"Sleep 40 seconds then print done marker",
						"Unjoinable workflow",
					]);
				await report.record("sparse-observations-later-turn", snapshots.tasks);
				const original = snapshots.tasks;
				snapshots.clear();
				await page.reload();
				await expect.poll(() => snapshots.tasks.length).toBe(6);
				await page
					.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
					.click();
				expect(snapshots.tasks).toEqual(original);
				await expect(detail).toHaveAttribute("title", LONG_COMMAND);
				await report.record("restored-details", snapshots.tasks);
				await page.setViewportSize({ width: 1440, height: 900 });
				// The phone sheet glides out while the desktop panel mounts, so
				// both panels exist until the sheet's dialog is gone.
				await expect(
					page.getByRole("dialog", { name: "Background tasks" }),
				).toHaveCount(0);
				await expect(panel).toHaveCount(1);
				if (!(await panel.isVisible()))
					await page
						.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
						.click();
				await panel.getByRole("button", { name: "Open agent A" }).click();
				const drawer = page.getByTestId("task-drawer");
				await expect(drawer).toBeVisible();
				await expect(page.getByTestId("task-drawer-selected")).toContainText(
					"agent A",
				);
				await expect(
					drawer.getByTestId("background-task-detail").filter({
						hasText: "router-check",
					}),
				).toHaveAttribute("title", LONG_COMMAND);
				await report.record("task-drawer-details", snapshots.tasks);
			} finally {
				replayer.release();
				// On an early assertion failure the second hold may not be reached yet.
				replayer.release();
				await report.write();
			}
		});
	});
}

test.describe("Claude ended stream task liveness", () => {
	test.use({
		harnessOptions: {
			claudeReplay: {
				turns: [TRACE],
				tracesDir: endedTracesDir,
				plan: {
					holdAfterResult: true,
					transcriptOnlySubagents: true,
					endAfterTrace: true,
					holdSubagentReadAfter: {
						turn: 1,
						// task_updated completes A before the following task_notification.
						// Its completion schedules the sole final transcript read.
						message: 113,
						agentId: "ab898d312e2e126b5",
					},
				},
				subagentReads: true,
			},
		},
	});
	test("a delayed final transcript persists history without reviving ended tasks", async ({
		page,
		harness,
	}, testInfo) => {
		test.setTimeout(120_000);
		const sessionId = await (await harness.connect()).createSession();
		const snapshots = observeTasks(page, sessionId);
		const report = evidence(page, testInfo);
		const app = new AppPage(page);
		const replayer = harness.claudeReplayer;
		if (!replayer) throw new Error("no Claude replayer");
		try {
			await app.goto(`${harness.baseUrl}/s/${sessionId}?p=process-test`);
			await app.sendMessage("Launch the background work");
			await replayer.held();
			await expect.poll(() => snapshots.tasks.length).toBe(4);
			await page
				.getByRole("button", { name: /^\d+ background tasks?(:|$)/ })
				.click();
			await expect(
				page.getByRole("button", { name: /^4 background tasks(:|$)/ }),
			).toBeVisible();
			await report.record("live-before-stream-end", snapshots.tasks);
			// An agent's session joins its task once its child run starts, after the task is listed.
			const childOf = (description: string) =>
				snapshots.tasks.find((task) => task.description === description)
					?.childSessionId;
			await expect
				.poll(() => [childOf("agent A"), childOf("agent B")])
				.toEqual([expect.any(String), expect.any(String)]);
			const childId = childOf("agent A");
			const siblingId = childOf("agent B");
			if (!childId || !siblingId)
				throw new Error("agents have no child sessions");
			const siblingStatus = () => {
				const db = new DatabaseSync(harness.daemonStorePath(), {
					readOnly: true,
				});
				try {
					return db.prepare(RUN_STATUS_OF_SESSION).get(siblingId)?.["status"];
				} finally {
					db.close();
				}
			};
			// A child's run opens after its task is listed.
			await expect.poll(siblingStatus).toBe("busy");
			// Live polls may already have persisted agent A's prompt, which ends in
			// "A done." too; only the final transcript carries the reply itself.
			const finalHistoryCount = () => {
				const db = new DatabaseSync(harness.daemonStorePath(), {
					readOnly: true,
				});
				try {
					return Number(
						db
							.prepare(
								// The launch prompt also contains "A done."; only the final
								// assistant text is exactly this captured response.
								"SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND type = 'text.delta' AND json_extract(data, '$.text') = ?",
							)
							.get(childId, "A done.")?.["n"],
					);
				} finally {
					db.close();
				}
			};
			snapshots.clear();
			replayer.release();
			await replayer.held();
			// Agent B has no completion in this cut trace. Its persisted idle state
			// proves stream teardown ran while agent A's final read is still held.
			await expect.poll(siblingStatus).toBe("idle");
			expect(finalHistoryCount()).toBe(0);
			await report.record("stream-ended-final-read-held", snapshots.tasks, {
				childSessionId: childId,
				siblingSessionId: siblingId,
				siblingStatus: siblingStatus(),
				finalHistoryCount: finalHistoryCount(),
			});
			replayer.release();
			await expect.poll(finalHistoryCount).toBeGreaterThan(0);
			// Subscribe again after final history arrives, proving the restored
			// session snapshot also stays empty once the delayed callback runs.
			snapshots.clear();
			await page.reload();
			await page.locator("#layout").waitFor({ state: "attached" });
			await page.locator("#connect-overlay").waitFor({ state: "hidden" });
			await report.record("final-history-restored", snapshots.tasks, {
				childSessionId: childId,
				finalHistoryCount: finalHistoryCount(),
			});
			await expect(page.getByTestId("background-tasks-row")).toHaveCount(0);
			await expect(
				page.getByRole("button", { name: /^\d+ background tasks?(:|$)/ }),
			).toHaveCount(0);
			expect(snapshots.tasks).toEqual([]);
		} finally {
			replayer.release();
			replayer.release();
			await report.write();
		}
	});
});
