// Failure modes: an SDK input reaches ownership without its arrival time; a
// task's start or terminal report is recorded after ownership can hold it or
// fork its final read; a child's messages reach a failed, stopped or parent
// session; a child's prompt opens no run, or a run opened while ownership
// closes stays open; a stored transcript is re-sent; task progress loses its
// metadata or clock; a child session opens without its title, link or busy
// status, or under a failed issuer; a feed stops on one bad poll or keeps
// polling after it stops; ownership end leaves pollers, runs or idle status
// behind, or hangs on a slow final read.
import { Effect, Fiber, Semaphore } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
	claudeTaskNotificationMetadata,
	claudeTaskProgressMetadata,
	claudeTaskStartedMetadata,
	claudeTaskUpdatedMetadata,
	claudeToolProgressMetadata,
} from "../../../../src/lib/provider/claude/claude-event-translator.js";
import type {
	ClaudeMessageOwnership,
	ClaudeOwnershipDecision,
	ClaudeOwnershipInput,
} from "../../../../src/lib/provider/claude/claude-message-ownership.js";
import {
	applyClaudeOwnershipDecisionEffect,
	decideClaudeMessageOwnershipEffect,
	endClaudeMessageOwnershipEffect,
	finalReadClaudeSubagentFeedEffect,
	startClaudeSubagentFeedEffect,
} from "../../../../src/lib/provider/claude/claude-message-ownership-runtime.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import type {
	ClaudeSessionContext,
	ClaudeSubagentLivePoller,
	ClaudeSubagentTaskContext,
	SDKMessage,
	SessionMessage,
} from "../../../../src/lib/provider/claude/types.js";
import { ClaudeRuntimeError } from "../../../../src/lib/provider/event-sink-errors.js";
import type { EventSink } from "../../../../src/lib/provider/types.js";
import { partialFake } from "../../../helpers/partial-fake.js";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../../../../src/lib/logger.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../../../src/lib/logger.js")>();
	return {
		...actual,
		createLogger: (...args: Parameters<typeof actual.createLogger>) =>
			args[0] === "claude-provider-runtime"
				? { ...actual.createLogger(...args), warn }
				: actual.createLogger(...args),
	};
});

type Event = Parameters<EventSink["push"]>[0];
type Decision = ClaudeOwnershipDecision;
type Ensure = NonNullable<
	Parameters<typeof applyClaudeOwnershipDecisionEffect>[0]
>;
type Deps = Parameters<typeof startClaudeSubagentFeedEffect>[0];
type GetMessages = NonNullable<Deps["subagentSdk"]>["getSubagentMessages"];

const configDir = configuredClaudeConfigDir("/config");
const sdk = (message: object): SDKMessage =>
	partialFake<SDKMessage>(message as never);
const transcript = (message: object): SessionMessage =>
	partialFake<SessionMessage>(message as never);

const prompt = sdk({
	type: "user",
	uuid: "u1",
	message: { role: "user", content: [{ type: "text", text: "go" }] },
	parent_tool_use_id: "tool-1",
});
const answer = sdk({
	type: "assistant",
	uuid: "a1",
	session_id: "child-sdk",
	message: {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
	},
	parent_tool_use_id: "tool-1",
});
const childOwner = {
	kind: "child",
	childSessionId: "child",
	taskId: "task-1",
} as const;
const route = (message: SDKMessage, extra: object = {}): Decision => ({
	kind: "route",
	owner: childOwner,
	message,
	...extra,
});
const tool = { toolUseId: "tool-2", issuingMessageId: "issuer-msg" };
const system = (subtype: string, fields: object = {}) =>
	sdk({ type: "system", subtype, task_id: "task-2", ...fields });
const openChild = (extra: object = {}): Decision => ({
	kind: "open-child",
	childSessionId: "child",
	taskId: "task-1",
	toolUseId: "tool-1",
	issuer: { kind: "parent" },
	...extra,
});
const finalRead = {
	kind: "final-read",
	taskId: "task-1",
	childSessionId: "child",
} as const;

