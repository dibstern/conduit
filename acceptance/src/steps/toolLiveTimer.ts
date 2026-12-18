import { expect, type Page } from "@playwright/test";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import { sessionIdOf } from "./launchingRows.js";
import {
	requireDaemonControl,
	requireRpcControl,
	setSessionRowStatus,
} from "./shared.js";

/** The running step, as the server sends its tool row: a start, a last
 *  progress once it has printed, and an end once it has ended. A subagent's
 *  row names its child's latest search; its progress is its family's latest,
 *  which the child's writing also advances. A subagent row that names its
 *  child session lets the browser find asks held in its family. */
type Step = {
	command: string;
	start: number;
	progress?: number;
	end?: number;
	childSearch?: { pattern: string; start: number };
	childSession?: string;
};

const steps = new WeakMap<Page, Step>();

/** The permission ask holding the running step, by its approvals-feed id. */
const askId = "live-timer-ask";

const rowOf = (page: Page, command: string) =>
	page
		.locator("#messages .tool-item[data-tool-id='call-live-timer']")
		.filter({ hasText: command });

function sendTurn(page: Page, step: Step): void {
	steps.set(page, step);
	const asked = step.start - 2000;
	requireDaemonControl(page).sendMessage({
		type: "mock_transcript_snapshot",
		sessionId: sessionIdOf(page),
		history: {
			hasMore: false,
			messages: [
				{
					id: "msg-live-timer-user",
					role: "user",
					time: { created: asked },
					parts: [
						{ id: "part-live-timer-user", type: "text", text: "Run the suite" },
					],
				},
				{
					id: "msg-live-timer-agent",
					role: "assistant",
					parentID: "msg-live-timer-user",
					time: { created: asked + 1000 },
					parts: [
						{
							id: "part-live-timer-say",
							type: "text",
							text: "Running the full suite now.",
							time: { start: asked + 1000, end: asked + 1500 },
						},
						{
							id: "part-live-timer",
							type: "tool",
							tool: step.childSearch === undefined ? "Bash" : "Task",
							callID: "call-live-timer",
							state: {
								...(step.end === undefined
									? { status: "running" }
									: { status: "completed", output: "ok" }),
								...(step.childSession !== undefined && {
									metadata: { childSessionId: step.childSession },
								}),
								input:
									step.childSearch === undefined
										? {
												tool: "Bash",
												command: step.command,
												description: step.command,
											}
										: {
												tool: "Task",
												description: step.command,
												prompt: step.command,
												subagentType: "Explore",
											},
							},
							...(step.childSearch !== undefined && {
								latestStep: {
									tool: "Grep",
									input: {
										_tag: "whole",
										value: {
											tool: "Grep",
											pattern: step.childSearch.pattern,
											path: "src/lib",
										},
									},
									start: step.childSearch.start,
								},
							}),
							time: {
								start: step.start,
								...(step.progress === undefined
									? {}
									: { progress: step.progress }),
								...(step.end === undefined ? {} : { end: step.end }),
							},
						},
					],
				},
			],
		},
	});
}

