// test/unit/provider/claude/claude-event-translator-edges.test.ts
// The translator's less travelled paths: degenerate SDK payloads, fallbacks
// and the no-op branches, each pinned through its public seam.

import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { ProviderRuntimeEvent } from "../../../../src/lib/contracts/providers/provider-runtime-event.js";
import { createTestLogger } from "../../../../src/lib/logger.js";
import {
	ClaudeEventTranslator,
	claudeTaskNotificationMetadata,
	claudeTaskUpdatedMetadata,
} from "../../../../src/lib/provider/claude/claude-event-translator.js";
import type {
	ClaudeSessionContext,
	SDKMessage,
	SDKSystemLike,
} from "../../../../src/lib/provider/claude/types.js";
import {
	makeRunnerTaskTable,
	type QueryTasks,
	type TaskFact,
} from "../../../../src/lib/provider/runner/runner-task-table.js";
import type { EventSink } from "../../../../src/lib/provider/types.js";
import {
	makeErrorResult,
	makeSuccessResult,
} from "../../../helpers/mock-sdk.js";
import { partialFake } from "../../../helpers/partial-fake.js";

/** A session's slice of a fresh task table, seeded with facts. */
function taskTable(
	facts: Iterable<readonly [string, TaskFact]> = [],
): QueryTasks {
	const tasks = makeRunnerTaskTable().session("sess-1");
	for (const [id, fact] of facts) tasks.facts.set(id, fact);
	return tasks;
}

function setup(overrides: Partial<ClaudeSessionContext> = {}) {
	const events: ProviderRuntimeEvent[] = [];
	const logger = createTestLogger();
	const warn = vi.fn();
	logger.warn = warn;
	const translator = new ClaudeEventTranslator({
		getSink: () =>
			partialFake<EventSink>({
				push: (event: ProviderRuntimeEvent) =>
					Effect.sync(() => {
						events.push(event);
					}),
			}),
		logger,
	});
	const ctx = partialFake<ClaudeSessionContext>({
		sessionId: "sess-1",
		inFlightTools: new Map(),
		...overrides,
	});
	const send = (
		message: unknown,
		receivedAt?: number,
		terminalRunIds?: readonly string[],
	) =>
		Effect.runPromise(
			translator.translate(
				ctx,
				message as SDKMessage,
				receivedAt,
				terminalRunIds,
			),
		);
	const stream = (event: Record<string, unknown>) =>
		send({ type: "stream_event", event, session_id: "sdk-sess" });
	const dataOf = (type: string) =>
		events
			.filter((event) => event.type === type)
			.map((event) => event.data as unknown as Record<string, unknown>);
	return { events, ctx, translator, send, stream, dataOf, warn };
}

const system = (fields: Record<string, unknown>) => ({
	type: "system",
	uuid: "00000000-0000-0000-0000-000000000009",
	session_id: "sdk-sess",
	...fields,
});

const toolUse = (index: number, block: Record<string, unknown>) => ({
	type: "content_block_start",
	index,
	content_block: { type: "tool_use", input: {}, ...block },
});

const toolResults = (
	content: unknown,
	extra: Record<string, unknown> = {},
) => ({
	type: "user",
	message: { role: "user", content },
	parent_tool_use_id: null,
	session_id: "sdk-sess",
	...extra,
});

