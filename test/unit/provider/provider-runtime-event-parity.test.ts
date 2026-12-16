import { describe, expect, it } from "vitest";
import {
	decodeProviderRuntimeEvent,
	type ProviderRuntimeEvent,
} from "../../../src/lib/contracts/providers/provider-runtime-event.js";
import type { CanonicalEvent } from "../../../src/lib/persistence/events.js";
import type { ProviderRuntimeDomainMapperState } from "../../../src/lib/provider/provider-runtime-event-to-domain.js";
import {
	emptyProviderRuntimeDomainMapperState,
	translateProviderRuntimeEventToDomain,
} from "../../../src/lib/provider/provider-runtime-event-to-domain.js";
import { makeEffectProjectionHarness } from "../../helpers/effect-projection-harness.js";

const BASE_EVENT = {
	providerId: "claude",
	sessionId: "session-123",
	createdAt: "2026-05-19T00:00:00.000Z",
	rawSource: {
		kind: "claude.sdk.message",
		providerMessageType: "assistant",
	},
	providerRefs: {
		providerSessionId: "provider-session-123",
		providerMessageId: "provider-message-123",
		providerTurnId: "provider-turn-123",
		providerToolUseId: "provider-tool-123",
		providerRequestId: "provider-request-123",
		providerTaskId: "provider-task-123",
		parentProviderTaskId: "parent-provider-task-123",
	},
} as const;

function runtimeEvent(event: Record<string, unknown>): ProviderRuntimeEvent {
	return decodeProviderRuntimeEvent({
		...BASE_EVENT,
		...event,
	});
}

function foldRuntimeEvents(
	events: readonly ProviderRuntimeEvent[],
	initialState: ProviderRuntimeDomainMapperState = emptyProviderRuntimeDomainMapperState,
): {
	readonly events: readonly CanonicalEvent[];
	readonly state: ProviderRuntimeDomainMapperState;
} {
	let state = initialState;
	const mappedEvents: CanonicalEvent[] = [];
	for (const event of events) {
		const result = translateProviderRuntimeEventToDomain(event, state);
		mappedEvents.push(...result.events);
		state = result.state;
	}
	return { events: mappedEvents, state };
}

function stateEntries(state: ProviderRuntimeDomainMapperState) {
	return {
		currentAssistantMessageIds: [...state.currentAssistantMessageIds.entries()],
		itemMessageIds: [...state.itemMessageIds.entries()],
		startedToolPartIds: [...state.startedToolPartIds.values()],
	};
}

