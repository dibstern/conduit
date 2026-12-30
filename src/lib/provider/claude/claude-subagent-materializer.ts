import { createHash } from "node:crypto";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
	ProviderRuntimeEvent,
	ProviderRuntimeEventPayloadMap,
	ProviderRuntimeEventType,
} from "../../contracts/providers/provider-runtime-event.js";
import type { CanonicalEvent, MessageRole } from "../../persistence/events.js";
import { isRecord } from "../../utils.js";
import {
	emptyProviderRuntimeDomainMapperState,
	translateProviderRuntimeEventToDomain,
} from "../provider-runtime-event-to-domain.js";
import { providerRefsFromRuntimeData } from "../provider-runtime-refs.js";
import type { ClaudeConfigDir } from "./claude-sdk-env.js";
import { runSdkInWorker } from "./claude-session-fork.js";
import { normalizeToolInput } from "./normalize-tool-input.js";

const PROVIDER = "claude" as const;

export interface ClaudeSubagentSdk {
	listSubagents(
		parentClaudeSessionId: string,
		options: {
			dir: string;
			configDir: ClaudeConfigDir;
		},
	): Promise<readonly string[]>;

	getSubagentMessages(
		parentClaudeSessionId: string,
		sdkSubagentId: string,
		options: {
			dir: string;
			configDir: ClaudeConfigDir;
		},
	): Promise<readonly SessionMessage[]>;
}

export interface ClaudeSubagentTranscriptCursor {
	readonly messageRoles: Map<string, "user" | "assistant">;
	readonly textOffsets: Map<string, number>;
	readonly thinkingOffsets?: Map<string, number>;
	readonly toolCompletions: Set<string>;
	readonly toolMessageIds?: Map<string, string>;
}

export interface ClaudeSubagentTranscriptStage {
	readonly events: ProviderRuntimeEvent[];
	readonly cursor: ClaudeSubagentTranscriptCursor;
}

type MutableClaudeSubagentTranscriptCursor = {
	messageRoles: Map<string, "user" | "assistant">;
	textOffsets: Map<string, number>;
	thinkingOffsets?: Map<string, number>;
	toolCompletions: Set<string>;
	toolMessageIds?: Map<string, string>;
};

export const defaultClaudeSubagentSdk: ClaudeSubagentSdk = {
	listSubagents: (parentClaudeSessionId, options) =>
		runSdkInWorker<readonly string[]>(
			"listSubagents",
			parentClaudeSessionId,
			options,
		),
	getSubagentMessages: (parentClaudeSessionId, sdkSubagentId, options) =>
		runSdkInWorker<readonly SessionMessage[]>(
			"getSubagentMessages",
			parentClaudeSessionId,
			options,
			sdkSubagentId,
		),
};

export function claudeSubagentSessionId(input: {
	readonly parentConduitSessionId: string;
	readonly parentClaudeSessionId: string;
	readonly sdkSubagentId: string;
}): string {
	const hash = createHash("sha256")
		.update(
			`${input.parentConduitSessionId}\0${input.parentClaudeSessionId}\0${input.sdkSubagentId}`,
		)
		.digest("hex")
		.slice(0, 24);
	return `claude-subagent-${hash}`;
}

export function cloneClaudeSubagentTranscriptCursor(
	cursor: ClaudeSubagentTranscriptCursor,
): ClaudeSubagentTranscriptCursor {
	return {
		messageRoles: new Map(cursor.messageRoles),
		textOffsets: new Map(cursor.textOffsets),
		thinkingOffsets: new Map(cursor.thinkingOffsets ?? []),
		toolCompletions: new Set(cursor.toolCompletions),
		toolMessageIds: new Map(cursor.toolMessageIds ?? []),
	};
}

/**
 * Live pollers should use stageSessionMessagesToEvents(), persist the emitted
 * events, then commit the staged cursor only after persistence succeeds.
 */
export function commitClaudeSubagentTranscriptCursor(
	target: ClaudeSubagentTranscriptCursor,
	source: ClaudeSubagentTranscriptCursor,
): void {
	if (target === source) return;
	replaceMap(target.messageRoles, source.messageRoles);
	replaceMap(target.textOffsets, source.textOffsets);
	replaceMap(getThinkingOffsets(target), getThinkingOffsets(source));
	replaceSet(target.toolCompletions, source.toolCompletions);
	replaceMap(getToolMessageIds(target), getToolMessageIds(source));
}