function session(overrides: Partial<ClaudeSessionContext> = {}) {
	const events: Event[] = [];
	const push = vi.fn<EventSink["push"]>((event) =>
		Effect.sync(() => {
			events.push(event);
		}),
	);
	const ctx: ClaudeSessionContext = partialFake<ClaudeSessionContext>({
		sessionId: "parent",
		workspaceRoot: "/ws",
		configDir,
		eventSink: partialFake<EventSink>({ push }),
		stopped: false,
		subagentTasks: new Map<string, ClaudeSubagentTaskContext>(),
		...overrides,
	});
	return { ctx, events, push };
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const apply = (
	ctx: ClaudeSessionContext,
	decision: Decision,
	options?: Parameters<typeof applyClaudeOwnershipDecisionEffect>[4],
	ensure?: Ensure,
) =>
	run(
		applyClaudeOwnershipDecisionEffect(
			ensure,
			ctx,
			decision,
			"parent-sdk",
			options,
		),
	);

const shape = (events: readonly Event[]) =>
	events.map((event) => [event.type, event.sessionId, event.runId]);

function owning(
	ctx: ClaudeSessionContext,
	decide: (input: ClaudeOwnershipInput) => readonly Decision[] = () => [],
) {
	const inputs: ClaudeOwnershipInput[] = [];
	ctx.messageOwnership = partialFake<ClaudeMessageOwnership>({
		decide: (input) => {
			inputs.push(input);
			return decide(input);
		},
	});
	return inputs;
}

function poller(
	overrides: Partial<ClaudeSubagentLivePoller> = {},
): ClaudeSubagentLivePoller {
	return {
		sdkSubagentId: "task-1",
		childSessionId: "child",
		parentClaudeSessionId: "parent-sdk",
		active: true,
		...overrides,
	};
}

const subagentSdk = (getSubagentMessages: GetMessages) =>
	partialFake<NonNullable<Deps["subagentSdk"]>>({ getSubagentMessages });

describe("decideClaudeMessageOwnershipEffect", () => {
	const decide = async (
		ctx: ClaudeSessionContext,
		input: ClaudeOwnershipInput,
		decisions: readonly Decision[] = [],
	) => {
		const inputs = owning(ctx, () => decisions);
		const applied: (readonly Decision[])[] = [];
		await run(
			decideClaudeMessageOwnershipEffect(ctx, input, (next) =>
				Effect.sync(() => {
					applied.push(next);
				}),
			),
		);
		return { inputs, applied };
	};

	it("stamps SDK input with its arrival time and passes other input unchanged", async () => {
		const before = Date.now();
		const { inputs } = await decide(session().ctx, {
			kind: "sdk",
			message: answer,
		});
		const stamped = inputs[0];
		expect(
			stamped?.kind === "sdk" && stamped.receivedAt,
		).toBeGreaterThanOrEqual(before);
		expect(
			(
				await decide(session().ctx, {
					kind: "sdk",
					message: answer,
					receivedAt: 5,
				})
			).inputs,
		).toEqual([{ kind: "sdk", message: answer, receivedAt: 5 }]);
		expect((await decide(session().ctx, { kind: "end" })).inputs).toEqual([
			{ kind: "end" },
		]);
	});

	it("applies the decisions in order, or none without ownership", async () => {
		const decisions = [route(answer), route(prompt)];
		expect(
			(await decide(session().ctx, { kind: "end" }, decisions)).applied,
		).toEqual([decisions]);
		const applied: (readonly Decision[])[] = [];
		await run(
			decideClaudeMessageOwnershipEffect(
				session().ctx,
				{ kind: "end" },
				(next) => Effect.sync(() => applied.push(next)),
			),
		);
		expect(applied).toEqual([[]]);
	});

	it.each([
		[
			"a new start",
			undefined,
			{ tool_use_id: "tool-2", workflow_name: "wf" },
			{ toolUseId: "tool-2", startedAt: 20, workflowName: "wf" },
		],
		[
			"a later duplicate",
			{ toolUseId: "tool-0", startedAt: 10, description: "d" },
			{},
			{ toolUseId: "tool-0", startedAt: 10, description: "d" },
		],
		[
			"an earlier duplicate",
			{ toolUseId: "tool-0", startedAt: 30 },
			{ tool_use_id: "tool-2" },
			{ toolUseId: "tool-2", startedAt: 20 },
		],
		["a start with no tool", undefined, {}, undefined],
	])("records %s's receipt before ownership sees it", async (_name, known, fields, expected) => {
		const { ctx } = session();
		if (known) ctx.subagentTasks?.set("task-2", known);
		const seen: unknown[] = [];
		owning(ctx, () => {
			seen.push(ctx.subagentTasks?.get("task-2"));
			return [];
		});
		await run(
			decideClaudeMessageOwnershipEffect(
				ctx,
				{
					kind: "sdk",
					message: system("task_started", fields),
					receivedAt: 20,
				},
				() => Effect.void,
			),
		);
		expect(seen).toEqual([expected]);
	});

	it("records no receipt for other messages or without a task map", async () => {
		const { ctx } = session();
		await decide(ctx, {
			kind: "sdk",
			message: system("task_progress", { tool_use_id: "tool-2" }),
		});
		await decide(ctx, {
			kind: "sdk",
			message: sdk({ type: "user", task_id: "task-2" }),
		});
		expect(ctx.subagentTasks?.size).toBe(0);
		const untracked = session().ctx;
		Reflect.deleteProperty(untracked, "subagentTasks");
		await decide(untracked, {
			kind: "sdk",
			message: system("task_started", { tool_use_id: "tool-2" }),
		});
		expect(untracked.subagentTasks).toBeUndefined();
	});

	it.each([
		[
			"a completed notification",
			system("task_notification", { status: "completed" }),
			{ outcome: "completed" },
		],
		[
			"a failed notification",
			system("task_notification", { status: "failed", summary: "boom" }),
			{ outcome: "error", failureMessage: "boom" },
		],
		[
			"a stopped notification",
			system("task_notification", { status: "stopped" }),
			{ outcome: "interrupted" },
		],
		[
			"a killed update",
			system("task_updated", { patch: { status: "killed" } }),
			{ outcome: "interrupted" },
		],
		[
			"a failed update",
			system("task_updated", { patch: { status: "failed", error: "bad" } }),
			{ outcome: "error", failureMessage: "bad" },
		],
		[
			"a failed update with no error",
			system("task_updated", { patch: { status: "failed" } }),
			{ outcome: "error" },
		],
	])("records %s's outcome before delivery", async (_name, message, outcome) => {
		const { ctx } = session();
		ctx.subagentTasks?.set("task-2", { toolUseId: "old", description: "d" });
		owning(ctx, () => [route(message, { tool })]);
		const seen: unknown[] = [];
		await run(
			decideClaudeMessageOwnershipEffect(ctx, { kind: "end" }, () =>
				Effect.sync(() => seen.push(ctx.subagentTasks?.get("task-2"))),
			),
		);
		expect(seen).toEqual([
			{ toolUseId: "tool-2", description: "d", ...outcome },
		]);
	});

	it.each([
		[
			"a running update",
			route(system("task_updated", { patch: { status: "running" } }), { tool }),
		],
		["a progress report", route(system("task_progress"), { tool })],
		[
			"a terminal report with no tool",
			route(system("task_notification", { status: "completed" })),
		],
		[
			"a non-system message",
			route(sdk({ type: "user", task_id: "task-2", status: "completed" }), {
				tool,
			}),
		],
		[
			"a report with no task",
			route(
				sdk({
					type: "system",
					subtype: "task_notification",
					status: "completed",
				}),
				{ tool },
			),
		],
		[
			"a held report",
			{
				kind: "hold",
				message: system("task_notification", { status: "completed" }),
				awaiting: "x",
			} as const,
		],
	])("records no outcome for %s", async (_name, decision) => {
		const { ctx } = session();
		await decide(ctx, { kind: "end" }, [decision]);
		expect(ctx.subagentTasks?.size).toBe(0);
	});
});

describe("applyClaudeOwnershipDecisionEffect routes", () => {
	it.each<[string, Decision]>([
		["a held message", { kind: "hold", message: answer, awaiting: "tool-1" }],
		["a dropped message", { kind: "drop", message: answer, reason: "x" }],
		[
			"a feed start",
			{ kind: "start-feed", taskId: "task-1", childSessionId: "child" },
		],
		["a final read", finalRead],
		[
			"the parent's own message",
			{ kind: "route", owner: { kind: "parent" }, message: answer },
		],
	])("delivers nothing for %s", async (_name, decision) => {
		const { ctx, events } = session();
		await expect(apply(ctx, decision)).resolves.toBeUndefined();
		expect(events).toEqual([]);
	});

	it("drops messages for a failed child", async () => {
		const { ctx, events } = session({
			failedSubagentSessions: new Set(["child"]),
		});
		await apply(ctx, route(answer));
		await apply(ctx, {
			kind: "route-transcript",
			childSessionId: "child",
			messages: [],
		});
		expect(events).toEqual([]);
	});

	it("delivers to a stopped session only when allowed", async () => {
		const stopped = session({ stopped: true });
		await apply(stopped.ctx, route(answer));
		expect(stopped.events).toEqual([]);
		await apply(stopped.ctx, route(answer), { allowStopped: true });
		expect(stopped.events.length).toBeGreaterThan(0);
		const sinkless = session({ eventSink: undefined });
		await expect(apply(sinkless.ctx, route(answer))).resolves.toBeUndefined();
	});

	it("opens a run with the child's prompt that its later messages join", async () => {
		const { ctx, events } = session();
		await apply(ctx, route(prompt));
		const runId = ctx.subagentRunIds?.get("child");
		expect(runId).toEqual(expect.any(String));
		expect(shape(events)).toEqual([
			["message.created", "child", runId],
			["run.started", "child", runId],
			["text.delta", "child", runId],
		]);
		expect(events[1]?.data).toEqual({ inputId: "u1", requestedRunId: runId });
		await apply(ctx, route(answer));
		expect(shape(events.slice(3))).toEqual([
			["message.created", "child", runId],
			["text.delta", "child", runId],
		]);
	});

	it("routes transcript messages and late history without opening a run", async () => {
		const { ctx, events } = session({ subagentRunsClosed: true });
		await apply(ctx, {
			kind: "route-transcript",
			childSessionId: "child",
			messages: [
				transcript({
					type: "user",
					uuid: "u1",
					session_id: "child-sdk",
					message: { role: "user", content: [{ type: "text", text: "go" }] },
					parent_tool_use_id: null,
				}),
			],
		});
		expect(shape(events)).toEqual([
			["message.created", "child", undefined],
			["text.delta", "child", undefined],
		]);
		expect(ctx.subagentRunIds?.size).toBe(0);
	});

	it.each([
		["no report", undefined, "turn.interrupted", { messageId: "" }],
		[
			"a completed report",
			{ outcome: "completed" },
			"turn.completed",
			{ messageId: "" },
		],
		[
			"a failure",
			{ outcome: "error", failureMessage: "boom" },
			"turn.error",
			{ messageId: "", error: "boom" },
		],
		[
			"an unexplained failure",
			{ outcome: "error" },
			"turn.error",
			{ messageId: "", error: "Claude subagent failed" },
		],
	])("settles a run opened while ownership closes, after %s", async (_name, report, type, data) => {
		const { ctx, events, push } = session();
		if (report)
			ctx.subagentTasks?.set("task-1", {
				toolUseId: "tool-1",
				childSessionId: "child",
				...report,
			} as ClaudeSubagentTaskContext);
		push.mockImplementationOnce((event) =>
			Effect.sync(() => {
				events.push(event);
				ctx.subagentRunsClosed = true;
			}),
		);
		await apply(ctx, route(prompt));
		const runId = events[0]?.runId;
		expect(shape(events).slice(0, 3)).toEqual([
			["message.created", "child", runId],
			["run.started", "child", runId],
			[type, "child", runId],
		]);
		expect(events[2]?.data).toEqual(data);
		expect(ctx.subagentRunIds?.has("child")).toBe(false);
	});

	it("seeds a new child's transcript cursor once from its stored transcript", async () => {
		const { ctx } = session();
		const readTranscript = vi.fn(() =>
			Effect.succeed({
				messages: [{ id: "m1", role: "assistant" as const }],
				parts: [
					{
						id: "t1",
						messageId: "m1",
						type: "tool",
						text: null,
						status: "completed",
					},
					{
						id: "t2",
						messageId: "m1",
						type: "tool",
						text: null,
						status: "error",
					},
					{
						id: "t3",
						messageId: "m1",
						type: "tool",
						text: null,
						status: null,
					},
					{
						id: "t4",
						messageId: "m1",
						type: "tool",
						text: null,
						status: "stopped",
					},
					{
						id: "m1-0",
						messageId: "m1",
						type: "text",
						text: "hello",
						status: null,
					},
					{
						id: "m1-1",
						messageId: "m1",
						type: "thinking",
						text: null,
						status: null,
					},
					{
						id: "x-2",
						messageId: "m1",
						type: "text",
						text: "skip",
						status: null,
					},
					{
						id: "plain",
						messageId: "m1",
						type: "text",
						text: "skip",
						status: null,
					},
					{
						id: "m1-3",
						messageId: "m1",
						type: "file",
						text: "skip",
						status: null,
					},
				],
			}),
		);
		const transcriptRoute: Decision = {
			kind: "route-transcript",
			childSessionId: "child",
			messages: [],
		};
		await apply(ctx, transcriptRoute, { readTranscript });
		await apply(ctx, transcriptRoute, { readTranscript });
		expect(readTranscript).toHaveBeenCalledOnce();
		expect(ctx.subagentTranscripts?.get("child")).toEqual({
			messageRoles: new Map([["m1", "assistant"]]),
			textOffsets: new Map([["m1:0", 5]]),
			thinkingOffsets: new Map([["m1:1", 0]]),
			toolStarts: new Set(["t1", "t2", "t3", "t4"]),
			toolCompletions: new Set(["t1", "t2", "t4"]),
			toolMessageIds: new Map([
				["t1", "m1"],
				["t2", "m1"],
				["t3", "m1"],
				["t4", "m1"],
			]),
			toolInputs: new Map(),
		});
	});

	it("starts an empty cursor with no stored transcript", async () => {
		const { ctx } = session();
		await apply(ctx, {
			kind: "route-transcript",
			childSessionId: "child",
			messages: [],
		});
		expect(ctx.subagentTranscripts?.get("child")?.messageRoles.size).toBe(0);
	});
});

describe("applyClaudeOwnershipDecisionEffect tool progress", () => {
	const progress = async (
		message: SDKMessage,
		extra: object = { tool },
		known?: ClaudeSubagentTaskContext,
	) => {
		const { ctx, events } = session();
		if (known) ctx.subagentTasks?.set("task-2", known);
		await apply(ctx, route(message, extra));
		return { ctx, events };
	};

	it.each([
		[
			"tool progress",
			sdk({
				type: "tool_progress",
				tool_use_id: "t",
				tool_name: "Bash",
				elapsed_time_seconds: 3,
			}),
			claudeToolProgressMetadata,
		],
		[
			"task progress",
			system("task_progress", {
				description: "d",
				usage: { total_tokens: 1, tool_uses: 2, duration_ms: 3 },
			}),
			claudeTaskProgressMetadata,
		],
		[
			"a task notification",
			system("task_notification", { status: "completed", summary: "s" }),
			claudeTaskNotificationMetadata,
		],
	] as const)("reports %s on the child's tool", async (_name, message, metadata) => {
		const { events } = await progress(message);
		expect(events).toEqual([
			expect.objectContaining({
				type: "tool.running",
				sessionId: "child",
				data: {
					messageId: "issuer-msg",
					partId: "tool-2",
					metadata: metadata(message as never),
				},
			}),
		]);
	});

	it("reports a tool with no issuing message under an empty message id", async () => {
		const { events } = await progress(
			sdk({ type: "tool_progress", tool_use_id: "t" }),
			{ tool: { toolUseId: "tool-2" } },
		);
		expect(events[0]?.data).toMatchObject({ messageId: "", partId: "tool-2" });
	});

	it("records a nested task start under its owner, keeping a known clock", async () => {
		const message = system("task_started", { description: "d" });
		const { ctx, events } = await progress(
			message,
			{ tool },
			{
				toolUseId: "old",
				startedAt: 7,
			},
		);
		expect(ctx.subagentTasks?.get("task-2")).toEqual({
			toolUseId: "tool-2",
			parentTaskId: "task-1",
			startedAt: 7,
		});
		expect(events[0]?.data).toMatchObject({
			metadata: claudeTaskStartedMetadata(message as never, 7),
		});
	});

	it("starts an unknown nested task's clock now", async () => {
		const before = Date.now();
		const { ctx } = await progress(system("task_started"));
		expect(ctx.subagentTasks?.get("task-2")?.startedAt).toBeGreaterThanOrEqual(
			before,
		);
	});

	it("records a task update's pause clock at its arrival time", async () => {
		const message = system("task_updated", { patch: { status: "paused" } });
		const known = { toolUseId: "old", description: "d" };
		const { ctx, events } = await progress(
			message,
			{ tool, receivedAt: 40 },
			known,
		);
		const update = claudeTaskUpdatedMetadata(message as never, 40);
		expect(ctx.subagentTasks?.get("task-2")).toEqual({
			toolUseId: "tool-2",
			description: "d",
			pausedAt: 40,
			pausedMs: 0,
		});
		expect(events[0]?.data).toMatchObject({ metadata: update });
	});

	it("stamps an unstamped task update now", async () => {
		const before = Date.now();
		const { ctx } = await progress(
			system("task_updated", { patch: { status: "paused" } }),
		);
		expect(ctx.subagentTasks?.get("task-2")?.pausedAt).toBeGreaterThanOrEqual(
			before,
		);
	});

	it.each([
		["another system message", system("init"), { tool }],
		["a result", sdk({ type: "result" }), { tool }],
		["a message with no tool", sdk({ type: "tool_progress" }), {}],
	])("reports nothing for %s", async (_name, message, extra) => {
		const { events } = await progress(message, extra);
		expect(events).toEqual([]);
	});
});

describe("applyClaudeOwnershipDecisionEffect opens children", () => {
	const ensured = () => vi.fn<Ensure>(() => Effect.void);

	it.each([
		[
			"its description",
			{ description: "Audit auth", taskType: "explore" },
			"Audit auth",
		],
		["its agent type", { taskType: "explore" }, "Explore Agent"],
		["a default", {}, "Claude Subagent"],
		["a default for an empty type", { taskType: "" }, "Claude Subagent"],
	])("creates the child session titled by %s", async (_name, extra, title) => {
		const ensure = ensured();
		await apply(session().ctx, openChild(extra), undefined, ensure);
		expect(ensure).toHaveBeenCalledWith({
			childSessionId: "child",
			parentSessionId: "parent",
			providerSessionId: "task-1",
			title,
		});
	});

	it("drops a child whose issuer failed", async () => {
		const ensure = ensured();
		const { ctx, events } = session({
			failedSubagentSessions: new Set(["issuer-child"]),
		});
		await expect(
			apply(
				ctx,
				openChild({
					issuer: {
						kind: "child",
						childSessionId: "issuer-child",
						taskId: "task-0",
					},
				}),
				undefined,
				ensure,
			),
		).resolves.toBeUndefined();
		expect(ctx.failedSubagentSessions?.has("child")).toBe(true);
		expect(ensure).not.toHaveBeenCalled();
		expect(events).toEqual([]);
	});

	it("marks the child failed when its session cannot be created", async () => {
		const { ctx, events } = session();
		await expect(
			apply(ctx, openChild(), undefined, () =>
				Effect.fail(new ClaudeRuntimeError({ message: "no store" })),
			),
		).resolves.toBeUndefined();
		expect(ctx.failedSubagentSessions?.has("child")).toBe(true);
		expect(events).toEqual([]);
		expect(ctx.subagentTasks?.size).toBe(0);
	});

	it("marks a parent's child busy and returns its link to publish after the route", async () => {
		const { ctx, events } = session({
			toolRunIds: new Map([["tool-1", "run-tool"]]),
			messageRunIds: new Map([["issuer-msg", "run-msg"]]),
		});
		const link = await apply(
			ctx,
			openChild({
				issuingMessageId: "issuer-msg",
				description: "Audit",
				taskType: "explore",
			}),
			undefined,
			ensured(),
		);
		expect(events).toEqual([
			expect.objectContaining({
				type: "session.status",
				sessionId: "child",
				data: { sessionId: "child", status: "busy" },
			}),
		]);
		expect(ctx.subagentTasks?.get("task-1")).toEqual({
			toolUseId: "tool-1",
			parentMessageId: "issuer-msg",
			description: "Audit",
			subagentType: "explore",
			childSessionId: "child",
		});
		await run(link ?? Effect.die("no link"));
		expect(events[1]).toMatchObject({
			type: "tool.running",
			sessionId: "parent",
			runId: "run-tool",
			data: {
				messageId: "issuer-msg",
				partId: "tool-1",
				metadata: {
					description: "Audit",
					subagentType: "explore",
					childSessionId: "child",
					sdkSubagentId: "task-1",
					providerTaskId: "task-1",
				},
			},
		});
	});

	it.each([
		[
			"the issuing message's run",
			{ messageRunIds: new Map([["issuer-msg", "run-msg"]]) },
			{ issuingMessageId: "issuer-msg" },
			"issuer-msg",
			"run-msg",
		],
		[
			"the last assistant message",
			{ lastAssistantUuid: "last" },
			{},
			"last",
			undefined,
		],
		["no message", {}, {}, "", undefined],
	])("links a parent's child under %s", async (_name, overrides, extra, messageId, runId) => {
		const { ctx, events } = session(overrides);
		const link = await apply(ctx, openChild(extra));
		await run(link ?? Effect.die("no link"));
		expect(events[1]).toMatchObject({
			data: { messageId, metadata: { childSessionId: "child" } },
		});
		expect(events[1]?.runId).toBe(runId);
	});

	it("links a nested child on its issuer at once", async () => {
		const { ctx, events } = session({ lastAssistantUuid: "last" });
		const issuer = {
			kind: "child",
			childSessionId: "issuer-child",
			taskId: "task-0",
		};
		await expect(apply(ctx, openChild({ issuer }))).resolves.toBeUndefined();
		expect(shape(events)).toEqual([
			["session.status", "child", undefined],
			["tool.running", "issuer-child", undefined],
		]);
		expect(events[1]?.data).toMatchObject({ messageId: "" });
		expect(ctx.subagentTasks?.get("task-1")).toMatchObject({
			parentTaskId: "task-0",
		});
	});

	it("logs a link that fails to publish", async () => {
		const { ctx, push } = session();
		push.mockImplementation(() =>
			Effect.fail(
				partialFake<Parameters<typeof Effect.fail>[0]>(
					new Error("down"),
				) as never,
			),
		);
		const link = await apply(
			ctx,
			openChild({
				issuer: {
					kind: "child",
					childSessionId: "issuer-child",
					taskId: "task-0",
				},
			}),
		);
		expect(link).toBeUndefined();
		warn.mockClear();
		const parentLink = await apply(ctx, openChild());
		await expect(run(parentLink ?? Effect.void)).resolves.toBeUndefined();
		expect(warn).toHaveBeenCalledWith(
			expect.stringMatching(
				/^Failed to push Claude subagent metadata .*: down$/,
			),
		);
	});

	it("opens a child with no sink", async () => {
		const { ctx } = session({ eventSink: undefined });
		await expect(apply(ctx, openChild())).resolves.toBeUndefined();
		expect(ctx.subagentTasks?.get("task-1")?.childSessionId).toBe("child");
	});
});

describe("startClaudeSubagentFeedEffect", () => {
	const feed = (
		ctx: ClaudeSessionContext,
		deps: Deps,
		parentClaudeSessionId: string | undefined,
	) => {
		const applied: (readonly Decision[])[] = [];
		const stop = () => {
			const live = ctx.subagentPollers?.get("task-1");
			if (live) live.active = false;
		};
		return {
			applied,
			stop,
			done: run(
				Effect.scoped(
					Effect.gen(function* () {
						yield* startClaudeSubagentFeedEffect(
							deps,
							yield* Effect.scope,
							ctx,
							{ kind: "start-feed", taskId: "task-1", childSessionId: "child" },
							(decisions) =>
								Effect.sync(() => {
									applied.push(decisions);
									stop();
								}),
							parentClaudeSessionId,
						);
						const fiber = ctx.subagentPollers?.get("task-1")?.fiber;
						if (fiber) yield* Fiber.join(fiber);
					}),
				),
			),
		};
	};
	const messages = [transcript({ type: "assistant", uuid: "a1" })];

	it.each([
		["no SDK", {}, {}, "parent-sdk"],
		[
			"no parent session",
			{ subagentSdk: subagentSdk(async () => []) },
			{},
			undefined,
		],
		[
			"a stopped session",
			{ subagentSdk: subagentSdk(async () => []) },
			{ stopped: true },
			"parent-sdk",
		],
		[
			"a failed child",
			{ subagentSdk: subagentSdk(async () => []) },
			{ failedSubagentSessions: new Set(["child"]) },
			"parent-sdk",
		],
	])("starts no feed with %s", async (_name, deps, overrides, parent) => {
		const { ctx } = session(overrides);
		await feed(ctx, deps, parent).done;
		expect(ctx.subagentPollers).toBeUndefined();
	});

	it("feeds the child's transcript to ownership until it stops", async () => {
		const { ctx } = session();
		const inputs = owning(ctx, () => [route(answer)]);
		const getSubagentMessages = vi.fn<GetMessages>(async () => messages);
		const { applied, done } = feed(
			ctx,
			{
				subagentSdk: subagentSdk(getSubagentMessages),
				subagentPollIntervalMs: 0,
			},
			"parent-sdk",
		);
		await done;
		expect(getSubagentMessages).toHaveBeenCalledExactlyOnceWith(
			"parent-sdk",
			"task-1",
			{ dir: "/ws", configDir },
		);
		expect(inputs).toEqual([
			{ kind: "transcript", taskId: "task-1", messages },
		]);
		expect(applied).toEqual([[route(answer)]]);
		expect(ctx.subagentPollers?.get("task-1")).toMatchObject({
			sdkSubagentId: "task-1",
			childSessionId: "child",
			parentClaudeSessionId: "parent-sdk",
			active: false,
		});
	});

	it("keeps polling after a failed or timed-out read", async () => {
		const { ctx } = session();
		const inputs = owning(ctx);
		const getSubagentMessages = vi
			.fn<GetMessages>()
			.mockRejectedValueOnce(new Error("busy"))
			.mockReturnValueOnce(new Promise(() => {}))
			.mockResolvedValue(messages);
		await feed(
			ctx,
			{
				subagentSdk: subagentSdk(getSubagentMessages),
				subagentPollIntervalMs: 0,
				subagentPollTimeoutMs: 1,
			},
			"parent-sdk",
		).done;
		expect(getSubagentMessages).toHaveBeenCalledTimes(3);
		expect(inputs).toHaveLength(1);
	});

	it("drops a read that returns after the feed stops", async () => {
		const { ctx } = session();
		const inputs = owning(ctx);
		const { done, stop } = feed(
			ctx,
			{
				subagentSdk: subagentSdk(async () => {
					stop();
					return messages;
				}),
				subagentPollIntervalMs: 0,
			},
			"parent-sdk",
		);
		await done;
		expect(inputs).toEqual([]);
	});
});

describe("finalReadClaudeSubagentFeedEffect", () => {
	const read = (
		ctx: ClaudeSessionContext,
		deps: Deps = {},
		applied: (readonly Decision[])[] = [],
	) =>
		run(
			finalReadClaudeSubagentFeedEffect(deps, ctx, finalRead, (decisions) =>
				Effect.sync(() => {
					applied.push(decisions);
				}),
			),
		);

	it("publishes idle and settles only the child's runs without a poller", async () => {
		const { ctx, events } = session({
			subagentRunIds: new Map([
				["child", "run-1"],
				["other", "run-2"],
			]),
		});
		ctx.subagentTasks?.set("task-1", {
			toolUseId: "tool-1",
			childSessionId: "child",
			outcome: "completed",
		});
		await read(ctx);
		expect(shape(events)).toEqual([
			["session.status", "child", undefined],
			["turn.completed", "child", "run-1"],
		]);
		expect(events[0]?.data).toEqual({ sessionId: "child", status: "idle" });
		expect([...(ctx.subagentRunIds ?? [])]).toEqual([["other", "run-2"]]);
	});

	it("stops the child's poller and reads its transcript once more", async () => {
		const fiber = Effect.runFork(Effect.never);
		const live = poller({ fiber });
		const { ctx } = session({ subagentPollers: new Map([["task-1", live]]) });
		const inputs = owning(ctx, () => [route(answer)]);
		const applied: (readonly Decision[])[] = [];
		const messages = [transcript({ type: "assistant", uuid: "a1" })];
		await read(
			ctx,
			{ subagentSdk: subagentSdk(async () => messages) },
			applied,
		);
		expect(live.active).toBe(false);
		expect(ctx.subagentPollers?.size).toBe(0);
		expect(fiber.pollUnsafe()).toBeDefined();
		expect(inputs).toEqual([
			{ kind: "transcript", taskId: "task-1", messages },
		]);
		expect(applied).toEqual([[route(answer)]]);
	});

	it("skips the last read without an SDK", async () => {
		const { ctx } = session({
			subagentPollers: new Map([["task-1", poller()]]),
		});
		const inputs = owning(ctx);
		await read(ctx);
		expect(ctx.subagentPollers?.size).toBe(0);
		expect(inputs).toEqual([]);
	});

	it("logs a failed last read and still settles the child's run", async () => {
		const { ctx, events } = session({
			subagentPollers: new Map([["task-1", poller()]]),
			subagentRunIds: new Map([["child", "run-1"]]),
		});
		warn.mockClear();
		await expect(
			read(ctx, {
				subagentSdk: subagentSdk(async () => {
					throw new Error("gone");
				}),
			}),
		).resolves.toBeUndefined();
		expect(shape(events)).toEqual([
			["session.status", "child", undefined],
			["turn.interrupted", "child", "run-1"],
		]);
		expect(warn).toHaveBeenCalledWith(
			expect.stringMatching(/^Final Claude subagent poll failed .*: gone$/),
		);
	});

	it.each([
		["hangs", () => Effect.never],
		["fails", () => Effect.fail(new Error("down") as never)],
	])("finishes when a run settlement %s", async (_name, settle) => {
		const { ctx, push } = session({
			subagentRunIds: new Map([["child", "run-1"]]),
		});
		push.mockImplementation((event) =>
			event.type === "session.status" ? Effect.void : settle(),
		);
		await expect(
			read(ctx, { subagentPollTimeoutMs: 1 }),
		).resolves.toBeUndefined();
		expect(ctx.subagentRunIds?.size).toBe(0);
	});

	it("publishes nothing without a sink", async () => {
		const { ctx } = session({
			eventSink: undefined,
			subagentRunIds: new Map([["child", "run-1"]]),
		});
		await expect(read(ctx)).resolves.toBeUndefined();
		expect(ctx.subagentRunIds?.size).toBe(0);
	});
});

describe("endClaudeMessageOwnershipEffect", () => {
	it("publishes idle first, then reads children and closes every run", async () => {
		const reading = poller();
		const idle = poller({
			sdkSubagentId: "task-2",
			childSessionId: "child-2",
			fiber: Effect.runFork(Effect.never),
		});
		const { ctx, events } = session({
			stopped: true,
			resumeSessionId: "resume-sdk",
			subagentPollers: new Map([
				["task-1", reading],
				["task-2", idle],
			]),
			subagentRunIds: new Map([["child-3", "run-3"]]),
		});
		const inputs = owning(ctx, (input) =>
			input.kind === "end"
				? [finalRead, { kind: "drop", message: answer, reason: "ended" }]
				: [route(prompt)],
		);
		await run(
			endClaudeMessageOwnershipEffect(
				{ subagentSdk: subagentSdk(async () => []) },
				ctx,
			),
		);
		expect(inputs).toEqual([
			{ kind: "end" },
			{ kind: "transcript", taskId: "task-1", messages: [] },
		]);
		const childRun = events.find(
			(event) => event.type === "run.started",
		)?.runId;
		expect(shape(events)).toEqual([
			["session.status", "child", undefined],
			["session.status", "child", undefined],
			["message.created", "child", childRun],
			["run.started", "child", childRun],
			["text.delta", "child", childRun],
			["turn.interrupted", "child", childRun],
			["turn.interrupted", "child-3", "run-3"],
		]);
		expect([reading.active, idle.active]).toEqual([false, false]);
		expect(ctx.subagentPollers?.size).toBe(0);
		expect(idle.fiber?.pollUnsafe()).toBeDefined();
		expect(ctx.subagentRunsClosed).toBe(true);
		expect(ctx.subagentRunIds?.size).toBe(0);
	});

	it("gives up on a slow final read after its budget, closing every run", async () => {
		const { ctx, events } = session({
			subagentPollers: new Map([["task-1", poller()]]),
			subagentRunIds: new Map([["child", "run-1"]]),
		});
		owning(ctx, (input) => (input.kind === "end" ? [finalRead] : []));
		await expect(
			run(
				endClaudeMessageOwnershipEffect(
					{
						subagentSdk: subagentSdk(() => new Promise(() => {})),
						subagentPollTimeoutMs: 5,
					},
					ctx,
				),
			),
		).resolves.toBeUndefined();
		expect(ctx.subagentRunsClosed).toBe(true);
		expect(ctx.subagentPollers?.size).toBe(0);
		expect(events.filter((event) => event.runId === "run-1")).toHaveLength(1);
	});

	it("gives up on ownership admission after the shared budget, closing every run", async () => {
		const { ctx, events } = session({
			subagentPollers: new Map([["task-1", poller()]]),
			subagentRunIds: new Map([["child", "run-1"]]),
			messageOwnershipPermit: Semaphore.makeUnsafe(0),
		});
		const inputs = owning(ctx, () => []);
		await expect(
			run(endClaudeMessageOwnershipEffect({ subagentPollTimeoutMs: 5 }, ctx)),
		).resolves.toBeUndefined();
		expect(inputs).toEqual([]);
		expect(ctx.subagentRunsClosed).toBe(true);
		expect(ctx.subagentPollers?.size).toBe(0);
		expect(events.filter((event) => event.runId === "run-1")).toHaveLength(1);
	});

	it("ends with no ownership or pollers", async () => {
		const { ctx, events } = session();
		await run(endClaudeMessageOwnershipEffect({}, ctx));
		expect(events).toEqual([]);
		expect(ctx.subagentRunsClosed).toBe(true);
	});
});