describe("translateProviderRuntimeEventToDomain", () => {
	it.each([
		"claude",
		"codex",
		"opencode",
		"cursor",
	])("preserves %s Tool File Change through completion and snapshots", (providerId) => {
		const fileChanges = [
			{ path: "new.txt", kind: "add", after: "new" },
			{ path: "edited.txt", kind: "update", before: "old", after: "new" },
			{ path: "removed.txt", kind: "delete", before: "removed" },
			{
				path: "moved.txt",
				kind: "move",
				oldPath: "original.txt",
				patch: "patch",
			},
		];
		const completed = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "tool-file-changes",
				type: "tool.completed",
				providerId,
				data: {
					messageId: "message",
					partId: "tool",
					result: "done",
					duration: 1,
					outcome: "succeeded",
					fileChanges,
				},
			}),
		);
		expect(
			completed.events.find(({ type }) => type === "tool.completed")?.data,
		).toMatchObject({ fileChanges });
		const snapshot = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "snapshot-file-changes",
				type: "message.snapshot",
				providerId,
				data: {
					messageId: "message",
					digest: "snapshot",
					message: {
						id: "message",
						sessionID: BASE_EVENT.sessionId,
						role: "assistant",
						parts: [
							{
								id: "tool",
								type: "tool",
								tool: "Edit",
								state: { status: "completed", fileChanges },
							},
						],
					},
				},
			}),
		);
		expect(snapshot.events[0]?.data).toMatchObject({
			message: { parts: [{ state: { fileChanges } }] },
		});
	});

	it.each([
		"succeeded",
		"failed",
		"stopped",
	] as const)("preserves the typed %s tool outcome", (outcome) => {
		const { events } = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "tool-outcome",
				type: "tool.completed",
				data: {
					messageId: "message",
					partId: "tool",
					result: "result",
					duration: 1,
					outcome,
				},
			}),
		);
		expect(
			events.find(({ type }) => type === "tool.completed")?.data,
		).toMatchObject({ outcome });
	});

	it("retains accepted run ownership and input identity without inferring an owner", () => {
		const accepted = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "run-accepted",
				type: "run.started",
				runId: "run-active",
				data: { inputId: "steer-1", requestedRunId: "run-reserved" },
			}),
		);
		expect(accepted.events).toMatchObject([
			{
				type: "run.started",
				metadata: { runId: "run-active" },
				data: { inputId: "steer-1", requestedRunId: "run-reserved" },
			},
		]);
		const terminal = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "run-complete",
				type: "turn.completed",
				runId: "run-active",
				data: { messageId: "assistant-1" },
			}),
		);
		expect(terminal.events[0]?.metadata).toEqual({ runId: "run-active" });
		const unowned = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "unplaced",
				type: "turn.completed",
				data: { messageId: "assistant-2" },
			}),
		);
		expect(unowned.events[0]?.metadata).not.toHaveProperty("runId");
	});
	it.each([
		"claude.sdk.message",
		"opencode.sse",
		"opencode.rest",
		"claude.subagent.transcript",
	])("persists only metadata with readers for %s", (kind) => {
		const { events } = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "compact-metadata",
				type: "message.created",
				providerId: kind.startsWith("opencode") ? "opencode" : "claude",
				rawSource: { kind },
				metadata: { source: "test-source" },
				data: { messageId: "message-1", role: "assistant" },
			}),
		);

		expect(events).toHaveLength(1);
		expect(events[0]?.metadata).toEqual({
			source: "test-source",
			...(kind === "opencode.rest" || kind === "claude.subagent.transcript"
				? { rawSource: kind }
				: {}),
		});
		expect(events[0]?.metadata).not.toHaveProperty("providerRuntimeEventId");
	});

	it.each([
		"text.delta",
		"thinking.delta",
	])("emits the first empty %s to open its part and drops later empty deltas", (type) => {
		const event = runtimeEvent({
			eventId: "first-empty-delta",
			type,
			data: { messageId: "message-1", partId: "part-1", text: "" },
		});
		const first = translateProviderRuntimeEventToDomain(event);
		expect(first.events).toMatchObject([
			{
				type,
				data: { messageId: "message-1", partId: "part-1", text: "" },
			},
		]);
		const repeated = translateProviderRuntimeEventToDomain(event, first.state);
		expect(repeated.events).toEqual([]);
		expect(repeated.state).toBe(first.state);
	});

	it("preserves projected part order when initially empty text grows after thinking", async () => {
		const harness = makeEffectProjectionHarness();
		try {
			await harness.ingestBatch([
				runtimeEvent({
					eventId: "session-created",
					type: "session.created",
					data: { title: "Child", providerSessionId: "sdk-child" },
				}),
				runtimeEvent({
					eventId: "message-created",
					type: "message.created",
					data: { messageId: "message-1", role: "assistant" },
				}),
				runtimeEvent({
					eventId: "empty-text",
					type: "text.delta",
					data: { messageId: "message-1", partId: "text-1", text: "" },
				}),
				runtimeEvent({
					eventId: "thinking-start",
					type: "thinking.start",
					data: { messageId: "message-1", partId: "thinking-1" },
				}),
				runtimeEvent({
					eventId: "thinking-delta",
					type: "thinking.delta",
					data: {
						messageId: "message-1",
						partId: "thinking-1",
						text: "Reasoning",
					},
				}),
				runtimeEvent({
					eventId: "thinking-end",
					type: "thinking.end",
					data: { messageId: "message-1", partId: "thinking-1" },
				}),
			]);
			await harness.ingest(
				runtimeEvent({
					eventId: "grown-text",
					type: "text.delta",
					data: { messageId: "message-1", partId: "text-1", text: "Visible" },
				}),
			);
			const messages = await harness.sessionMessagesWithParts(
				BASE_EVENT.sessionId,
			);
			expect(
				messages[0]?.parts.map(({ type, text }) => ({ type, text })),
			).toEqual([
				{ type: "text", text: "Visible" },
				{ type: "thinking", text: "Reasoning" },
			]);
		} finally {
			await harness.dispose();
		}
	});

	it.each([
		{ type: "text.delta", label: "empty", data: { text: "" } },
		{ type: "text.delta", label: "missing", data: {} },
		{ type: "thinking.delta", label: "empty", data: { text: "" } },
		{ type: "thinking.delta", label: "missing", data: {} },
	])("drops $label $type without changing mapper state", ({ type, data }) => {
		const state: ProviderRuntimeDomainMapperState = {
			currentAssistantMessageIds: new Map([
				["session-123:turn-1", "message-1"],
			]),
			itemMessageIds: new Map([["session-123::part-1", "message-1"]]),
			startedToolPartIds: new Set(["session-123:tool-1"]),
		};
		const result = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "empty-delta",
				type,
				data: { messageId: "message-1", partId: "part-1", ...data },
			}),
			state,
		);
		expect(result.state).toBe(state);
		expect(result.events).toEqual([]);

		const whitespace = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "whitespace-delta",
				type,
				data: { messageId: "message-1", partId: "part-1", text: " \n" },
			}),
			result.state,
		);
		expect(whitespace.events).toMatchObject([
			{
				type,
				data: { messageId: "message-1", partId: "part-1", text: " \n" },
			},
		]);
		expect(whitespace.state).toBe(state);
	});

	it("maps runtime message.created to durable message.created with runtime metadata", () => {
		const { events, state } = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "runtime-event-1",
				type: "message.created",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					role: "assistant",
				},
			}),
		);

		expect(events).toEqual([
			expect.objectContaining({
				eventId: "runtime-event-1",
				sessionId: "session-123",
				type: "message.created",
				provider: "claude",
				createdAt: Date.parse("2026-05-19T00:00:00.000Z"),
				data: {
					messageId: "message-1",
					role: "assistant",
					sessionId: "session-123",
					turnId: "turn-1",
				},
				metadata: {},
			}),
		]);
		expect(state.currentAssistantMessageIds.get("session-123:turn-1")).toBe(
			"message-1",
		);
	});

	it("derives assistant message id from provider refs when data omits it", () => {
		const { events, state } = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "assistant-without-message-id",
				type: "message.created",
				turnId: "turn-1",
				providerRefs: {
					providerMessageId: "provider-message-1",
				},
				data: {
					role: "assistant",
				},
			}),
		);

		expect(events).toEqual([
			expect.objectContaining({
				type: "message.created",
				data: expect.objectContaining({
					messageId: "provider-message-1",
				}),
			}),
		]);
		expect(state.currentAssistantMessageIds.get("session-123:turn-1")).toBe(
			"provider-message-1",
		);
	});

	it("stores a liveness heartbeat for the silence deadline to read (D64)", () => {
		expect(
			translateProviderRuntimeEventToDomain(
				runtimeEvent({ eventId: "alive-1", type: "provider.alive", data: {} }),
			).events.map(({ type, data }) => ({ type, data })),
		).toEqual([{ type: "provider.alive", data: {} }]);
	});

	it("maps assistant text deltas to durable text.delta", () => {
		const { events } = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "runtime-event-2",
				type: "text.delta",
				data: {
					messageId: "message-1",
					text: "hello",
				},
			}),
		);

		expect(events).toEqual([
			expect.objectContaining({
				eventId: "runtime-event-2",
				sessionId: "session-123",
				type: "text.delta",
				provider: "claude",
				data: {
					messageId: "message-1",
					partId: "message-1:text",
					text: "hello",
				},
				metadata: {},
			}),
		]);
	});

	it("maps reasoning lifecycle to thinking start, delta, and end", () => {
		const sequence = [
			runtimeEvent({
				eventId: "message-start",
				type: "message.created",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					role: "assistant",
				},
			}),
			runtimeEvent({
				eventId: "reasoning-start",
				type: "thinking.start",
				turnId: "turn-1",
				data: {
					partId: "reasoning-1",
				},
			}),
			runtimeEvent({
				eventId: "reasoning-delta",
				type: "thinking.delta",
				turnId: "turn-1",
				data: {
					partId: "reasoning-1",
					text: "thinking",
				},
			}),
			runtimeEvent({
				eventId: "reasoning-end",
				type: "thinking.end",
				turnId: "turn-1",
				data: {
					partId: "reasoning-1",
				},
			}),
		];
		const result = foldRuntimeEvents(sequence);
		const replay = foldRuntimeEvents(sequence);

		expect(result.events).toEqual(replay.events);
		expect(stateEntries(result.state)).toEqual(stateEntries(replay.state));
		expect(result.events.map((event) => event.type)).toEqual([
			"message.created",
			"thinking.start",
			"thinking.delta",
			"thinking.end",
		]);
		expect(result.events.slice(1).map((event) => event.data)).toEqual([
			{
				messageId: "message-1",
				partId: "reasoning-1",
			},
			{
				messageId: "message-1",
				partId: "reasoning-1",
				text: "thinking",
			},
			{
				messageId: "message-1",
				partId: "reasoning-1",
			},
		]);
	});

	it("maps tool lifecycle to tool started, running, and completed", () => {
		const sequence = [
			runtimeEvent({
				eventId: "message-start",
				type: "message.created",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					role: "assistant",
				},
			}),
			runtimeEvent({
				eventId: "tool-start",
				type: "tool.started",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					partId: "tool-1",
					toolName: "Bash",
					callId: "provider-tool-123",
					input: { command: "pnpm test" },
				},
			}),
			runtimeEvent({
				eventId: "tool-update",
				type: "tool.running",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					partId: "tool-1",
					metadata: {
						status: "inProgress",
						input: { command: "pnpm test" },
					},
				},
			}),
			runtimeEvent({
				eventId: "tool-complete",
				type: "tool.completed",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					partId: "tool-1",
					result: { exitCode: 0, text: "ok" },
					duration: 12,
					metadata: { sessionId: "ses-child" },
				},
			}),
		];
		const result = foldRuntimeEvents(sequence);
		const replay = foldRuntimeEvents(sequence);
		const [, started, running, completed] = result.events;

		expect(result.events).toEqual(replay.events);
		expect(stateEntries(result.state)).toEqual(stateEntries(replay.state));
		expect(started).toEqual(
			expect.objectContaining({
				eventId: "tool-start",
				type: "tool.started",
				data: {
					messageId: "message-1",
					partId: "tool-1",
					toolName: "Bash",
					callId: "provider-tool-123",
					input: { tool: "Bash", command: "pnpm test" },
				},
				metadata: expect.objectContaining({ schemaVersion: 3 }),
			}),
		);
		expect(running).toEqual(
			expect.objectContaining({
				eventId: "tool-update",
				type: "tool.running",
				data: {
					messageId: "message-1",
					partId: "tool-1",
					metadata: {
						status: "inProgress",
						input: { command: "pnpm test" },
					},
				},
			}),
		);
		expect(completed).toEqual(
			expect.objectContaining({
				eventId: "tool-complete",
				type: "tool.completed",
				data: {
					messageId: "message-1",
					partId: "tool-1",
					result: { exitCode: 0, text: "ok" },
					duration: 12,
					metadata: { sessionId: "ses-child" },
				},
			}),
		);
	});

	it("passes refreshed tool input through tool.running and tool.completed", () => {
		const sequence = [
			runtimeEvent({
				eventId: "skill-start",
				type: "tool.started",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					partId: "skill-1",
					toolName: "Skill",
					callId: "call-skill-1",
					input: { tool: "Skill", name: "" },
				},
			}),
			runtimeEvent({
				eventId: "skill-running",
				type: "tool.running",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					partId: "skill-1",
					input: { tool: "Skill", name: "commit" },
					callId: "call-skill-1",
					toolName: "Skill",
				},
			}),
			runtimeEvent({
				eventId: "skill-complete",
				type: "tool.completed",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					partId: "skill-1",
					result: "done",
					duration: 10,
					input: { tool: "Skill", name: "commit" },
				},
			}),
		];
		const [, running, completed] = foldRuntimeEvents(sequence).events;

		expect(running).toEqual(
			expect.objectContaining({
				type: "tool.running",
				data: {
					messageId: "message-1",
					partId: "skill-1",
					input: { tool: "Skill", name: "commit" },
					callId: "call-skill-1",
					toolName: "Skill",
				},
			}),
		);
		expect(completed).toEqual(
			expect.objectContaining({
				type: "tool.completed",
				data: {
					messageId: "message-1",
					partId: "skill-1",
					result: "done",
					duration: 10,
					input: { tool: "Skill", name: "commit" },
				},
			}),
		);
	});

	it("maps runtime file.attached to durable file.attached", () => {
		const source = { attachmentHash: "a".repeat(64), mime: "image/png" };
		const { events } = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "file-attached",
				type: "file.attached",
				data: {
					messageId: "message-1",
					partId: "file-1",
					mime: "image/png",
					filename: "screenshot.png",
					source,
				},
			}),
		);

		expect(events).toEqual([
			expect.objectContaining({
				eventId: "file-attached",
				type: "file.attached",
				data: {
					messageId: "message-1",
					partId: "file-1",
					mime: "image/png",
					filename: "screenshot.png",
					source,
				},
			}),
		]);
	});

	it("synthesizes tool.started before tool.completed when completion arrives without prior tool start", () => {
		const sequence = [
			runtimeEvent({
				eventId: "message-start",
				type: "message.created",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					role: "assistant",
				},
			}),
			runtimeEvent({
				eventId: "tool-complete-without-start",
				type: "tool.completed",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					partId: "tool-1",
					toolName: "Bash",
					callId: "provider-tool-1",
					input: { command: "pnpm test" },
					result: { exitCode: 0, text: "ok" },
					duration: 0,
				},
			}),
		];

		const result = foldRuntimeEvents(sequence);
		const replay = foldRuntimeEvents(sequence);
		const [, started, completed] = result.events;

		expect(result.events).toEqual(replay.events);
		expect(started).toEqual(
			expect.objectContaining({
				eventId: "tool-complete-without-start:tool.started",
				type: "tool.started",
				data: {
					messageId: "message-1",
					partId: "tool-1",
					toolName: "Bash",
					callId: "provider-tool-1",
					input: { tool: "Bash", command: "pnpm test" },
				},
			}),
		);
		expect(completed).toEqual(
			expect.objectContaining({
				eventId: "tool-complete-without-start",
				type: "tool.completed",
				data: {
					messageId: "message-1",
					partId: "tool-1",
					result: { exitCode: 0, text: "ok" },
					duration: 0,
				},
			}),
		);
	});

	it("maps terminal turn events using the current assistant message when needed", () => {
		const sequence = [
			runtimeEvent({
				eventId: "message-start",
				type: "message.created",
				turnId: "turn-1",
				data: {
					messageId: "message-1",
					role: "assistant",
				},
			}),
			runtimeEvent({
				eventId: "turn-complete",
				type: "turn.completed",
				turnId: "turn-1",
				data: {
					durationMs: 1250,
					cost: 0.42,
					tokens: {
						input: 10,
						output: 20,
						cacheRead: 3,
						cacheWrite: 4,
					},
				},
			}),
			runtimeEvent({
				eventId: "runtime-error",
				type: "turn.error",
				turnId: "turn-1",
				data: {
					message: "Rate limit exceeded",
					code: "rate_limit",
				},
			}),
		];
		const result = foldRuntimeEvents(sequence);
		const replay = foldRuntimeEvents(sequence);
		const [, completed, error] = result.events;

		expect(result.events).toEqual(replay.events);
		expect(completed).toEqual(
			expect.objectContaining({
				eventId: "turn-complete",
				type: "turn.completed",
				data: {
					messageId: "message-1",
					cost: 0.42,
					tokens: {
						input: 10,
						output: 20,
						cacheRead: 3,
						cacheWrite: 4,
					},
					duration: 1250,
				},
			}),
		);
		expect(error).toEqual(
			expect.objectContaining({
				eventId: "runtime-error",
				type: "turn.error",
				data: {
					messageId: "message-1",
					error: "Rate limit exceeded",
					code: "rate_limit",
				},
			}),
		);
	});

	it("maps all model resolution ids without normalization", () => {
		const { events } = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "model-resolved",
				type: "turn.model_resolved",
				turnId: "turn-1",
				data: {
					requestedModel: "sonnet",
					expectedModel: "claude-sonnet-5[1m]",
					actualModel: "claude-fable-5",
				},
			}),
		);

		expect(events).toEqual([
			expect.objectContaining({
				eventId: "model-resolved",
				type: "turn.model_resolved",
				data: {
					requestedModel: "sonnet",
					expectedModel: "claude-sonnet-5[1m]",
					actualModel: "claude-fable-5",
				},
			}),
		]);
	});

	it("maps session, permission, and question events without provider-specific payload fields", () => {
		const sequence = [
			runtimeEvent({
				eventId: "title-update",
				type: "session.renamed",
				data: {
					title: "New session title",
				},
			}),
			runtimeEvent({
				eventId: "permission-opened",
				type: "permission.asked",
				data: {
					id: "permission-1",
					toolName: "Bash",
					input: { command: "pnpm test" },
				},
			}),
			runtimeEvent({
				eventId: "permission-resolved",
				type: "permission.resolved",
				data: {
					id: "permission-1",
					decision: "always",
				},
			}),
			runtimeEvent({
				eventId: "question-opened",
				type: "question.asked",
				data: {
					id: "question-1",
					questions: [{ id: "target", question: "Which target?" }],
				},
			}),
			runtimeEvent({
				eventId: "question-resolved",
				type: "question.resolved",
				data: {
					id: "question-1",
					answers: {
						target: "unit",
					},
				},
			}),
		];

		const result = foldRuntimeEvents(sequence);
		const permission = result.events.find(
			(event) => event.type === "permission.asked",
		);
		const question = result.events.find(
			(event) => event.type === "question.asked",
		);
		expect(permission?.data.id).toBeTypeOf("string");
		expect(permission?.data.id).not.toBe("permission-1");
		expect(question?.data.id).toBeTypeOf("string");
		expect(question?.data.id).not.toBe("question-1");

		expect(result.events.map((event) => event.type)).toEqual([
			"session.renamed",
			"permission.asked",
			"permission.resolved",
			"question.asked",
			"question.resolved",
		]);
		expect(result.events.map((event) => event.data)).toEqual([
			{
				sessionId: "session-123",
				title: "New session title",
			},
			{
				id: permission?.data.id,
				providerRequestId: "permission-1",
				sessionId: "session-123",
				toolName: "Bash",
				input: { command: "pnpm test" },
			},
			{
				id: permission?.data.id,
				providerRequestId: "permission-1",
				decision: "always",
			},
			{
				id: question?.data.id,
				providerRequestId: "question-1",
				sessionId: "session-123",
				questions: [{ id: "target", question: "Which target?" }],
			},
			{
				id: question?.data.id,
				providerRequestId: "question-1",
				answers: { target: "unit" },
			},
		]);
	});

	it.each([
		["unknown-value", "reject"],
		["deny", "reject"],
		["denied", "reject"],
		["declined", "reject"],
		["cancelled", "reject"],
		["canceled", "reject"],
		["no", "reject"],
		["false", "reject"],
		["allow", "once"],
		["allowed", "once"],
		["once", "once"],
		["always", "always"],
	] as const)("maps permission decision %s to %s", (providerDecision, expectedDecision) => {
		const { events } = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: `permission-${providerDecision}`,
				type: "permission.resolved",
				data: {
					id: "permission-1",
					decision: providerDecision,
				},
			}),
		);

		expect(events).toEqual([
			expect.objectContaining({
				type: "permission.resolved",
				data: {
					id: "permission-1",
					providerRequestId: "permission-1",
					decision: expectedDecision,
				},
			}),
		]);
	});

	it("uses a deterministic zero timestamp for invalid createdAt strings", () => {
		const { events } = translateProviderRuntimeEventToDomain(
			runtimeEvent({
				eventId: "runtime-event-invalid-date",
				type: "message.created",
				createdAt: "not-a-date",
				data: {
					messageId: "message-1",
					role: "assistant",
				},
			}),
		);

		expect(events[0]?.createdAt).toBe(0);
	});
});