export function diffSessionMessagesToEvents(input: {
	readonly childSessionId: string;
	readonly messages: readonly SessionMessage[];
	readonly cursor: ClaudeSubagentTranscriptCursor;
}): CanonicalEvent[] {
	const stage = stageSessionMessagesToEvents(input);
	commitClaudeSubagentTranscriptCursor(input.cursor, stage.cursor);
	return runtimeEventsToDomain(stage.events);
}

function runtimeEventsToDomain(
	events: readonly ProviderRuntimeEvent[],
): CanonicalEvent[] {
	// Offline transcript materialization: these runtime-shaped events are staged
	// from already-fetched child-session messages, not live provider output.
	let state = emptyProviderRuntimeDomainMapperState;
	const domainEvents: CanonicalEvent[] = [];
	for (const event of events) {
		const result = translateProviderRuntimeEventToDomain(event, state);
		domainEvents.push(...result.events);
		state = result.state;
	}
	return domainEvents;
}

function providerRuntimeEvent<K extends ProviderRuntimeEventType>(
	type: K,
	sessionId: string,
	data: ProviderRuntimeEventPayloadMap[K],
	options: {
		readonly provider?: typeof PROVIDER;
		readonly createdAt: number;
		readonly startOffset?: number;
		/** The block that says a call again: two that say the same are two events. */
		readonly repeatedBy?: string;
	},
) {
	return {
		eventId: `evt_${createHash("sha256")
			.update(
				JSON.stringify([
					sessionId,
					type,
					data,
					options.startOffset ?? options.repeatedBy ?? null,
				]),
			)
			.digest("hex")
			.slice(0, 24)}`,
		type,
		providerId: options.provider ?? PROVIDER,
		sessionId,
		providerRefs: providerRefsFromRuntimeData(type, data),
		rawSource: { kind: "claude.subagent.transcript" },
		createdAt: options.createdAt,
		data,
	};
}

export function stageSessionMessagesToEvents(input: {
	readonly childSessionId: string;
	readonly messages: readonly SessionMessage[];
	readonly cursor: ClaudeSubagentTranscriptCursor;
	/** A tool whose task runs on in the background: its result is a launch receipt. */
	readonly isBackgroundLaunch?: (toolUseId: string) => boolean;
}): ClaudeSubagentTranscriptStage {
	const events: ProviderRuntimeEvent[] = [];
	const cursor = cloneClaudeSubagentTranscriptCursor(input.cursor);
	const toolMessageIds = getToolMessageIds(cursor);
	const baseCreatedAt = Date.now();
	let eventIndex = 0;
	const eventOptions = () => ({
		provider: PROVIDER,
		createdAt: baseCreatedAt + eventIndex++,
	});

	for (const message of input.messages) {
		if (message.type !== "user" && message.type !== "assistant") continue;
		const role: MessageRole = message.type;
		const messageId = message.uuid;
		const content = readContent(message.message);
		if (
			shouldCreateTranscriptMessage(role, content) &&
			!cursor.messageRoles.has(messageId)
		) {
			events.push(
				...repeatedCallEvents({
					sessionId: input.childSessionId,
					messageId,
					content,
					toolMessageIds,
					eventOptions,
				}),
			);
			// An answer belongs to the child's latest prompt, which owns its turn.
			const parentID = [...cursor.messageRoles]
				.filter(([, created]) => created === "user")
				.at(-1)?.[0];
			cursor.messageRoles.set(messageId, role);
			events.push(
				providerRuntimeEvent(
					"message.created",
					input.childSessionId,
					{
						messageId,
						role,
						sessionId: input.childSessionId,
						...(role === "assistant" && parentID ? { parentID } : {}),
					},
					eventOptions(),
				),
			);
		}

		for (const [index, block] of content.entries()) {
			appendContentBlockEvents({
				events,
				sessionId: input.childSessionId,
				messageId,
				block,
				index,
				cursor,
				toolMessageIds,
				eventOptions,
				isBackgroundLaunch: input.isBackgroundLaunch,
			});
		}
	}

	return { events, cursor };
}

