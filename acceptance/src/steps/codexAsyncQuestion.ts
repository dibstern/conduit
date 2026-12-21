import { expect, type Page } from "@playwright/test";
import type { Approval } from "../../../src/lib/shared-types.js";
import type { StepHandler } from "../runtime.js";
import { nextSequence } from "./questionDock.js";
import {
	mockInstances,
	requireDaemonControl,
	requireRpcControl,
	sentInput,
	setSessionRowStatus,
} from "./shared.js";

const sessionId = "sess-first-send";
const toolId = "codex-async-question";
const toolUseId = "codex-async-question-call";
const blockingToolId = "codex-blocking-question";
const title = "Which database should I use?";
const questions = [
	{
		question: title,
		header: "",
		options: [{ label: "PostgreSQL" }, { label: "SQLite" }],
		multiSelect: false,
		custom: true,
	},
];

const dock = (page: Page) => page.getByTestId("question-dock");

export const codexAsyncQuestionHandlers: StepHandler[] = [
	{
		name: "prepare Codex async question daemon",
		match: /^the Codex async question daemon is ready$/,
		run: ({ world }) => {
			const rpc = requireRpcControl(world.page);
			const daemon = requireDaemonControl(world.page);
			const instances = [
				...(mockInstances.get(world.page) ?? []),
				{
					id: "codex-work",
					name: "Codex work",
					driver: "codex",
					isDefault: true,
					usageEligible: false,
					available: true,
					port: 0,
					managed: false,
					status: "healthy",
					restartCount: 0,
					createdAt: 1,
				},
			];
			mockInstances.set(world.page, instances);
			rpc.setDaemonList("SubscribeInstances", { instances });
			rpc.setProjectSetting({
				_tag: "providerModels",
				accountId: "codex-work",
				providers: [
					{
						id: "codex",
						name: "Codex",
						configured: true,
						models: [{ id: "gpt-5.5", name: "GPT-5.5", provider: "codex" }],
					},
				],
			});
			const getModels = rpc.stubs.GetModels ?? rpc.catalogStubs().GetModels;
			const getAgents = rpc.stubs.GetAgents ?? rpc.catalogStubs().GetAgents;
			rpc.setStubs({
				GetModels: (payload) =>
					payload.instanceId === "codex-work" ||
					("sessionId" in payload && payload.sessionId === sessionId)
						? {
								projectSlug: "myapp",
								instanceId: "codex-work",
								providers: [],
								active: { provider: "codex", model: "gpt-5.5" },
							}
						: getModels(payload),
				GetAgents: (payload) =>
					payload.instanceId === "codex-work" ||
					("sessionId" in payload && payload.sessionId === sessionId)
						? {
								projectSlug: "myapp",
								instanceId: "codex-work",
								providerScope: { id: "codex", name: "Codex" },
								agents: [],
							}
						: getAgents(payload),
				AnswerQuestion: ({ toolId: answered, answers }) => {
					rpc.sendChunk("SubscribeApprovals", [
						{
							_tag: "remove",
							id: answered,
							sequence: nextSequence(world.page),
						},
					]);
					if (answered !== toolId) return { ok: true };
					// Mirror the daemon's normal user-message echo after AnswerQuestion.
					// Daemon integration tests verify the actual steer/start handoff.
					const text = `${title}\n${answers["0"]}`;
					daemon.sendMessage({
						type: "tool_result",
						sessionId,
						id: toolUseId,
						content: text,
						is_error: false,
					});
					daemon.sendMessage({
						type: "user_message",
						sessionId,
						messageId: "codex-async-answer",
						text,
					});
					return { ok: true };
				},
				RejectQuestion: () => {
					rpc.sendChunk("SubscribeApprovals", [
						{ _tag: "remove", id: toolId, sequence: nextSequence(world.page) },
					]);
					daemon.sendMessage({
						type: "tool_result",
						sessionId,
						id: toolUseId,
						content: "null",
						is_error: false,
					});
					return { ok: true };
				},
			});
		},
	},
	{
		name: "ask a Codex async question during the sent turn",
		match: /^the Codex daemon asks an async question$/,
		run: async ({ world }) => {
			const rpc = requireRpcControl(world.page);
			const created = await rpc.waitForRequest(
				(candidate) => candidate.tag === "CreateSession",
			);
			expect(created.payload["instanceId"]).toBe("codex-work");
			const input = sentInput(created);
			setSessionRowStatus(world.page, sessionId, "busy", {
				attention: "working",
				pendingQuestionCount: 0,
			});
			await requireDaemonControl(world.page).sendMessages([
				{
					type: "user_message",
					sessionId,
					messageId: "codex-async-user",
					text: input?.["text"],
					inputId: input?.["inputId"],
				},
				{
					type: "delta",
					sessionId,
					messageId: "codex-async-agent",
					text: "I will keep investigating while you decide.",
				},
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
					input: { delivery: "async", questions },
				},
				{
					type: "tool_result",
					sessionId,
					id: toolUseId,
					content: "null",
					is_error: false,
				},
			]);
			rpc.sendChunk("SubscribeApprovals", [
				{
					_tag: "upsert",
					sequence: nextSequence(world.page),
					item: {
						_tag: "question",
						sessionId,
						toolId,
						toolUseId,
						providerId: "codex",
						delivery: "async",
						questions,
					} satisfies Approval,
				},
			]);
		},
	},
	{
		name: "ask a blocking Codex question beside the async one",
		match: /^the Codex daemon asks a blocking question too$/,
		run: ({ world }) => {
			requireRpcControl(world.page).sendChunk("SubscribeApprovals", [
				{
					_tag: "upsert",
					sequence: nextSequence(world.page),
					item: {
						_tag: "question",
						sessionId,
						toolId: blockingToolId,
						toolUseId: `${blockingToolId}-call`,
						providerId: "codex",
						questions: [
							{
								question: "Should I deploy now?",
								header: "deploy",
								options: [{ label: "Yes" }, { label: "No" }],
								multiSelect: false,
								custom: true,
							},
						],
					} satisfies Approval,
				},
			]);
		},
	},
	{
		name: "finish the Codex turn",
		match: /^the Codex daemon completes the turn$/,
		run: ({ world }) => {
			requireDaemonControl(world.page).sendMessage({
				type: "done",
				sessionId,
				messageId: "codex-async-agent",
				code: 0,
			});
			setSessionRowStatus(world.page, sessionId, "idle", {
				attention: "idle",
				pendingQuestionCount: 0,
			});
		},
	},
	{
		name: "assert the strip's chips",
		match: /^the strip offers (.+) as chips$/,
		run: async ({ world, match }) => {
			const labels = match[1] === "none" ? [] : (match[1] ?? "").split(", ");
			await expect(
				dock(world.page).getByTestId("question-strip-chip"),
			).toHaveText(labels);
			await expect(
				dock(world.page).getByRole("button", { name: "Expand question" }),
			).toBeVisible();
			await expect(
				dock(world.page).getByRole("button", { name: "Dismiss question" }),
			).toBeVisible();
			await expect(
				dock(world.page).getByRole("button", { name: "Skip" }),
			).toHaveCount(0);
		},
	},
	{
		name: "assert a normal message sends beside the strip",
		match: /^(.+) is sent as a normal message$/,
		run: async ({ world, match }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => sentInput(candidate)?.["text"] === match[1],
			);
			expect(request.tag).toBe("input.submit");
			expect(
				requireRpcControl(world.page)
					.getRequests()
					.filter((candidate) => candidate.tag === "AnswerQuestion"),
			).toHaveLength(0);
		},
	},
	{
		name: "pick a chip on the strip",
		match: /^I pick (.+) on the strip$/,
		run: async ({ world, match }) => {
			await dock(world.page)
				.getByTestId("question-strip-chip")
				.filter({ hasText: match[1] ?? "" })
				.click();
		},
	},
	{
		name: "expand the strip",
		match: /^I expand the strip by its (question text|chevron)$/,
		run: async ({ world, match }) => {
			await (match[1] === "chevron"
				? dock(world.page).getByRole("button", { name: "Expand question" })
				: dock(world.page).getByTestId("question-strip-question")
			).click();
		},
	},
	{
		name: "assert the expanded async dock",
		match:
			/^the strip expands in Answer mode with (.+?) picked( over the parked draft)?$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await expect(dock(page)).toHaveAttribute("data-form", "expanded");
			await expect(page.getByTestId("question-dock-asker")).toHaveText(
				"Codex asks",
			);
			await expect(page.getByTestId("question-dock-question")).toHaveText(
				title,
			);
			const checked = dock(page).getByRole("radio", { checked: true });
			const picked = match[1] ?? "nothing";
			if (picked === "nothing") await expect(checked).toHaveCount(0);
			else
				await expect(
					dock(page).getByRole("radio", { name: picked, checked: true }),
				).toHaveCount(1);
			await expect(
				dock(page).getByRole("button", { name: "Collapse question" }),
			).toBeVisible();
			await expect(
				dock(page).getByRole("button", { name: "Dismiss question" }),
			).toBeVisible();
			await expect(
				dock(page).getByRole("button", { name: "Skip" }),
			).toHaveCount(0);
			await expect(page.locator("#answer-input")).toBeFocused();
			await expect(page.locator("#input")).toHaveCount(0);
			await expect(page.getByTestId("answer-parked-hint")).toHaveCount(
				match[2] ? 1 : 0,
			);
			// Nothing answers until the reader presses Answer.
			expect(
				requireRpcControl(page)
					.getRequests()
					.filter((candidate) => candidate.tag === "AnswerQuestion"),
			).toHaveLength(0);
		},
	},
	{
		name: "assert the Codex async answer",
		match: /^the Codex async answer is sent as (.+)$/,
		run: async ({ world, match }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "AnswerQuestion",
			);
			expect(request.payload["toolId"]).toBe(toolId);
			expect(request.payload["answers"]).toEqual({ "0": match[1] });
			await expect(
				world.page.locator("#messages .msg-user").last(),
			).toContainText(`${title}\n${match[1]}`);
		},
	},
	{
		name: "assert the Answer box keeps its text",
		match: /^the Answer box holds (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.locator("#answer-input")).toHaveValue(
				match[1] ?? "",
			);
		},
	},
	{
		name: "dismiss the Codex question",
		match: /^I dismiss the Codex question from the (strip|expanded dock)$/,
		run: async ({ world, match }) => {
			if (match[1] === "expanded dock")
				await dock(world.page)
					.getByRole("button", { name: "Expand question" })
					.click();
			await expect(dock(world.page)).toHaveAttribute(
				"data-form",
				match[1] === "strip" ? "strip" : "expanded",
			);
			await dock(world.page)
				.getByRole("button", { name: "Dismiss question" })
				.click();
		},
	},
	{
		name: "assert Codex async dismissal sends nothing",
		match: /^the Codex async question is dismissed without a message$/,
		run: async ({ world }) => {
			const rpc = requireRpcControl(world.page);
			const request = await rpc.waitForRequest(
				(candidate) => candidate.tag === "RejectQuestion",
			);
			expect(request.payload["toolId"]).toBe(toolId);
			expect(
				rpc
					.getRequests()
					.filter((candidate) => candidate.tag === "AnswerQuestion"),
			).toHaveLength(0);
			expect(rpc.getRequests().filter(sentInput)).toHaveLength(1);
			await expect(world.page.locator("#messages .msg-user")).toHaveCount(1);
		},
	},
	{
		name: "assert no question remains to answer",
		match: /^no strip or question card remains$/,
		run: async ({ world }) => {
			await expect(dock(world.page)).toHaveCount(0);
			await expect(world.page.locator(".question-card")).toHaveCount(0);
			await expect(world.page.locator("#input")).toBeVisible();
		},
	},
	{
		name: "assert the blocking question docks first",
		match: /^the blocking question docks in Answer mode with (\d+) more$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await expect(dock(page)).toHaveAttribute("data-form", "expanded");
			await expect(page.getByTestId("question-dock-question")).toHaveText(
				"Should I deploy now?",
			);
			await expect(page.getByTestId("question-dock-more")).toHaveText(
				`+${match[1]} more`,
			);
			await expect(
				dock(page).getByRole("button", { name: "Dismiss question" }),
			).toHaveCount(0);
			await expect(page.locator("#answer-input")).toBeVisible();
		},
	},
	{
		name: "assert the blocking answer",
		match: /^the blocking answer is sent as (.+)$/,
		run: async ({ world, match }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "AnswerQuestion",
			);
			expect(request.payload["toolId"]).toBe(blockingToolId);
			expect(request.payload["answers"]).toEqual({ "0": match[1] });
		},
	},
];
