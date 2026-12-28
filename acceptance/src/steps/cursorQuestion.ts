import { expect } from "@playwright/test";
import type { Approval } from "../../../src/lib/shared-types.js";
import type { StepHandler } from "../runtime.js";
import { requireDaemonControl, requireRpcControl } from "./shared.js";

const sessionId = "sess-first-send";
const toolId = "cursor-question";
const toolUseId = "cursor-question-call";

export const cursorQuestionHandlers: StepHandler[] = [
	{
		name: "prepare Cursor question daemon",
		match: /^the Cursor question daemon is ready$/,
		run: ({ world }) => {
			requireRpcControl(world.page).setStubs({
				AnswerQuestion: () => ({ ok: true }),
			});
		},
	},
	{
		name: "ask Cursor question in the parent session",
		match: /^the Cursor daemon asks a question headed (.+)$/,
		run: async ({ world, match }) => {
			const approval = {
				_tag: "question",
				sessionId,
				toolId,
				toolUseId,
				providerId: "cursor",
				questions: [
					{
						question: "Which database should I use?",
						header: match[1] ?? "",
						options: [
							{ label: "PostgreSQL", description: "Relational database" },
							{ label: "MongoDB", description: "Document database" },
						],
						multiSelect: false,
						custom: true,
					},
				],
			} satisfies Approval;
			await requireDaemonControl(world.page).sendMessages([
				{
					type: "tool_start",
					sessionId,
					id: toolUseId,
					name: "AskUserQuestion",
				},
				{
					type: "tool_executing",
					sessionId,
					id: toolUseId,
					name: "AskUserQuestion",
					input: {
						tool: "AskUserQuestion",
						questions: approval.questions.map((question) => ({
							...question,
							header: "Database",
						})),
					},
				},
			]);
			requireRpcControl(world.page).sendChunk("SubscribeApprovals", [
				{ _tag: "upsert", sequence: 1, item: approval },
			]);
		},
	},
	{
		name: "assert the Cursor question docks above the composer",
		match: /^the Cursor question docks with header (.+)$/,
		run: async ({ world, match }) => {
			// The Turn stays folded: the dock, not a card in the log, asks.
			const dock = world.page.getByTestId("question-dock");
			await expect(dock).toHaveCount(1);
			await expect(world.page.locator(".question-card")).toHaveCount(0);
			await expect(dock.getByTestId("question-dock-asker")).toHaveText(
				"Cursor asks",
			);
			await expect(dock.getByTestId("question-dock-header")).toHaveText(
				match[1] ?? "",
			);
			await expect(
				dock.getByRole("radiogroup", { name: "Which database should I use?" }),
			).toBeVisible();
			await expect(dock.getByRole("radio")).toHaveCount(2);
			await expect(world.page.locator("#input")).toHaveCount(0);
			const answer = world.page.locator("#answer-input");
			await expect(answer).toHaveAttribute(
				"placeholder",
				"Type your own answer…",
			);
			await expect(answer).toBeFocused();
			await expect(world.page.getByTestId("answer-primary")).toHaveText(
				"Answer",
			);
			await expect(world.page.getByTestId("answer-primary")).toBeDisabled();
		},
	},
	{
		name: "check Cursor question fits the viewport",
		match: /^the Cursor question prompt fits the viewport$/,
		run: async ({ world }) => {
			const area = world.page.locator("#input-area");
			const bounds = await area.boundingBox();
			const viewport = world.page.viewportSize();
			if (!bounds || !viewport)
				throw new Error("Cursor question has no bounds");
			expect(bounds.x).toBeGreaterThanOrEqual(0);
			expect(bounds.y).toBeGreaterThanOrEqual(0);
			expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
			expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
		},
	},
	{
		name: "answer Cursor question with an option or custom text",
		match: /^I answer the Cursor question with (option|custom) (.+)$/,
		run: async ({ world, match }) => {
			if (match[1] === "custom") {
				await world.page.locator("#answer-input").fill(match[2] ?? "");
				await expect(world.page.getByTestId("answer-primary")).toBeEnabled();
				await world.page.locator("#answer-input").press("Enter");
			} else {
				await world.page
					.getByTestId("question-dock")
					.getByText(match[2] ?? "", { exact: true })
					.click();
				await world.page.getByTestId("answer-primary").click();
			}
		},
	},
	{
		name: "assert Cursor question answer RPC",
		match: /^the daemon receives the Cursor question answer (.+)$/,
		run: async ({ world, match }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "AnswerQuestion",
			);
			expect(request.payload["sessionId"]).toBe(sessionId);
			expect(request.payload["toolId"]).toBe(toolId);
			expect(request.payload["answers"]).toEqual({ "0": match[1] });
		},
	},
	{
		name: "assert answered Cursor question leaves the pending form",
		match: /^the Cursor question is cleared after answering$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("question-dock")).toHaveCount(0);
			await expect(world.page.locator("#input")).toBeVisible();
			// The result arrived once the Answer message shows.
			await expect(
				world.page.locator("#messages [data-answer-for]"),
			).toHaveCount(1);
		},
	},
	{
		name: "continue Cursor turn after question answer",
		match: /^the Cursor daemon continues after the answer (.+)$/,
		run: async ({ world, match }) => {
			requireRpcControl(world.page).sendChunk("SubscribeApprovals", [
				{ _tag: "remove", id: toolId, sequence: 2 },
			]);
			await requireDaemonControl(world.page).sendMessages([
				{
					type: "tool_result",
					sessionId,
					id: toolUseId,
					content: JSON.stringify({ "0": match[1] }),
					is_error: false,
				},
				{
					type: "delta",
					sessionId,
					messageId: "cursor-turn-assistant",
					text: `Using ${match[1]}.`,
				},
			]);
		},
	},
];