/**
 * What a message says of calls another message launched. It goes before the message itself:
 * once the store holds the message, a restarted runner knows it has been read.
 */
function repeatedCallEvents(input: {
	readonly sessionId: string;
	readonly messageId: string;
	readonly content: readonly unknown[];
	readonly toolMessageIds: ReadonlyMap<string, string>;
	readonly eventOptions: () => { provider: typeof PROVIDER; createdAt: number };
}): ProviderRuntimeEvent[] {
	const { sessionId, messageId, toolMessageIds } = input;
	return input.content.flatMap((block, index) => {
		const call = readToolCall(messageId, block, index);
		const launchedBy = call && toolMessageIds.get(call.partId);
		if (!launchedBy || launchedBy === messageId) return [];
		return [
			providerRuntimeEvent(
				"tool.running",
				sessionId,
				{ messageId: launchedBy, ...call },
				{ ...input.eventOptions(), repeatedBy: `${messageId}-${index}` },
			),
		];
	});
}

function readContent(message: unknown): readonly unknown[] {
	if (!isRecord(message) || !("content" in message)) return [];
	const content = message["content"];
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (Array.isArray(content)) return content;
	return [];
}

/** The text of a transcript message, without its tool calls and results. */
export function sessionMessageText({ message }: SessionMessage): string {
	return readContent(message)
		.flatMap((block) =>
			isRecord(block) && typeof block["text"] === "string"
				? [block["text"]]
				: [],
		)
		.join("\n");
}

/** An assistant's message that calls no tool, which ends its turn unless something continues it. */
export function isFinishedReply({ type, message }: SessionMessage): boolean {
	return (
		type === "assistant" &&
		!readContent(message).some(
			(block) => isRecord(block) && isToolCall(block["type"]),
		)
	);
}

function isToolCall(type: unknown): boolean {
	return (
		type === "tool_use" || type === "server_tool_use" || type === "mcp_tool_use"
	);
}

function shouldCreateTranscriptMessage(
	role: MessageRole,
	content: readonly unknown[],
): boolean {
	if (role === "assistant") return true;
	return content.some(
		(block) =>
			isRecord(block) &&
			block["type"] === "text" &&
			typeof block["text"] === "string" &&
			block["text"].length > 0,
	);
}

function appendContentBlockEvents(input: {
	readonly events: ProviderRuntimeEvent[];
	readonly sessionId: string;
	readonly messageId: string;
	readonly block: unknown;
	readonly index: number;
	readonly cursor: ClaudeSubagentTranscriptCursor;
	readonly toolMessageIds: Map<string, string>;
	readonly eventOptions: () => { provider: typeof PROVIDER; createdAt: number };
	readonly isBackgroundLaunch: ((toolUseId: string) => boolean) | undefined;
}): void {
	if (!isRecord(input.block)) return;
	const type = input.block["type"];

	if (type === "text" && typeof input.block["text"] === "string") {
		const offsetKey = `${input.messageId}:${input.index}`;
		const previousOffset = input.cursor.textOffsets.get(offsetKey);
		const text = input.block["text"];
		if (previousOffset === undefined || text.length > previousOffset) {
			input.events.push(
				providerRuntimeEvent(
					"text.delta",
					input.sessionId,
					{
						messageId: input.messageId,
						partId: `${input.messageId}-${input.index}`,
						text: text.slice(previousOffset ?? 0),
					},
					{ ...input.eventOptions(), startOffset: previousOffset ?? 0 },
				),
			);
		}
		input.cursor.textOffsets.set(
			offsetKey,
			Math.max(previousOffset ?? 0, text.length),
		);
		return;
	}

	if (type === "thinking" && typeof input.block["thinking"] === "string") {
		const partId = `${input.messageId}-${input.index}`;
		const offsetKey = `${input.messageId}:${input.index}`;
		const thinkingOffsets = getThinkingOffsets(input.cursor);
		const previousOffset = thinkingOffsets.get(offsetKey);
		const text = input.block["thinking"];
		if (previousOffset === undefined) {
			input.events.push(
				providerRuntimeEvent(
					"thinking.start",
					input.sessionId,
					{ messageId: input.messageId, partId },
					input.eventOptions(),
				),
			);
			if (text !== "") {
				input.events.push(
					providerRuntimeEvent(
						"thinking.delta",
						input.sessionId,
						{ messageId: input.messageId, partId, text },
						{ ...input.eventOptions(), startOffset: 0 },
					),
				);
			}
			input.events.push(
				providerRuntimeEvent(
					"thinking.end",
					input.sessionId,
					{ messageId: input.messageId, partId },
					input.eventOptions(),
				),
			);
		}
		thinkingOffsets.set(offsetKey, Math.max(previousOffset ?? 0, text.length));
		return;
	}

	if (isToolCall(type)) {
		appendToolCallStart(input);
		return;
	}

	if (
		type === "tool_result" &&
		typeof input.block["tool_use_id"] === "string"
	) {
		const partId = input.block["tool_use_id"];
		if (input.cursor.toolCompletions.has(partId)) return;
		input.cursor.toolCompletions.add(partId);
		input.events.push(toolResultEvent(input, input.block, partId));
	}
}