describe("ClaudeEventTranslator edges", () => {
	it("titles a streamed tool by what it does, defaulting a nameless, idless block", async () => {
		const { ctx, stream, events } = setup();
		const names = [
			"Bash",
			"Read",
			"Grep",
			"WebSearch",
			"NotebookEdit",
			"mcp__srv__do",
			"Skill",
		];
		for (const [index, name] of names.entries())
			await stream(toolUse(index, { id: `t-${index}`, name }));
		await stream({
			type: "content_block_start",
			index: 9,
			content_block: { type: "tool_use", input: ["not", "an", "object"] },
		});

		expect(
			names.map((_, index) => ctx.inFlightTools.get(index)?.title),
		).toEqual([
			"Command run",
			"File read",
			"File read",
			// "websearch" holds "search", so it reads as a file read.
			"File read",
			"File change",
			"MCP tool call",
			"Tool call",
		]);
		const nameless = ctx.inFlightTools.get(9);
		expect(nameless).toMatchObject({
			toolName: "unknown",
			title: "Tool call",
			input: {},
			pendingStart: true,
		});
		expect(nameless?.itemId).toMatch(/^[0-9a-f-]{36}$/);
		expect(events).toEqual([]);
	});

	it("ignores stream events and blocks it has no mapping for", async () => {
		const { ctx, stream, events } = setup();
		await stream({
			type: "content_block_start",
			index: 0,
			content_block: { type: "redacted_thinking", data: "x" },
		});
		await stream({ type: "content_block_stop", index: 0 });
		await stream({
			type: "content_block_delta",
			index: 0,
			delta: { type: "signature_delta", signature: "s" },
		});
		await stream({
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: "{}" },
		});
		await stream({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "" },
		});
		await stream({ type: "message_delta", delta: {} });
		await stream({ type: "message_stop" });
		await stream({ type: "ping" });
		await stream({ type: "message_start", message: {} });
		expect(ctx.inFlightTools.size).toBe(0);
		expect(events).toEqual([]);
	});

	it("streams a delta with no open block under a fresh part", async () => {
		const { stream, dataOf } = setup();
		await stream({
			type: "content_block_delta",
			index: 3,
			delta: { type: "thinking_delta", thinking: "hmm" },
		});
		const [delta] = dataOf("thinking.delta");
		expect(delta).toMatchObject({ partId: "claude-part-0", text: "hmm" });
		expect(delta?.["messageId"]).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("takes a tool's input only from complete JSON objects, keeping it when nothing changed", async () => {
		const { ctx, stream } = setup();
		await stream(toolUse(0, { id: "t-json", name: "Bash" }));
		const delta = (partial_json: string) =>
			stream({
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json },
			});
		const tool = () => ctx.inFlightTools.get(0);

		await delta('{"command":');
		expect(tool()?.input).toEqual({});
		await delta('"ls"}');
		const parsed = tool()?.input;
		expect(parsed).toEqual({ command: "ls" });
		expect(tool()?.bufferedInput).toBe(parsed);
		await delta("");
		expect(tool()?.input).toBe(parsed);
		await delta(" ");
		expect(tool()?.input).toBe(parsed);

		await stream(toolUse(1, { id: "t-array", name: "Bash" }));
		await stream({
			type: "content_block_delta",
			index: 1,
			delta: { type: "input_json_delta", partial_json: "[1]" },
		});
		expect(ctx.inFlightTools.get(1)?.input).toEqual({});
	});

	it("leaves a started tool_use block open at its stop", async () => {
		const { ctx, stream, events } = setup();
		ctx.inFlightTools.set(0, {
			itemId: "t-started",
			toolName: "Bash",
			title: "Command run",
			input: {},
			partialInputJson: "",
			pendingStart: false,
		});
		await stream({ type: "content_block_stop", index: 0 });
		expect(ctx.inFlightTools.has(0)).toBe(true);
		expect(events).toEqual([]);
	});

	it("serializes every shape of tool result content", async () => {
		const { ctx, send, dataOf, events } = setup();
		const tools = ["t-none", "t-object", "t-array", "t-empty"];
		for (const [index, itemId] of tools.entries())
			ctx.inFlightTools.set(index, {
				itemId,
				toolName: "Skill",
				title: "Tool call",
				input: {},
				partialInputJson: "",
			});
		await send(
			toolResults([
				"stray text",
				{ type: "text", text: "not a result" },
				{ type: "tool_result", content: "no id" },
				{ type: "tool_result", tool_use_id: "t-unknown", content: "x" },
				{ type: "tool_result", tool_use_id: "t-none" },
				{ type: "tool_result", tool_use_id: "t-object", content: { a: 1 } },
				{
					type: "tool_result",
					tool_use_id: "t-array",
					content: [
						"plain",
						{ type: "text", text: "typed" },
						{ type: "image", source: "s" },
						"",
						{ type: "text", text: 5 },
					],
				},
				{ type: "tool_result", tool_use_id: "t-empty", content: [] },
			]),
		);

		expect(
			dataOf("tool.completed").map(({ partId, result }) => [partId, result]),
		).toEqual([
			["t-none", null],
			["t-object", '{"a":1}'],
			[
				"t-array",
				'plain\ntyped\n{"type":"image","source":"s"}\n{"type":"text","text":5}',
			],
			["t-empty", null],
		]);
		expect(dataOf("tool.running").map(({ partId }) => partId)).toEqual([
			"t-object",
			"t-array",
		]);
		expect(ctx.inFlightTools.size).toBe(0);
		expect(events.at(-1)?.type).toBe("tool.completed");
	});

	it("ignores a user message whose content is plain text", async () => {
		const { send, events } = setup();
		await send(toolResults("hello"));
		expect(events).toEqual([]);
	});

	it("does not apply a worktree move that shares its message with other results", async () => {
		const { ctx, send, dataOf, warn } = setup();
		ctx.inFlightTools.set(0, {
			itemId: "t-enter",
			toolName: "EnterWorktree",
			title: "Tool call",
			input: {},
			partialInputJson: "",
		});
		ctx.inFlightTools.set(1, {
			itemId: "t-other",
			toolName: "Skill",
			title: "Tool call",
			input: {},
			partialInputJson: "",
		});
		await send(
			toolResults(
				[
					{ type: "tool_result", tool_use_id: "t-enter", content: "moved" },
					{ type: "tool_result", tool_use_id: "t-other", content: "ok" },
				],
				{ tool_use_result: { worktreePath: "/tmp/wt" } },
			),
		);
		expect(warn).toHaveBeenCalledWith(
			"Claude EnterWorktree workspace result was not applied: multiple tool results in one message; session=sess-1 call=t-enter",
		);
		expect(dataOf("workspace.changed")).toEqual([]);
		expect(dataOf("tool.completed")[0]).not.toHaveProperty("metadata");
	});

	it.each([
		["an untrimmed path", { worktreePath: " /tmp/wt" }, {}],
		["a non-object result", "done", {}],
		[
			"a subagent's call",
			{ worktreePath: "/tmp/wt" },
			{ parent_tool_use_id: "toolu-parent" },
		],
	])("does not move the workspace for %s", async (_, result, extra) => {
		const { ctx, send, dataOf, warn } = setup();
		ctx.inFlightTools.set(0, {
			itemId: "t-enter",
			toolName: "EnterWorktree",
			title: "Tool call",
			input: {},
			partialInputJson: "",
		});
		await send(
			toolResults(
				[{ type: "tool_result", tool_use_id: "t-enter", content: "moved" }],
				{
					tool_use_result: result,
					...extra,
				},
			),
		);
		expect(dataOf("workspace.changed")).toEqual([]);
		expect(dataOf("tool.completed")[0]).not.toHaveProperty("metadata");
		expect(warn).not.toHaveBeenCalled();
	});

	it("moves the workspace back on a single ExitWorktree result", async () => {
		const { ctx, send, dataOf } = setup();
		ctx.inFlightTools.set(0, {
			itemId: "t-exit",
			toolName: "ExitWorktree",
			title: "Tool call",
			input: {},
			partialInputJson: "",
		});
		await send(
			toolResults(
				[{ type: "tool_result", tool_use_id: "t-exit", content: "back" }],
				{
					tool_use_result: { originalCwd: "/tmp/ws" },
				},
			),
		);
		expect(dataOf("tool.completed")[0]?.["metadata"]).toEqual({
			workspace: { path: "/tmp/ws", entered: false },
		});
		expect(dataOf("workspace.changed")).toEqual([
			{ path: "/tmp/ws", source: "tool" },
		]);
	});

	it("keeps no usage from an assistant snapshot that reports none, and reads partial usage", async () => {
		const { send, dataOf } = setup({ reportedApiModelId: "claude-x" });
		const assistant = (usage: unknown, content: unknown, extra = {}) =>
			send({
				type: "assistant",
				message: { id: "msg-1", model: "claude-x", content, usage },
				parent_tool_use_id: null,
				uuid: "uuid-1",
				session_id: "sdk-sess",
				...extra,
			});
		await assistant("none", "plain string content");
		await send({
			...makeSuccessResult({ result: "" }),
			usage: undefined,
			modelUsage: undefined,
		});
		expect(dataOf("turn.completed")[0]).not.toHaveProperty("contextTokens");
		expect(dataOf("turn.completed")[0]?.["tokens"]).toEqual({});

		await assistant({ output_tokens: 7, cache_read_input_tokens: 0 }, [
			"not a block",
			{ type: "text", text: 5 },
			{ type: "thinking", thinking: null },
			{ type: "image" },
		]);
		// A subagent's request is not the main context.
		await assistant({ input_tokens: 9_000 }, [], {
			parent_tool_use_id: "toolu-sub",
		});
		await send(makeSuccessResult({ result: "" }));
		expect(dataOf("turn.completed")[1]?.["contextTokens"]).toBe(0);
		expect(dataOf("text.delta")).toEqual([]);
		expect(dataOf("turn.model_resolved")).toEqual([]);
	});

	it("names a failed turn's error when the SDK gives none", async () => {
		const { send, dataOf } = setup();
		await send(makeErrorResult({ errors: [] }));
		await send(makeSuccessResult({ is_error: true, result: "" }));
		expect(dataOf("turn.error")).toEqual([
			{ messageId: "", error: "Unknown error" },
			{
				messageId: "",
				error: "Provider returned an error",
				code: "provider_error",
			},
		]);
	});

	it("answers a bare result under a minted id, then keys a later bare result to its prompt", async () => {
		const { ctx, send, dataOf } = setup();
		await send({ ...makeSuccessResult({ result: "Hi" }), uuid: undefined });
		const [created] = dataOf("message.created");
		expect(created?.["messageId"]).toMatch(/^claude-result-sess-1-\d+$/);
		expect(dataOf("text.delta")).toEqual([
			{
				messageId: created?.["messageId"],
				partId: `${created?.["messageId"]}-0`,
				text: "Hi",
			},
		]);

		ctx.currentUserMessageId = "user-2";
		await send({ ...makeSuccessResult({ result: "" }), modelUsage: undefined });
		expect(dataOf("turn.completed")[1]).toMatchObject({
			messageId: created?.["messageId"],
			userMessageId: "user-2",
		});
		expect(dataOf("turn.completed")[1]?.["tokens"]).toEqual({
			input: 100,
			output: 50,
			cacheRead: 10,
		});
	});

	it("ends every other run a terminal result names, once each", async () => {
		const { send, events } = setup({ currentRunId: "run-live" });
		await send(makeErrorResult({ errors: ["boom"] }), undefined, [
			"run-a",
			"run-live",
			"run-a",
		]);
		await send(
			makeErrorResult({ errors: ["Request interrupted"] }),
			undefined,
			["run-b"],
		);
		const turnEvents = events.filter((event) => event.type.startsWith("turn."));
		expect(
			turnEvents.map(({ type, runId, data, providerRefs }) => ({
				type,
				runId,
				data,
				providerRefs,
			})),
		).toEqual([
			{
				type: "turn.error",
				runId: "run-live",
				data: { messageId: "", error: "boom" },
				providerRefs: expect.anything(),
			},
			{
				type: "turn.error",
				runId: "run-a",
				data: { messageId: "", error: "boom" },
				providerRefs: {},
			},
			{
				type: "turn.interrupted",
				runId: undefined,
				data: { messageId: "" },
				providerRefs: expect.anything(),
			},
			{
				type: "turn.interrupted",
				runId: "run-b",
				data: { messageId: "" },
				providerRefs: {},
			},
		]);
	});

	it("reports a failed compaction without an error, and stays quiet on success", async () => {
		const { send, dataOf, events } = setup();
		await send(
			system({ subtype: "status", status: null, compact_result: "failed" }),
		);
		await send(
			system({ subtype: "status", status: null, compact_result: "success" }),
		);
		expect(dataOf("session.compaction")).toEqual([
			{ sessionId: "sess-1", state: "failed", detail: "Compaction failed" },
		]);
		expect(events).toHaveLength(1);
	});

	it("does not report idle from a bare status while a turn is in flight", async () => {
		const { send, events } = setup({ turnInFlight: true });
		await send(system({ subtype: "status", status: null }));
		expect(events).toEqual([]);
	});

	it.each([
		["no metadata", undefined, { detail: "Context compacted" }],
		[
			"an auto compaction with only its start size",
			{ trigger: "auto", pre_tokens: 2_400 },
			{ detail: "Context compacted (auto) · from 2k", preTokens: 2_400 },
		],
		[
			"only an end size",
			{ trigger: "manual", post_tokens: 500 },
			{ detail: "Context compacted", postTokens: 500 },
		],
		[
			"both sizes",
			{ pre_tokens: 150_000, post_tokens: 999 },
			{
				detail: "Context compacted · 150k → 999",
				preTokens: 150_000,
				postTokens: 999,
			},
		],
	])("describes a compact boundary with %s", async (_, metadata, expected) => {
		const { send, dataOf } = setup();
		await send(
			system({ subtype: "compact_boundary", compact_metadata: metadata }),
		);
		expect(dataOf("session.compaction")).toEqual([
			{ sessionId: "sess-1", state: "completed", ...expected },
		]);
	});

	it.each([
		[
			"only its attempt",
			{ attempt: 1, max_retries: 3, error_status: null },
			"Retrying (attempt 1/3)",
		],
		[
			"everything it knows",
			{
				attempt: 2,
				max_retries: 5,
				error_status: 529,
				error: "overloaded",
				retry_delay_ms: 1_540,
			},
			"Retrying (attempt 2/5) · HTTP 529 · overloaded · next in 1.5s",
		],
	])("describes an API retry with %s", async (_, fields, message) => {
		const { send, events } = setup();
		await send(system({ subtype: "api_retry", ...fields }));
		expect(events.map(({ data, metadata }) => ({ data, metadata }))).toEqual([
			{
				data: { sessionId: "sess-1", status: "retry", message },
				metadata: { source: "api_retry" },
			},
		]);
	});

	it("leaves a running turn's model and status alone at init, and names a missing requested model in drift", async () => {
		const { ctx, send, events, warn } = setup({
			currentRunId: "run-1",
			currentTurnId: "turn-1",
			expectedApiModelId: "claude-a",
			turnInFlight: true,
		});
		await send(system({ subtype: "init", model: "claude-b", cwd: " /tmp/ws" }));
		expect(ctx.pendingRunModel).toBeUndefined();
		expect(events.map(({ type, data }) => ({ type, data }))).toEqual([
			{
				type: "turn.model_resolved",
				data: { expectedModel: "claude-a", actualModel: "claude-b" },
			},
		]);
		expect(warn).toHaveBeenCalledWith(
			"Claude model drift: session=sess-1 requested=<none> expected=claude-a actual=claude-b",
		);
	});

	it("ignores system messages it has no mapping for, and updates to unknown tasks", async () => {
		const { send, events } = setup();
		await send(system({ subtype: "hook_started" }));
		await send(system({ subtype: "task_updated", task_id: "nope", patch: {} }));
		await send(
			system({
				subtype: "task_progress",
				task_id: "t",
				description: "d",
				usage: {},
			}),
		);
		await send({
			type: "tool_progress",
			tool_name: "Bash",
			parent_tool_use_id: null,
		});
		await send({ type: "active_goal", value: null, uuid: "u" });
		await send({ type: "command_lifecycle", state: "completed" });
		expect(
			events.filter((event) => event.type !== "session.goal_changed"),
		).toEqual([]);
	});

	it("carries a known task's description, type and workflow into its progress", async () => {
		const { ctx, send, dataOf } = setup({
			tasks: taskTable([
				[
					"task-1",
					{
						toolUseId: "tu-1",
						parentMessageId: "pm-1",
						description: "old",
						subagentType: "explore",
						workflowName: "flow",
					},
				],
			]),
		});
		await send(
			system({
				subtype: "task_progress",
				task_id: "task-1",
				tool_use_id: "tu-1",
				description: "new",
				usage: {},
			}),
		);
		expect(dataOf("tool.running")).toEqual([
			{
				messageId: "pm-1",
				partId: "tu-1",
				metadata: {
					description: "new",
					subagentType: "explore",
					workflowName: "flow",
					providerTaskId: "task-1",
					status: "running",
					currentStep: "new",
					totalTokens: 0,
					toolUses: 0,
					durationMs: 0,
				},
			},
		]);
		expect(ctx.tasks?.facts.get("task-1")).toEqual({
			toolUseId: "tu-1",
			parentMessageId: "pm-1",
			description: "new",
			subagentType: "explore",
			workflowName: "flow",
		});
	});

	it("marks the tool running but records no task when progress names no task", async () => {
		const { ctx, send, dataOf } = setup({ tasks: taskTable() });
		await send(
			system({
				subtype: "task_progress",
				tool_use_id: "tu-x",
				description: "d",
				usage: {},
			}),
		);
		expect(dataOf("tool.running")).toStrictEqual([
			{
				messageId: "",
				partId: "tu-x",
				metadata: {
					providerTaskId: undefined,
					status: "running",
					description: "d",
					currentStep: "d",
					totalTokens: 0,
					toolUses: 0,
					durationMs: 0,
				},
			},
		]);
		expect(ctx.tasks?.facts.size).toBe(0);
	});

	it("completes a task tool with its status when the task leaves no summary", async () => {
		const { send, stream, dataOf } = setup();
		await stream(toolUse(0, { id: "tu-agent", name: "Agent" }));
		await send(
			system({
				subtype: "task_notification",
				task_id: "task-9",
				tool_use_id: "tu-agent",
				status: "completed",
				output_file: "/tmp/out",
				summary: "",
			}),
		);
		expect(dataOf("tool.completed")).toEqual([
			{
				messageId: "",
				partId: "tu-agent",
				result: "Task completed",
				outcome: "succeeded",
			},
		]);
	});

	it("keeps the first message and run a tool was launched under", async () => {
		const { ctx, send, stream } = setup({ currentRunId: "run-1" });
		await stream(toolUse(0, { id: "tu-1", name: "Bash" }));
		ctx.currentRunId = "run-2";
		await send({
			type: "assistant",
			message: {
				id: "msg-1",
				content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: {} }],
			},
			parent_tool_use_id: "toolu-sub",
			uuid: "uuid-1",
			session_id: "sdk-sess",
		});
		expect(ctx.toolMessageIds?.get("tu-1")).toBe("msg-1");
		expect(ctx.toolRunIds?.get("tu-1")).toBe("run-1");
	});

	it("flushes only buffered tools, filling a task's input from its task", async () => {
		const { ctx, translator, dataOf } = setup({
			tasks: taskTable([
				[
					"task-1",
					{
						toolUseId: "tu-agent",
						description: "Audit",
						subagentType: "explore",
					},
				],
			]),
		});
		ctx.inFlightTools.set(0, {
			itemId: "tu-agent",
			toolName: "Agent",
			title: "Tool call",
			input: { prompt: "Go" },
			partialInputJson: "",
			pendingStart: true,
		});
		ctx.inFlightTools.set(1, {
			itemId: "tu-done",
			toolName: "Bash",
			title: "Command run",
			input: {},
			partialInputJson: "",
		});
		await Effect.runPromise(translator.flushPendingTools(ctx));
		expect(dataOf("tool.started")).toEqual([
			{
				messageId: "",
				partId: "tu-agent",
				toolName: "Task",
				callId: "tu-agent",
				input: expect.objectContaining({ description: "Audit", prompt: "Go" }),
			},
		]);
		expect(dataOf("tool.completed")).toEqual([]);
		expect([...ctx.inFlightTools.keys()]).toEqual([1]);
	});

	it("moves the goal only for a command reply, confirming it even when the goal holds", async () => {
		const { ctx, translator, dataOf } = setup();
		const reply = (text: string) => ({
			type: "assistant",
			message: { model: "<synthetic>", content: [{ type: "text", text }] },
			parent_tool_use_id: null,
			uuid: "uuid-r",
			session_id: "sdk-sess",
		});
		const observe = (text: string, replyTo?: string) =>
			Effect.runPromise(
				translator.observeGoal(ctx, reply(text) as SDKMessage, replyTo),
			);
		await observe("Nothing to see");
		expect(dataOf("session.goal_changed")).toEqual([]);
		await observe("No goal set", "cmd-1");
		expect(dataOf("session.goal_changed")).toEqual([
			{ sessionId: "sess-1", goal: null, replyTo: "cmd-1" },
		]);
		await observe("Goal set: ship it", "cmd-2");
		expect(dataOf("session.goal_changed")[1]).toMatchObject({
			goal: { condition: "ship it", iterations: 0 },
			replyTo: "cmd-2",
		});
		expect(dataOf("turn.completed")).toEqual([]);
	});

	it("drops events for a session with no sink", async () => {
		const translator = new ClaudeEventTranslator({ getSink: () => undefined });
		const ctx = partialFake<ClaudeSessionContext>({
			sessionId: "sess-1",
			inFlightTools: new Map(),
		});
		await Effect.runPromise(
			translator.translate(
				ctx,
				system({ subtype: "status", status: "requesting" }) as SDKMessage,
			),
		);
		expect(ctx.messageRunIds).toBeUndefined();
	});
});