export const toolLiveTimerHandlers: StepHandler[] = [
	{
		name: "pause the page's clock",
		match: /^the page's clock is paused$/,
		run: async ({ world }) => {
			await world.page.clock.install({ time: PINNED_CLOCK_MS });
			await world.page.clock.pauseAt(PINNED_CLOCK_MS + 1_000);
		},
	},
	{
		name: "seed a live turn with one running step",
		match:
			/^the live turn's "(.+)" step started (\d+) seconds ago and last printed (\d+) seconds ago$/,
		run: async ({ world, match }) => {
			const now = await world.page.evaluate(() => Date.now());
			const started = Number(match[2]);
			const printed = Number(match[3]);
			setSessionRowStatus(world.page, sessionIdOf(world.page), "busy");
			sendTurn(world.page, {
				command: match[1] ?? "",
				start: now - started * 1000,
				// A step that never printed has no progress: it is quiet since its start.
				...(printed < started ? { progress: now - printed * 1000 } : {}),
			});
			await expect(
				world.page.locator("#messages .turn-activity-toggle").first(),
			).toBeVisible();
		},
	},
	{
		name: "seed a live turn with one running subagent",
		match:
			/^the live turn's "(.+)" subagent started (\d+) seconds ago, its child began searching "(.+)" (\d+) seconds ago, and the child last wrote (\d+) seconds ago$/,
		run: async ({ world, match }) => {
			const now = await world.page.evaluate(() => Date.now());
			setSessionRowStatus(world.page, sessionIdOf(world.page), "busy");
			sendTurn(world.page, {
				command: match[1] ?? "",
				start: now - Number(match[2]) * 1000,
				progress: now - Number(match[5]) * 1000,
				childSearch: {
					pattern: match[3] ?? "",
					start: now - Number(match[4]) * 1000,
				},
			});
			await expect(
				world.page.locator("#messages .turn-activity-toggle").first(),
			).toBeVisible();
		},
	},
	{
		name: "hold the running step on a permission ask",
		match: /^the "(.+)" step is waiting on a permission ask$/,
		run: async ({ world, match }) => {
			const rpc = requireRpcControl(world.page);
			await expect.poll(() => rpc.hasStream("SubscribeApprovals")).toBe(true);
			rpc.sendChunk("SubscribeApprovals", [
				{
					_tag: "upsert",
					sequence: 1,
					item: {
						_tag: "permission",
						sessionId: sessionIdOf(world.page),
						requestId: askId,
						toolUseId: "call-live-timer",
						toolName: "Bash",
						toolInput: { command: match[1] ?? "" },
					},
				},
			]);
		},
	},
	{
		name: "hold a running subagent's family on a permission ask",
		match:
			/^the "(.+)" subagent's (child|grandchild) is waiting on a permission ask$/,
		run: async ({ world, match }) => {
			const step = steps.get(world.page);
			if (!step) throw new Error("No running subagent was seeded");
			const parentId = sessionIdOf(world.page);
			const childId = "ses-live-timer-child";
			const grandchildId = "ses-live-timer-grandchild";
			const rpc = requireRpcControl(world.page);
			const parent = rpc.shellRows?.find(
				(row) => (row as { id?: string }).id === parentId,
			);
			rpc.setFamilyRows([
				{ ...(parent as object | undefined), id: parentId },
				{
					id: childId,
					parentID: parentId,
					title: step.command,
					status: "busy",
				},
				{
					id: grandchildId,
					parentID: childId,
					title: "Read the guards",
					status: "busy",
				},
			]);
			sendTurn(world.page, { ...step, childSession: childId });
			await expect.poll(() => rpc.hasStream("SubscribeApprovals")).toBe(true);
			rpc.sendChunk("SubscribeApprovals", [
				{
					_tag: "upsert",
					sequence: 1,
					item: {
						_tag: "permission",
						sessionId: match[2] === "child" ? childId : grandchildId,
						requestId: askId,
						toolUseId: "call-live-timer-child-read",
						toolName: "Read",
						toolInput: { file_path: "src/lib/routes.ts" },
					},
				},
			]);
		},
	},
	{
		name: "answer the running step's permission ask",
		match: /^the "(.+)" step's permission ask is answered$/,
		run: ({ world }) => {
			requireRpcControl(world.page).sendChunk("SubscribeApprovals", [
				{ _tag: "remove", id: askId, sequence: 2 },
			]);
		},
	},
	{
		name: "assert a subagent's latest step",
		match: /^the "(.+)" subagent's latest step reads "(.+)"$/,
		run: async ({ world, match }) => {
			await expect(
				rowOf(world.page, match[1] ?? "").locator(".subagent-step"),
			).toHaveText(match[2] ?? "");
		},
	},
	{
		name: "advance the page's clock",
		match: /^(\d+) seconds? pass(?:es)?$/,
		run: async ({ world, match }) => {
			await world.page.clock.runFor(Number(match[1]) * 1000);
		},
	},
	{
		name: "end the running step",
		match: /^the "(.+)" step ends$/,
		run: async ({ world }) => {
			const step = steps.get(world.page);
			if (!step) throw new Error("No running step was seeded");
			sendTurn(world.page, {
				...step,
				end: await world.page.evaluate(() => Date.now()),
			});
		},
	},
	{
		name: "assert a step's time and quiet time",
		match:
			/^the (running|ended) "(.+)" step reads "(.+)" and (?:shows no quiet time|reads (amber )?quiet "(.+)"|(reads waiting))$/,
		run: async ({ world, match }) => {
			const row = rowOf(world.page, match[2] ?? "");
			await expect(row).toHaveAttribute(
				"data-tool-status",
				match[1] === "running" ? "running" : "completed",
			);
			await expect(row.locator(".activity-time")).toHaveText(match[3] ?? "");
			const waiting = row.locator(".tool-waiting");
			if (match[6]) await expect(waiting).toHaveText("waiting");
			else await expect(waiting).toHaveCount(0);
			const quiet = row.locator(".tool-quiet");
			if (match[5] === undefined) return await expect(quiet).toHaveCount(0);
			await expect(quiet).toHaveText(match[5]);
			if (match[4]) await expect(quiet).toHaveClass(/text-warning/);
			else await expect(quiet).not.toHaveClass(/text-warning/);
		},
	},
];