function appendToolCallStart(
	input: Parameters<typeof appendContentBlockEvents>[0],
): void {
	const call = readToolCall(input.messageId, input.block, input.index);
	// The row stays with the message that launched it.
	if (!call || input.toolMessageIds.has(call.partId)) return;
	input.toolMessageIds.set(call.partId, input.messageId);
	input.events.push(
		providerRuntimeEvent(
			"tool.started",
			input.sessionId,
			{ messageId: input.messageId, ...call },
			input.eventOptions(),
		),
	);
}

/** What a tool-call block says of its call, or undefined for any other block. */
function readToolCall(messageId: string, block: unknown, index: number) {
	if (!isRecord(block) || !isToolCall(block["type"])) return undefined;
	const partId =
		typeof block["id"] === "string" ? block["id"] : `${messageId}-${index}`;
	const name = typeof block["name"] === "string" ? block["name"] : "unknown";
	const input = normalizeToolInput(name, block["input"]);
	return {
		partId,
		toolName: input.tool === "Task" ? "Task" : name,
		callId: partId,
		input,
	};
}

/** A tool_result ends its tool, unless it is the launch receipt of a task that runs on. */
function toolResultEvent(
	input: Parameters<typeof appendContentBlockEvents>[0],
	block: Record<string, unknown>,
	partId: string,
): ProviderRuntimeEvent {
	const messageId = input.toolMessageIds.get(partId) ?? input.messageId;
	const result = readToolResultContent(block["content"]);
	const failed = block["is_error"] === true;
	if (!failed && input.isBackgroundLaunch?.(partId))
		return providerRuntimeEvent(
			"tool.running",
			input.sessionId,
			{ messageId, partId, result },
			input.eventOptions(),
		);
	return providerRuntimeEvent(
		"tool.completed",
		input.sessionId,
		{
			messageId,
			partId,
			result,
			outcome: failed ? "failed" : "succeeded",
		},
		input.eventOptions(),
	);
}

function readToolResultContent(value: unknown): unknown {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		return value
			.map((item) =>
				isRecord(item) && typeof item["text"] === "string" ? item["text"] : "",
			)
			.filter((text) => text.length > 0)
			.join("\n");
	}
	return value ?? null;
}

function getToolMessageIds(
	cursor: ClaudeSubagentTranscriptCursor,
): Map<string, string> {
	const mutable = cursor as MutableClaudeSubagentTranscriptCursor;
	mutable.toolMessageIds ??= new Map();
	return mutable.toolMessageIds;
}

function getThinkingOffsets(
	cursor: ClaudeSubagentTranscriptCursor,
): Map<string, number> {
	const mutable = cursor as MutableClaudeSubagentTranscriptCursor;
	mutable.thinkingOffsets ??= new Map();
	return mutable.thinkingOffsets;
}

function replaceMap<K, V>(target: Map<K, V>, source: Map<K, V>): void {
	if (target === source) return;
	target.clear();
	for (const [key, value] of source) {
		target.set(key, value);
	}
}

function replaceSet<T>(target: Set<T>, source: Set<T>): void {
	if (target === source) return;
	target.clear();
	for (const value of source) {
		target.add(value);
	}
}