// ADR-0017: a version 3 tool event carries the tool's closed outcome, which the projector maps 1:1.
// Below 3 (stored before, or a provider not yet migrated) the projector keeps the legacy rule.
// How it could fail: a Claude event is not stamped, so its outcome is judged again; the decoder
// still fills a missing outcome; stopped is dropped on the way; a launch receipt ends its row; a
// resultless outcome is refused by the legacy guard or wipes the receipt; a legacy isError is lost.
describe("Tool Outcome", () => {
	const tool = (
		providerId: string,
		partId: string,
		events: readonly Record<string, unknown>[],
	) => [
		runtimeEvent({
			eventId: `${partId}-start`,
			type: "tool.started",
			providerId,
			data: {
				messageId: "message-1",
				partId,
				toolName: "Bash",
				callId: partId,
				input: { command: "sleep 8" },
			},
		}),
		...events.map((event, index) =>
			runtimeEvent({
				eventId: `${partId}-${index}`,
				providerId,
				...event,
				data: {
					messageId: "message-1",
					partId,
					...(event["data"] as Record<string, unknown>),
				},
			}),
		),
	];
	const project = async (events: readonly ProviderRuntimeEvent[]) => {
		const harness = makeEffectProjectionHarness();
		try {
			await harness.ingestBatch([
				runtimeEvent({
					eventId: "session-created",
					type: "session.created",
					data: { title: "Tools", providerSessionId: "sdk" },
				}),
				runtimeEvent({
					eventId: "message-created",
					type: "message.created",
					data: { messageId: "message-1", role: "assistant" },
				}),
				...events,
			]);
			return await harness.query<{
				id: string;
				status: string | null;
				ended: number;
				result: string | null;
				result_bytes: number | null;
			}>(
				"SELECT id, status, ended_at IS NOT NULL AS ended, result, result_bytes FROM message_parts WHERE type = 'tool' ORDER BY id",
			);
		} finally {
			await harness.dispose();
		}
	};

	it("stamps version 3 on every Claude tool event and leaves other providers below it", () => {
		const versions = (providerId: string) =>
			foldRuntimeEvents(
				tool(providerId, "tool-1", [
					{ type: "tool.running", data: { result: "Launched" } },
					{
						type: "tool.completed",
						data: { result: "ok", duration: 0, outcome: "succeeded" },
					},
				]),
			).events.map(({ type, metadata }) => [type, metadata.schemaVersion]);
		expect(versions("claude")).toEqual([
			["tool.started", 3],
			["tool.running", 3],
			["tool.completed", 3],
		]);
		expect(versions("codex")).toEqual([
			["tool.started", 2],
			["tool.running", undefined],
			["tool.completed", undefined],
		]);
	});

	it.each([
		["succeeded", "completed"],
		["failed", "error"],
		["stopped", "stopped"],
	] as const)("ends a Claude tool whose outcome is %s with status %s", async (outcome, status) => {
		expect(
			await project(
				tool("claude", "tool-1", [
					{
						type: "tool.completed",
						// A backgrounded tool's own outcome is its end, whatever its metadata says.
						data: {
							result: "done",
							duration: 1,
							outcome,
							metadata: { backgrounded: true, isError: true },
						},
					},
				]),
			),
		).toMatchObject([{ id: "tool-1", status, ended: 1, result: '"done"' }]);
	});

	it("keeps a Claude launch receipt open, cut like a result, until the task's outcome ends it", async () => {
		const receipt = `Command running in background ${"x".repeat(2_000)}`;
		const launched = tool("claude", "tool-1", [
			{ type: "tool.running", data: { result: receipt } },
			{
				type: "tool.completed",
				data: { result: null, duration: 0, outcome: "failed" },
			},
		]);
		const [open] = await project(launched.slice(0, -1));
		expect(open).toMatchObject({ status: null, ended: 0 });
		expect(JSON.parse(open?.result ?? "null")).toBe(receipt.slice(0, 2_000));
		expect(open?.result_bytes).toBe(receipt.length);
		expect(await project(launched)).toEqual([
			{ ...open, status: "error", ended: 1 },
		]);
	});

	it("fills only the status of an ended Claude tool on a later resultless outcome", async () => {
		expect(
			await project(
				tool("claude", "tool-1", [
					{
						type: "tool.completed",
						data: { result: "first", duration: 0, outcome: "succeeded" },
					},
					{
						type: "tool.completed",
						data: { result: null, duration: 0, outcome: "stopped" },
					},
				]),
			),
		).toMatchObject([{ status: "stopped", ended: 1, result: '"first"' }]);
	});

	it("keeps the legacy rule below version 3: isError fails, a backgrounded receipt stays open, its task outcome ends it", async () => {
		expect(
			await project([
				...tool("codex", "failed", [
					{
						type: "tool.completed",
						data: { result: "boom", duration: 0, metadata: { isError: true } },
					},
				]),
				...tool("codex", "receipt", [
					{ type: "tool.running", data: { metadata: { backgrounded: true } } },
					{
						type: "tool.completed",
						data: { result: "Launched", duration: 0, outcome: "succeeded" },
					},
				]),
				...tool("codex", "task", [
					{ type: "tool.running", data: { metadata: { backgrounded: true } } },
					{
						type: "tool.completed",
						data: { result: "Launched", duration: 0, outcome: "succeeded" },
					},
					{ type: "tool.running", data: { metadata: { outcome: "stopped" } } },
				]),
			]),
		).toMatchObject([
			{ id: "failed", status: "error", ended: 1 },
			{ id: "receipt", status: null, ended: 0, result: '"Launched"' },
			{ id: "task", status: "stopped", ended: 1, result: '"Launched"' },
		]);
	});
});