describe("Claude task metadata", () => {
	type Notification = SDKSystemLike & { subtype: "task_notification" };
	type Update = SDKSystemLike & { subtype: "task_updated" };

	it("reports a notification without usage, and zeroes usage it lacks", () => {
		const notification = (fields: Record<string, unknown>) =>
			claudeTaskNotificationMetadata({
				type: "system",
				subtype: "task_notification",
				task_id: "t",
				status: "killed",
				output_file: "/out",
				summary: "s",
				...fields,
			} as unknown as Notification);
		expect(notification({ skip_transcript: false })).toEqual({
			providerTaskId: "t",
			status: "killed",
			outputFile: "/out",
			summary: "s",
			skipTranscript: false,
		});
		expect(notification({ usage: {} })).toEqual({
			providerTaskId: "t",
			status: "killed",
			outputFile: "/out",
			summary: "s",
			totalTokens: 0,
			toolUses: 0,
			durationMs: 0,
			taskDurationMs: 0,
			taskTotalTokens: 0,
			taskToolUses: 0,
		});
	});

	it.each([
		[
			"a backgrounded task with no clock yet",
			{ is_backgrounded: true },
			undefined,
			{ pausedAt: null, pausedMs: 0 },
		],
		[
			"a second pause, which keeps the first start",
			{ status: "paused" },
			{ pausedAt: 100, pausedMs: 5 },
			{ pausedAt: 100, pausedMs: 5 },
		],
		[
			"a kill ending a pause at its end time",
			{ status: "killed", end_time: 400 },
			{ pausedAt: 100, pausedMs: 5 },
			{ pausedAt: null, pausedMs: 305, endTime: 400 },
		],
		[
			"an end time before the pause began",
			{ status: "failed", end_time: 50 },
			{ pausedAt: 100, pausedMs: 5 },
			{ pausedAt: null, pausedMs: 5, endTime: 50 },
		],
		[
			"a resume with the SDK's total",
			{ status: "running", total_paused_ms: 42 },
			{ pausedAt: 100, pausedMs: 5 },
			{ pausedAt: null, pausedMs: 42 },
		],
		[
			"a resume whose SDK total is not a number, passed through as is",
			{ status: "running", total_paused_ms: "42" },
			{ pausedAt: 100, pausedMs: 5 },
			{ pausedAt: null, pausedMs: "42" },
		],
		[
			"a status that neither pauses nor resumes",
			{ status: "pending" },
			{ pausedAt: 100, pausedMs: 5 },
			{ pausedAt: 100, pausedMs: 5 },
		],
	])("clocks %s", (_, patch, task, expected) => {
		const tasks = taskTable(task ? [["t", { toolUseId: "t", ...task }]] : []);
		expect(
			claudeTaskUpdatedMetadata(
				{
					type: "system",
					subtype: "task_updated",
					task_id: "t",
					patch,
				} as unknown as Update,
				1_000,
				tasks,
			),
		).toEqual({ providerTaskId: "t", ...expected });
	});
});
