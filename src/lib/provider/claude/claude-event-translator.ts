// src/lib/provider/claude/claude-event-translator.ts
/**
 * ClaudeEventTranslator maps Claude Agent SDK messages (SDKMessage) onto
 * provider runtime events and pushes them through EventSink.
 *
 * The translator is stateless with respect to its own instance -- all
 * mutable state (in-flight tools, resume cursor, turn counters) lives on
 * the ClaudeSessionContext passed in. This keeps a single translator
 * usable across many concurrent sessions.
 *
 * Event type mappings include:
 *   text.delta (text) or thinking.delta (thinking)
 *   tool.started (tool_use, text, thinking block starts)
 *   tool.running (input_json_delta on fingerprint change)
 *   tool.completed (block stop, tool result)
 *   turn.error (SDK errors)
 *   session.status (system init, status updates)
 *   session.compaction (compaction progress and results)
 *   turn.completed (result)
 *   workspace.changed (startup cwd, declared worktree results)
 *
 * All payloads match the ProviderRuntimeEventPayloadMap types.
 */
import { randomUUID } from "node:crypto";
import { Clock, Effect, Option, Schema } from "effect";
import { PageId, PageToolName, PreviewId } from "../../contracts/page.js";
import type {
	ProviderRuntimeEvent,
	ProviderRuntimeEventPayloadMap,
	ProviderRuntimeEventType,
} from "../../contracts/providers/provider-runtime-event.js";
import type { SessionGoalChangedPayload } from "../../contracts/stored-event.js";
import { createLogger, type Logger } from "../../logger.js";
import { runTerminalStatus } from "../../persistence/effect/projectors-effect.js";
import type { CanonicalToolInput } from "../../persistence/events.js";
import { createEventId } from "../../persistence/events.js";
import type { BackgroundTask } from "../../shared-types.js";
import { isRecord } from "../../utils.js";
import type { EventSinkError } from "../event-sink-errors.js";
import { providerRefsFromRuntimeData } from "../provider-runtime-refs.js";
import type { EventSink } from "../types.js";
import { AssistantTextLedger, type Emission } from "./assistant-text-ledger.js";
import { isSameModelIdentity } from "./claude-api-model-id.js";
import {
	ClaudeGoalTracker,
	type ReadClaudeGoalStatus,
	readClaudeGoalStatus,
} from "./claude-goal-tracker.js";
import { claudeProviderStateUpdates } from "./claude-runtime-state.js";
import { claudeToolFileChanges } from "./claude-tool-file-changes.js";
import { normalizeToolInput } from "./normalize-tool-input.js";
import { fromSdkPermissionMode } from "./permission-mode-map.js";
import type {
	ClaudeSessionContext,
	ClaudeSubagentTaskContext,
	SDKAssistantMessage,
	SDKMessage,
	SDKPartialAssistantMessage,
	SDKResultMessage,
	SDKSystemLike,
	SDKUserMessage,
	StreamEvent,
	ToolInFlight,
} from "./types.js";
import { PAGE_TOOL_QUALIFIED_PREFIX } from "./types.js";

const PROVIDER = "claude" as const;
const defaultLog = createLogger("claude-event-translator");
// Well inside the daemon's 2-minute silence notice.
const HEARTBEAT_INTERVAL_MS = 30_000;

// Events are provider ingress envelopes. The EventSink owns conversion to
// durable domain events before append/projection.

function makeProviderRuntimeEvent<K extends ProviderRuntimeEventType>(
	type: K,
	sessionId: string,
	data: ProviderRuntimeEventPayloadMap[K],
	metadata?: Readonly<Record<string, unknown>>,
) {
	return {
		eventId: createEventId(),
		type,
		providerId: PROVIDER,
		sessionId,
		providerRefs: providerRefsFromRuntimeData(type, data),
		rawSource: { kind: "claude.sdk.translator" },
		createdAt: Date.now(),
		data,
		...(metadata ? { metadata } : {}),
	};
}

export function claudeTurnErrorEvent(
	sessionId: string,
	messageId: string,
	cause: unknown,
): ProviderRuntimeEvent {
	return makeProviderRuntimeEvent("turn.error", sessionId, {
		messageId,
		error: cause instanceof Error ? cause.message : String(cause),
		code: "provider_error",
	});
}

// Launching-row keys (conduit-test-i7fy.7). `backgrounded` and `outcome` are
// only ever set, never cleared, so a late message cannot undo them through the
// shallow metadata merge.
const TASK_OUTCOMES = {
	completed: "completed",
	failed: "failed",
	stopped: "stopped",
	killed: "stopped",
} as const;

/** startedAt: when conduit first saw this task start, the running clock's origin. */
export function claudeTaskStartedMetadata(
	message: SDKSystemLike & { subtype: "task_started" },
	startedAt: number,
): Record<string, unknown> {
	return {
		providerTaskId: message.task_id,
		status: "running",
		taskStartedAt: startedAt,
		...(message.is_backgrounded ? { backgrounded: true } : {}),
		description: message.description,
		...(message.task_type ? { subagentType: message.task_type } : {}),
		...(message.workflow_name ? { workflowName: message.workflow_name } : {}),
		...(message.prompt ? { prompt: message.prompt } : {}),
		...(message.skip_transcript !== undefined
			? { skipTranscript: message.skip_transcript }
			: {}),
	};
}

export function claudeTaskProgressMetadata(
	message: SDKSystemLike & { subtype: "task_progress" },
): Record<string, unknown> {
	const usage = message.usage as Record<string, unknown>;
	const subagentType: unknown = Reflect.get(message, "subagent_type");
	return {
		providerTaskId: message.task_id,
		status: "running",
		description: message.description,
		...(typeof subagentType === "string" ? { subagentType } : {}),
		// What the task is doing now, e.g. "Running pnpm test".
		currentStep: message.description,
		totalTokens: usage["total_tokens"] ?? 0,
		toolUses: usage["tool_uses"] ?? 0,
		durationMs: usage["duration_ms"] ?? 0,
		...(message.last_tool_name ? { lastToolName: message.last_tool_name } : {}),
		...(message.summary ? { summary: message.summary } : {}),
	};
}

export function claudeTaskNotificationMetadata(
	message: SDKSystemLike & { subtype: "task_notification" },
): Record<string, unknown> {
	const usage = message.usage as Record<string, unknown> | undefined;
	return {
		providerTaskId: message.task_id,
		status: message.status,
		outcome: TASK_OUTCOMES[message.status],
		outputFile: message.output_file,
		summary: message.summary,
		...(usage
			? {
					totalTokens: usage["total_tokens"] ?? 0,
					toolUses: usage["tool_uses"] ?? 0,
					durationMs: usage["duration_ms"] ?? 0,
					// Unlike durationMs, never a progress reading: the final duration.
					taskDurationMs: usage["duration_ms"] ?? 0,
					taskTotalTokens: usage["total_tokens"] ?? 0,
					taskToolUses: usage["tool_uses"] ?? 0,
				}
			: {}),
		...(message.skip_transcript !== undefined
			? { skipTranscript: message.skip_transcript }
			: {}),
	};
}

/** A foreground task moved to the background, a status change, or its end. */
export function claudeTaskUpdatedMetadata(
	message: SDKSystemLike & { subtype: "task_updated" },
	now: number,
	task?: Pick<ClaudeSubagentTaskContext, "pausedAt" | "pausedMs">,
): Record<string, unknown> & { pausedAt: number | null; pausedMs: number } {
	const { patch } = message;
	const outcome =
		patch.status === "completed" ||
		patch.status === "failed" ||
		patch.status === "killed"
			? TASK_OUTCOMES[patch.status]
			: undefined;
	let pausedAt = task?.pausedAt ?? null;
	let pausedMs = patch.total_paused_ms ?? task?.pausedMs ?? 0;
	if (patch.status === "paused") pausedAt ??= now;
	else if (patch.status === "running" || outcome) {
		if (patch.total_paused_ms === undefined && pausedAt !== null)
			pausedMs += Math.max(0, (patch.end_time ?? now) - pausedAt);
		pausedAt = null;
	}
	return {
		providerTaskId: message.task_id,
		...(patch.is_backgrounded ? { backgrounded: true } : {}),
		...(outcome ? { outcome } : {}),
		pausedAt,
		pausedMs,
		...(patch.end_time !== undefined ? { endTime: patch.end_time } : {}),
	};
}

export function claudeToolProgressMetadata(
	message: SDKMessage & { type: "tool_progress" },
): Record<string, unknown> {
	return {
		...(message.task_id ? { providerTaskId: message.task_id } : {}),
		parentToolUseId: message.parent_tool_use_id,
		activeToolUseId: message.tool_use_id,
		activeToolName: message.tool_name,
		// Both progress sources write this key: the latest delivered step wins.
		currentStep: message.tool_name,
		elapsedTimeSeconds: message.elapsed_time_seconds,
	};
}

type CanonicalItemType =
	| "assistant_message"
	| "command_execution"
	| "file_change"
	| "file_read"
	| "web_search"
	| "mcp_tool_call"
	| "dynamic_tool_call";

function classifyToolItemType(toolName: string): CanonicalItemType {
	const normalizedToolName = toolName.toLowerCase();
	if (
		normalizedToolName.includes("bash") ||
		normalizedToolName.includes("shell") ||
		normalizedToolName.includes("command")
	) {
		return "command_execution";
	}
	if (
		normalizedToolName === "read" ||
		normalizedToolName.includes("grep") ||
		normalizedToolName.includes("glob") ||
		normalizedToolName.includes("search")
	) {
		return "file_read";
	}
	if (
		normalizedToolName.includes("edit") ||
		normalizedToolName.includes("write") ||
		normalizedToolName.includes("patch") ||
		normalizedToolName.includes("create") ||
		normalizedToolName.includes("delete")
	) {
		return "file_change";
	}
	if (
		normalizedToolName.includes("websearch") ||
		normalizedToolName.includes("web_search")
	)
		return "web_search";
	if (normalizedToolName.includes("mcp")) return "mcp_tool_call";
	return "dynamic_tool_call";
}

function titleForItemType(t: CanonicalItemType): string {
	switch (t) {
		case "command_execution":
			return "Command run";
		case "file_change":
			return "File change";
		case "file_read":
			return "File read";
		case "web_search":
			return "Web search";
		case "mcp_tool_call":
			return "MCP tool call";
		case "dynamic_tool_call":
			return "Tool call";
		case "assistant_message":
			return "Assistant message";
	}
}

export function isInterruptedResult(
	result: SDKResultMessage,
	interruptRequested = false,
): boolean {
	if (result.subtype === "success") return false;
	if (interruptRequested && result.subtype === "error_during_execution")
		return true;
	const errors = result.errors.join(" ").toLowerCase();
	if (errors.includes("interrupt") || errors.includes("aborted")) return true;
	return (
		result.subtype === "error_during_execution" &&
		!result.is_error &&
		(errors.includes("cancel") || errors.includes("user"))
	);
}

function serializeToolResultContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block) => {
				if (typeof block === "string") return block;
				if (block && typeof block === "object") {
					const record = block as Record<string, unknown>;
					if (record["type"] === "text" && typeof record["text"] === "string") {
						return record["text"];
					}
				}
				return JSON.stringify(block);
			})
			.filter((part) => part != null && part !== "")
			.join("\n");
	}
	if (content == null) return "";
	return JSON.stringify(content);
}

function fmtTokens(tokens: number): string {
	return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : `${tokens}`;
}

const isPageTool = Schema.is(PageToolName);

/** conduit's page tools under their canonical names, which the projection and frontend key off. */
function pageOrSdkToolName(name: string): string {
	const bare = name.slice(PAGE_TOOL_QUALIFIED_PREFIX.length);
	return name.startsWith(PAGE_TOOL_QUALIFIED_PREFIX) && isPageTool(bare)
		? bare
		: name;
}

const decodePageReply = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ pageId: PageId })),
);
const decodePreviewReply = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ previewId: PreviewId })),
);

function canonicalToolName(
	toolName: string,
	input: CanonicalToolInput | unknown,
): string {
	return isRecord(input) && input["tool"] === "Task" ? "Task" : toolName;
}

function enrichTaskInput(
	rawInput: unknown,
	metadata?: Record<string, unknown>,
): Record<string, unknown> {
	const input = isRecord(rawInput) ? { ...rawInput } : {};
	if (!metadata) return input;
	if (
		typeof metadata["description"] === "string" &&
		typeof input["description"] !== "string"
	) {
		input["description"] = metadata["description"];
	}
	if (
		typeof metadata["prompt"] === "string" &&
		typeof input["prompt"] !== "string"
	) {
		input["prompt"] = metadata["prompt"];
	}
	if (
		typeof metadata["subagentType"] === "string" &&
		typeof input["subagentType"] !== "string" &&
		typeof input["subagent_type"] !== "string"
	) {
		input["subagentType"] = metadata["subagentType"];
	}
	return input;
}

function stringMetadata(
	metadata: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = metadata[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function taskCompletionResult(
	metadata: Record<string, unknown>,
): string | null {
	if (
		typeof metadata["summary"] === "string" &&
		metadata["summary"].length > 0
	) {
		return metadata["summary"];
	}
	if (typeof metadata["status"] === "string" && metadata["status"].length > 0) {
		return `Task ${metadata["status"]}`;
	}
	return null;
}

/**
 * Claude's background task list as the translator hands it on. Driven by the SDK's level
 * signal (`background_tasks_changed`, the full live set) rather than start/finish pairs, so a
 * missed finish can't leave a task live.
 */
export type BackgroundTaskTransition =
	| {
			readonly sessionId: string;
			readonly kind: "snapshot";
			// firstSeenAt is stamped by the runner; absent from runners that
			// predate it.
			readonly tasks: readonly (Omit<BackgroundTask, "firstSeenAt"> & {
				readonly firstSeenAt?: number;
				/** The SDK's: not activity, but still a live task (8.2). */
				readonly ambient?: true;
			})[];
	  }
	| {
			// The query ended: its stream's tasks end with it.
			readonly sessionId: string;
			readonly kind: "session-ended";
	  };

export interface ClaudeEventTranslatorDeps {
	readonly getSink: (ctx: ClaudeSessionContext) => EventSink | undefined;
	readonly readGoalStatus?: ReadClaudeGoalStatus;
	readonly onBackgroundTask?: (
		input: BackgroundTaskTransition,
	) => void | Effect.Effect<void>;
	readonly logger?: Logger;
}

export class ClaudeEventTranslator {
	// State tracker for mapping Claude content blocks to messageId/partId.
	private currentAssistantMessageId = "";
	private partIdCounter = 0;
	// inFlightTools is keyed by content block index. Tasks that never stream a
	// tool_use block get a negative key so they can never collide with one.
	private nextSyntheticToolIndex = -1;
	// Who each block of assistant text is, and what of it has already been
	// sent. Identity is positional, so no rewrite of the text can change it.
	private readonly ledger = new AssistantTextLedger();
	// When each session last pushed anything, for the liveness heartbeat.
	private readonly lastOutputAt = new WeakMap<ClaudeSessionContext, number>();
	private bufferedWrites: Effect.Effect<void, EventSinkError>[] | undefined;
	private announcedMessageIds = new Set<string>();
	// The SDK's last live set. firstSeenAt: the runner outlives server
	// restarts, and the SDK provides no start time.
	private backgroundTasks: readonly {
		readonly id: string;
		readonly type: string;
		readonly description: string;
		readonly firstSeenAt: number;
		readonly ambient?: true;
	}[] = [];
	// Per-request usage of the LAST main-chain assistant message. The SDK's
	// result.usage is cumulative across every API request in the turn (cache
	// reads re-count the whole prompt per tool round), so it wildly overstates
	// context occupancy. The last request's usage IS the current context.
	private lastMainRequestUsage:
		| {
				readonly input?: number;
				readonly output?: number;
				readonly cacheRead?: number;
				readonly cacheWrite?: number;
		  }
		| undefined;

	private nextPartId(): string {
		return `claude-part-${this.partIdCounter++}`;
	}

	private assistantSnapshotMessageId(message: SDKAssistantMessage): string {
		const id = message.message.id;
		return typeof id === "string" && id.length > 0 ? id : message.uuid;
	}

	/** Announce an assistant message, exactly once per turn. Every content
	 *  event must be preceded by message.created for its messageId — content
	 *  attributed to an unannounced id only renders via the projector's
	 *  defensive message insert, which is how the 2026-07-15 phantom empty
	 *  assistant row materialized. */
	private pushMessageCreated(
		ctx: ClaudeSessionContext,
		messageId: string,
	): Effect.Effect<void, EventSinkError> {
		return Effect.suspend(() => {
			if (
				messageId.length === 0 ||
				this.announcedMessageIds.has(messageId) ||
				ctx.messageRunIds?.has(messageId)
			) {
				return Effect.void;
			}
			this.announcedMessageIds.add(messageId);
			ctx.activeAssistantMessageId = messageId;
			return this.push(
				ctx,
				makeProviderRuntimeEvent("message.created", ctx.sessionId, {
					messageId,
					role: "assistant",
					sessionId: ctx.sessionId,
					...(ctx.currentRunId && ctx.currentUserMessageId
						? { parentID: ctx.currentUserMessageId }
						: ctx.acceptedOutputOwner
							? { parentID: ctx.acceptedOutputOwner.userMessageId }
							: {}),
				}),
			);
		});
	}

	/** Turn the ledger's emissions into Provider Runtime Events, announcing
	 *  the assistant message first so no content is ever attributed to an id
	 *  the projector has not seen. Divergences carry no text by design — they
	 *  are the record that a snapshot was dropped, not an event. */
	private emitLedger(
		ctx: ClaudeSessionContext,
		messageId: string,
		emissions: readonly Emission[],
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			if (emissions.length === 0) return;
			if (emissions.some((emission) => emission.kind !== "divergence")) {
				yield* this.pushMessageCreated(ctx, messageId);
			}
			for (const emission of emissions) {
				switch (emission.kind) {
					case "delta":
						yield* this.push(
							ctx,
							makeProviderRuntimeEvent(
								emission.type === "text" ? "text.delta" : "thinking.delta",
								ctx.sessionId,
								{ messageId, partId: emission.partId, text: emission.text },
							),
						);
						break;
					case "thinking.start":
					case "thinking.end":
						yield* this.push(
							ctx,
							makeProviderRuntimeEvent(emission.kind, ctx.sessionId, {
								messageId,
								partId: emission.partId,
							}),
						);
						break;
					case "divergence":
						(this.deps.logger ?? defaultLog).warn(
							`assistant ${emission.type} snapshot does not extend the streamed text (${emission.relation}); keeping the stream`,
							{
								sessionId: ctx.sessionId,
								messageId,
								partId: emission.partId,
								streamedCharacters: emission.streamed,
								snapshotCharacters: emission.snapshot,
							},
						);
						break;
				}
			}
		});
	}

	/** Reset in-flight state at the start of every new turn to prevent
	 *  stale entries from a previous turn or reconnect. */
	resetInFlightState(): void {
		this.partIdCounter = 0;
		this.currentAssistantMessageId = "";
		this.ledger.endTurn();
		this.announcedMessageIds.clear();
		this.lastMainRequestUsage = undefined;
	}

	/** Close out a turn: release the busy lease, then reset in-flight state.
	 *  The SDK never emits a "no operation" status of its own, so a terminal
	 *  turn message (result / interrupt / error) is the ONLY authoritative
	 *  signal that the session stopped working. Every terminal path must go
	 *  through here or the session stays busy forever. */
	private endTurn(
		ctx: ClaudeSessionContext,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			yield* this.push(
				ctx,
				makeProviderRuntimeEvent("session.status", ctx.sessionId, {
					sessionId: ctx.sessionId,
					status: "idle",
				}),
			);
			ctx.turnInFlight = false;
			ctx.currentRunId = undefined;
			ctx.activeAssistantMessageId = "";
			this.resetInFlightState();
		});
	}

	constructor(private readonly deps: ClaudeEventTranslatorDeps) {}

	private pushGoalChange(
		ctx: ClaudeSessionContext,
		change: SessionGoalChangedPayload | undefined,
	): Effect.Effect<void, EventSinkError> {
		return change
			? this.push(
					ctx,
					makeProviderRuntimeEvent(
						"session.goal_changed",
						ctx.sessionId,
						change,
					),
				)
			: Effect.void;
	}

	/** A native command's reply (8.5) moves the goal only: no chat, no turn. */
	observeGoal(
		ctx: ClaudeSessionContext,
		message: SDKMessage,
		replyTo?: string,
	): Effect.Effect<void, EventSinkError> {
		return this.collectWrites(() =>
			Effect.suspend(() => {
				const tracker = (ctx.goalTracker ??= new ClaudeGoalTracker(
					ctx.sessionId,
				));
				const change = tracker.observe(message, ctx.cumulativeTokens ?? 0);
				// A reply confirms its action even when the goal does not move ("No goal set").
				return this.pushGoalChange(
					ctx,
					replyTo === undefined
						? change
						: { ...(change ?? tracker.facts), replyTo },
				);
			}),
		);
	}

	private settleGoal(
		ctx: ClaudeSessionContext,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const tracker = ctx.goalTracker;
			if (!tracker?.unsettledGoal) return;
			const sdkSessionId = ctx.resumeSessionId;
			const logger = this.deps.logger ?? defaultLog;
			if (!sdkSessionId) {
				logger.debug(
					"Cannot read goal status without a Claude SDK session id",
					{
						sessionId: ctx.sessionId,
					},
				);
				return;
			}
			const status = yield* Effect.tryPromise({
				try: () =>
					(this.deps.readGoalStatus ?? readClaudeGoalStatus)({
						workspaceRoot: ctx.workspaceRoot,
						sdkSessionId,
						configDir: ctx.configDir,
					}),
				catch: (cause) => cause,
			}).pipe(
				Effect.catch((cause) =>
					Effect.sync(() => {
						logger.debug("Unable to read Claude goal status", {
							sessionId: ctx.sessionId,
							error: cause instanceof Error ? cause.message : String(cause),
						});
						return undefined;
					}),
				),
			);
			if (!status) {
				logger.debug("No goal status available in the Claude transcript tail", {
					sessionId: ctx.sessionId,
				});
				return;
			}
			yield* this.pushGoalChange(ctx, tracker.settle(status));
		});
	}

	translate(
		ctx: ClaudeSessionContext,
		message: SDKMessage,
		receivedAt?: number,
		terminalRunIds: readonly string[] = [],
	): Effect.Effect<void, EventSinkError> {
		return this.collectWrites(() =>
			this.translateMessage(ctx, message, receivedAt, terminalRunIds).pipe(
				Effect.andThen(Effect.suspend(() => this.heartbeat(ctx))),
			),
		);
	}

	/**
	 * Any SDK message proves the model is working, even one that shows nothing
	 * yet: a tool input still streaming, hidden thinking, an API ping. The
	 * daemon's silence notice only hears pushed events, so speak up once a
	 * session has pushed nothing for a while.
	 */
	private heartbeat(
		ctx: ClaudeSessionContext,
	): Effect.Effect<void, EventSinkError> {
		const now = Date.now();
		const last = this.lastOutputAt.get(ctx);
		if (last === undefined) this.lastOutputAt.set(ctx, now);
		if (last === undefined || now - last < HEARTBEAT_INTERVAL_MS)
			return Effect.void;
		return this.push(
			ctx,
			makeProviderRuntimeEvent("provider.alive", ctx.sessionId, {}),
		);
	}

	/** A result owned by another run cannot reset the current run's live state. */
	translateDetachedResult(
		ctx: ClaudeSessionContext,
		result: SDKResultMessage,
		terminalRunIds: readonly string[] = [],
	): Effect.Effect<void, EventSinkError> {
		return new ClaudeEventTranslator(this.deps).translate(
			ctx,
			result,
			undefined,
			terminalRunIds,
		);
	}

	private translateMessage(
		ctx: ClaudeSessionContext,
		message: SDKMessage,
		receivedAt?: number,
		terminalRunIds: readonly string[] = [],
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			// Capture SDK session id for resume cursor on any message.
			// All SDK message variants carry session_id (required or optional),
			// but the union doesn't guarantee it statically — use an `in` guard.
			if ("session_id" in message && typeof message.session_id === "string") {
				ctx.resumeSessionId = message.session_id;
			}
			const tracker = (ctx.goalTracker ??= new ClaudeGoalTracker(
				ctx.sessionId,
			));
			yield* this.pushGoalChange(
				ctx,
				tracker.observe(message, ctx.cumulativeTokens ?? 0),
			);

			switch (message.type) {
				case "active_goal":
					return;
				case "command_lifecycle":
					// A started input is answered by a new assistant message, even
					// when the SDK folds it into a turn that is still streaming.
					if (message.state === "started") this.currentAssistantMessageId = "";
					return;
				case "system":
					return yield* this.translateSystem(ctx, message, receivedAt);
				case "stream_event":
					return yield* this.translateStreamEvent(ctx, message);
				case "assistant":
					return yield* this.translateAssistantSnapshot(ctx, message);
				case "user":
					return yield* this.translateUserToolResults(ctx, message);
				case "result":
					return yield* this.translateResult(ctx, message, terminalRunIds);
				case "tool_progress":
					return yield* this.translateToolProgress(ctx, message);
				default:
					// Explicitly ignore known SDK message types we don't process
					// (auth_status, rate_limit_event, prompt_suggestion, etc.)
					return;
			}
		});
	}

	translateError(
		ctx: ClaudeSessionContext,
		cause: unknown,
		runId = ctx.currentRunId,
	): Effect.Effect<void, EventSinkError> {
		return this.collectWrites(() =>
			Effect.gen({ self: this }, function* () {
				const errorMsg = cause instanceof Error ? cause.message : String(cause);
				yield* this.pushGoalChange(ctx, ctx.goalTracker?.pause(errorMsg));
				yield* this.push(ctx, {
					...claudeTurnErrorEvent(
						ctx.sessionId,
						this.currentAssistantMessageId || "",
						cause,
					),
					...(runId ? { runId } : {}),
				});
				yield* this.endTurn(ctx);
			}),
		);
	}

	private translateSystem(
		ctx: ClaudeSessionContext,
		message: SDKSystemLike,
		receivedAt?: number,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			switch (message.subtype) {
				case "status": {
					// Carries the mode only when it changed, and several of the
					// branches below return early, so report before any of them.
					yield* this.reportPermissionMode(ctx, message.permissionMode);
					if (message.compact_result === "failed") {
						const detail = message.compact_error
							? `Compaction failed: ${message.compact_error}`
							: "Compaction failed";
						yield* this.push(
							ctx,
							makeProviderRuntimeEvent("session.compaction", ctx.sessionId, {
								sessionId: ctx.sessionId,
								state: "failed",
								detail,
							}),
						);
						return;
					}
					if (message.compact_result === "success") return;
					if (message.status === "compacting") {
						yield* this.push(
							ctx,
							makeProviderRuntimeEvent("session.compaction", ctx.sessionId, {
								sessionId: ctx.sessionId,
								state: "started",
								detail: "Compacting conversation…",
							}),
						);
						return;
					}
					// `requesting` means the SDK is issuing an API call — the
					// busiest state there is. Mapping it to idle killed the
					// composer bounce bar and the sidebar processing dot every
					// time the main agent resumed after a subagent (this is the
					// only status the main chain emits while blocked on a Task).
					// Only an explicit null status means "no operation".
					// A turn in flight is still working, though: the SDK also sends
					// a bare null status mid-turn when the permission mode changes,
					// and endTurn reports the turn's real idle.
					if (message.status !== "requesting" && ctx.turnInFlight) return;
					yield* this.push(
						ctx,
						makeProviderRuntimeEvent("session.status", ctx.sessionId, {
							sessionId: ctx.sessionId,
							status: message.status === "requesting" ? "busy" : "idle",
						}),
					);
					return;
				}

				case "compact_boundary": {
					const metadata: Record<string, unknown> = isRecord(
						message.compact_metadata,
					)
						? message.compact_metadata
						: {};
					const preTokens =
						typeof metadata["pre_tokens"] === "number"
							? metadata["pre_tokens"]
							: undefined;
					const postTokens =
						typeof metadata["post_tokens"] === "number"
							? metadata["post_tokens"]
							: undefined;
					let detail = "Context compacted";
					if (metadata["trigger"] === "auto") detail += " (auto)";
					if (preTokens !== undefined && postTokens !== undefined) {
						detail += ` · ${fmtTokens(preTokens)} → ${fmtTokens(postTokens)}`;
					} else if (preTokens !== undefined) {
						detail += ` · from ${fmtTokens(preTokens)}`;
					}
					yield* this.push(
						ctx,
						makeProviderRuntimeEvent("session.compaction", ctx.sessionId, {
							sessionId: ctx.sessionId,
							state: "completed",
							detail,
							...(preTokens !== undefined ? { preTokens } : {}),
							...(postTokens !== undefined ? { postTokens } : {}),
						}),
					);
					return;
				}

				// SDK is retrying a failed API call. Surface it as
				// session.status:retry so the shell row can show retry progress
				// instead of silence. The reason travels as the status message.
				case "api_retry": {
					const {
						attempt,
						max_retries: maxRetries,
						retry_delay_ms: retryDelayMs,
					} = message;
					// error_status is number | null in the SDK type
					const errorStatus = message.error_status ?? undefined;
					// error is SDKAssistantMessageError (string literal union)
					const errorKind: string = message.error ?? "unknown";
					const parts: string[] = [
						`Retrying (attempt ${attempt}/${maxRetries})`,
					];
					if (errorStatus !== undefined) {
						parts.push(`HTTP ${errorStatus}`);
					}
					if (errorKind !== "unknown") parts.push(errorKind);
					if (retryDelayMs !== undefined) {
						const secs = Math.round(retryDelayMs / 100) / 10;
						parts.push(`next in ${secs}s`);
					}
					const reason = parts.join(" · ");
					yield* this.push(
						ctx,
						makeProviderRuntimeEvent(
							"session.status",
							ctx.sessionId,
							{
								sessionId: ctx.sessionId,
								status: "retry",
								message: reason,
							},
							{ source: "api_retry" },
						),
					);
					return;
				}

				// Token usage updates. The SDK type declares usage as
				// { total_tokens, tool_uses, duration_ms } but runtime payloads
				// include input_tokens/output_tokens/cache_read_input_tokens.
				// Cast to Record for those extended fields not in the SDK type.
				case "task_progress": {
					return yield* this.translateTaskProgress(ctx, message);
				}

				case "task_started": {
					return yield* this.translateTaskStarted(ctx, message);
				}

				case "task_notification": {
					return yield* this.translateTaskNotification(ctx, message);
				}

				// task_updated names no tool call: its task_started did.
				case "task_updated": {
					const task = ctx.subagentTasks?.get(message.task_id);
					if (!task) return;
					const metadata = claudeTaskUpdatedMetadata(
						message,
						receivedAt ?? (yield* Clock.currentTimeMillis),
						task,
					);
					ctx.subagentTasks?.set(message.task_id, {
						...task,
						pausedAt: metadata.pausedAt,
						pausedMs: metadata.pausedMs,
					});
					return yield* this.pushTaskMetadata(ctx, task.toolUseId, metadata);
				}

				// The full live set, replacing the previous one. Ambient tasks
				// (watchers, housekeeping) stay: the ledger reads them as monitoring
				// and still counts them (8.1 deletes the ambient filter).
				case "background_tasks_changed": {
					const now = yield* Clock.currentTimeMillis;
					this.backgroundTasks = message.tasks
						.filter(
							(task) =>
								task.task_type !== "plan" && task.task_type !== "plan_mode",
						)
						.map((task) => ({
							id: task.task_id,
							type: task.task_type,
							description: task.description,
							...(task.ambient ? { ambient: true as const } : {}),
							firstSeenAt:
								this.backgroundTasks.find(({ id }) => id === task.task_id)
									?.firstSeenAt ?? now,
						}));
					return yield* this.publishBackgroundTasks(ctx);
				}

				case "init": {
					const modelEvidence = {
						...(ctx.currentModel ? { requestedModel: ctx.currentModel } : {}),
						...(ctx.expectedApiModelId
							? { expectedModel: ctx.expectedApiModelId }
							: {}),
						actualModel: message.model,
					};
					if (!ctx.currentRunId && ctx.currentTurnId) {
						ctx.pendingRunModel = {
							inputId: ctx.currentTurnId,
							model: modelEvidence,
						};
					}
					yield* this.push(
						ctx,
						makeProviderRuntimeEvent(
							"turn.model_resolved",
							ctx.sessionId,
							modelEvidence,
						),
					);
					ctx.reportedApiModelId = message.model;
					yield* this.reportPermissionMode(ctx, message.permissionMode);
					if (
						ctx.expectedApiModelId !== undefined &&
						!isSameModelIdentity(ctx.expectedApiModelId, message.model)
					) {
						(this.deps.logger ?? defaultLog).warn(
							`Claude model drift: session=${ctx.sessionId} requested=${ctx.currentModel ?? "<none>"} expected=${ctx.expectedApiModelId} actual=${message.model}`,
						);
					}
					const cwd = message.cwd;
					const validCwd = cwd.length > 0 && cwd === cwd.trim();
					if (!ctx.workspaceStartReported && validCwd) {
						ctx.workspaceStartReported = true;
						yield* this.push(
							ctx,
							makeProviderRuntimeEvent("workspace.changed", ctx.sessionId, {
								path: cwd,
								source: "start",
							}),
						);
					}
					// A startup without a running turn clears status stranded by a crash.
					if (!ctx.turnInFlight) {
						yield* this.push(
							ctx,
							makeProviderRuntimeEvent("session.status", ctx.sessionId, {
								sessionId: ctx.sessionId,
								status: "idle",
							}),
						);
					}
					return;
				}

				default:
					// Ignore other system subtypes (hook_*, etc.)
					return;
			}
		});
	}

	/**
	 * The SDK owns the live permission mode and echoes it on every turn's
	 * system/init and on a system/status whenever it changes. Conduit's stored
	 * mode is only the request, so this report is what the store and the picker
	 * follow.
	 */
	private reportPermissionMode(
		ctx: ClaudeSessionContext,
		sdkMode: string | undefined,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			if (sdkMode === undefined) return;
			const mode = fromSdkPermissionMode(sdkMode);
			// A mode outside the pinned SDK's set is left alone rather than
			// coerced onto one conduit does model -- guessing here would write a
			// mode the session is not in straight into the store.
			if (mode === undefined) {
				(this.deps.logger ?? defaultLog).warn(
					`Claude reported an unmodelled permission mode: session=${ctx.sessionId} mode=${sdkMode}`,
				);
				return;
			}
			if (mode === ctx.reportedPermissionMode) return;
			ctx.reportedPermissionMode = mode;
			yield* this.push(
				ctx,
				makeProviderRuntimeEvent(
					"session.permission_mode_changed",
					ctx.sessionId,
					{ sessionId: ctx.sessionId, mode },
				),
			);
		});
	}

	/**
	 * Publishes the live set with what ownership knows of each task: its Child
	 * Session and the task that started it. The SDK often lists a task before
	 * its task_started, so this runs again once each task is known.
	 */
	publishBackgroundTasks(
		ctx: ClaudeSessionContext,
	): Effect.Effect<void, EventSinkError> {
		const transition = this.deps.onBackgroundTask?.({
			sessionId: ctx.sessionId,
			kind: "snapshot",
			tasks: this.backgroundTasks.map((task) => {
				const known = ctx.subagentTasks?.get(task.id);
				const tool =
					known && ctx.messageOwnership?.toolInputFor(known.toolUseId);
				const input = tool && isRecord(tool.input) ? tool.input : undefined;
				let detail: unknown;
				if (tool) {
					if (task.type === "local_workflow") detail = known?.workflowName;
					else if (tool.name === "Bash" || tool.name === "Monitor")
						detail = input?.["command"];
					else if (tool.name === "Agent" || tool.name === "Task")
						detail = input?.["subagent_type"];
				}
				const ancestorTaskIds: string[] = [];
				const seen = new Set([task.id]);
				for (let parent = known?.parentTaskId; parent && !seen.has(parent); ) {
					seen.add(parent);
					ancestorTaskIds.push(parent);
					parent = ctx.subagentTasks?.get(parent)?.parentTaskId;
				}
				return {
					...task,
					firstSeenAt: Math.min(
						task.firstSeenAt,
						known?.startedAt ?? task.firstSeenAt,
					),
					...(typeof detail === "string" && detail.trim() ? { detail } : {}),
					...(known?.childSessionId
						? { childSessionId: known.childSessionId }
						: {}),
					...(known?.parentTaskId ? { parentTaskId: known.parentTaskId } : {}),
					...(ancestorTaskIds.length > 1 ? { ancestorTaskIds } : {}),
				};
			}),
		});
		return transition ? transition : Effect.void;
	}

	private translateTaskStarted(
		ctx: ClaudeSessionContext,
		message: SDKSystemLike & { subtype: "task_started" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			if (!message.tool_use_id) return;
			const startedAt =
				ctx.subagentTasks?.get(message.task_id)?.startedAt ??
				(yield* Clock.currentTimeMillis);
			yield* this.pushTaskMetadata(
				ctx,
				message.tool_use_id,
				claudeTaskStartedMetadata(message, startedAt),
			);
			const task = ctx.subagentTasks?.get(message.task_id);
			if (task) ctx.subagentTasks?.set(message.task_id, { ...task, startedAt });
		});
	}

	private translateTaskProgress(
		ctx: ClaudeSessionContext,
		message: SDKSystemLike & { subtype: "task_progress" },
	): Effect.Effect<void, EventSinkError> {
		if (!message.tool_use_id) return Effect.void;
		return this.pushTaskMetadata(
			ctx,
			message.tool_use_id,
			claudeTaskProgressMetadata(message),
		);
	}

	private translateTaskNotification(
		ctx: ClaudeSessionContext,
		message: SDKSystemLike & { subtype: "task_notification" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			if (!message.tool_use_id) return;
			const metadata = claudeTaskNotificationMetadata(message);
			yield* this.pushTaskMetadata(ctx, message.tool_use_id, metadata);
			if (message.status === "completed") {
				yield* this.completeTaskTool(
					ctx,
					message.tool_use_id,
					taskCompletionResult(metadata),
				);
			}
		});
	}

	private translateToolProgress(
		ctx: ClaudeSessionContext,
		message: SDKMessage & { type: "tool_progress" },
	): Effect.Effect<void, EventSinkError> {
		const parentToolUseId = message.parent_tool_use_id;
		if (!parentToolUseId) return Effect.void;
		return this.pushTaskMetadata(
			ctx,
			parentToolUseId,
			claudeToolProgressMetadata(message),
		);
	}

	private pushTaskMetadata(
		ctx: ClaudeSessionContext,
		parentToolUseId: string,
		metadata: Record<string, unknown>,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const providerTaskId = metadata["providerTaskId"];
			const subagentTasks = ctx.subagentTasks;
			const task =
				typeof providerTaskId === "string" && subagentTasks
					? subagentTasks.get(providerTaskId)
					: undefined;
			const parentMessageId =
				this.currentAssistantMessageId ||
				ctx.lastAssistantUuid ||
				task?.parentMessageId ||
				"";
			const mergedMetadata = {
				...(task?.description != null ? { description: task.description } : {}),
				...(task?.subagentType != null
					? { subagentType: task.subagentType }
					: {}),
				...(task?.workflowName != null
					? { workflowName: task.workflowName }
					: {}),
				...metadata,
			};
			if (typeof providerTaskId === "string" && subagentTasks) {
				subagentTasks.set(providerTaskId, {
					...task,
					toolUseId: parentToolUseId,
					...(parentMessageId ? { parentMessageId } : {}),
					...(typeof mergedMetadata["description"] === "string"
						? { description: mergedMetadata["description"] }
						: {}),
					...(typeof mergedMetadata["subagentType"] === "string"
						? { subagentType: mergedMetadata["subagentType"] }
						: {}),
					...(typeof mergedMetadata["workflowName"] === "string"
						? { workflowName: mergedMetadata["workflowName"] }
						: {}),
				});
			}
			yield* this.ensureTaskToolStarted(
				ctx,
				parentToolUseId,
				mergedMetadata,
				parentMessageId,
			);
			yield* this.push(
				ctx,
				makeProviderRuntimeEvent("tool.running", ctx.sessionId, {
					messageId: parentMessageId,
					partId: parentToolUseId,
					metadata: mergedMetadata,
				}),
			);
		});
	}

	private ensureTaskToolStarted(
		ctx: ClaudeSessionContext,
		parentToolUseId: string,
		metadata: Record<string, unknown>,
		messageId: string,
	): Effect.Effect<void, EventSinkError> {
		const tool = this.findInFlightTool(parentToolUseId, ctx);
		if (!tool)
			return this.startBackgroundBashTool(
				ctx,
				parentToolUseId,
				metadata,
				messageId,
			);
		if (!tool.pendingStart) return Effect.void;
		if (tool.toolName !== "Agent" && tool.toolName !== "Task")
			return Effect.void;

		tool.pendingStart = false;
		const rawInput = enrichTaskInput(
			tool.bufferedInput ?? tool.input,
			metadata,
		);
		tool.input = rawInput;
		tool.bufferedInput = rawInput;
		const input = normalizeToolInput(tool.toolName, rawInput);
		return this.push(
			ctx,
			makeProviderRuntimeEvent(
				"tool.started",
				ctx.sessionId,
				{
					messageId,
					partId: tool.itemId,
					toolName: canonicalToolName(tool.toolName, input),
					callId: tool.itemId,
					input,
				},
				{ schemaVersion: 2 },
			),
		);
	}

	/**
	 * A `run_in_background` Bash shell reaches us as a task, never as a streamed
	 * tool_use block, so nothing in inFlightTools matches its tool_use_id. Start
	 * one from the task metadata: the command lives in `description`, and
	 * without a tool.started the later completion is an orphan the ingress
	 * mapper renders as a phantom "Unknown {}" card.
	 */
	private startBackgroundBashTool(
		ctx: ClaudeSessionContext,
		parentToolUseId: string,
		metadata: Record<string, unknown>,
		messageId: string,
	): Effect.Effect<void, EventSinkError> {
		if (metadata["subagentType"] !== "local_bash") return Effect.void;
		const command =
			stringMetadata(metadata, "description") ??
			stringMetadata(metadata, "summary");
		if (!command) return Effect.void;
		const input = normalizeToolInput("Bash", { command });
		ctx.inFlightTools.set(this.nextSyntheticToolIndex--, {
			itemId: parentToolUseId,
			toolName: "Bash",
			title: titleForItemType(classifyToolItemType("Bash")),
			input: { command },
			partialInputJson: "",
			pendingStart: false,
		});
		return this.push(
			ctx,
			makeProviderRuntimeEvent(
				"tool.started",
				ctx.sessionId,
				{
					messageId,
					partId: parentToolUseId,
					toolName: canonicalToolName("Bash", input),
					callId: parentToolUseId,
					input,
				},
				{ schemaVersion: 2 },
			),
		);
	}

	private completeTaskTool(
		ctx: ClaudeSessionContext,
		parentToolUseId: string,
		result: string | null,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			// No in-flight tool means no tool.started was ever emitted for this
			// id; completing it would leave an orphan downstream.
			if (!this.findInFlightTool(parentToolUseId, ctx)) return;
			const messageId =
				this.currentAssistantMessageId || ctx.lastAssistantUuid || "";
			yield* this.push(
				ctx,
				makeProviderRuntimeEvent("tool.completed", ctx.sessionId, {
					messageId,
					partId: parentToolUseId,
					result,
					duration: 0,
				}),
			);
			this.deleteInFlightTool(parentToolUseId, ctx);
		});
	}

	private taskMetadataForToolUseId(
		ctx: ClaudeSessionContext,
		parentToolUseId: string,
	): Record<string, unknown> | undefined {
		const tasks = ctx.subagentTasks;
		if (!tasks) return undefined;
		for (const [providerTaskId, task] of tasks) {
			if (task.toolUseId !== parentToolUseId) continue;
			return {
				providerTaskId,
				...(task.description ? { description: task.description } : {}),
				...(task.subagentType ? { subagentType: task.subagentType } : {}),
			};
		}
		return undefined;
	}

	private findInFlightTool(
		parentToolUseId: string,
		ctx: ClaudeSessionContext,
	): ToolInFlight | undefined {
		for (const tool of ctx.inFlightTools.values()) {
			if (tool.itemId === parentToolUseId) return tool;
		}
		return undefined;
	}

	private deleteInFlightTool(
		parentToolUseId: string,
		ctx: ClaudeSessionContext,
	): void {
		for (const [index, tool] of ctx.inFlightTools) {
			if (tool.itemId === parentToolUseId) {
				ctx.inFlightTools.delete(index);
				return;
			}
		}
	}

	private translateStreamEvent(
		ctx: ClaudeSessionContext,
		message: SDKPartialAssistantMessage,
	): Effect.Effect<void, EventSinkError> {
		// Cast: StreamEvent widens the SDK typing with the `ping` keepalive
		// the runtime really does pass through but the SDK's types omit
		// (plain annotation would be flow-narrowed back to the SDK type).
		const event = message.event as StreamEvent;

		switch (event.type) {
			case "message_start":
				return this.handleMessageStart(ctx, event);
			case "content_block_start":
				return this.handleBlockStart(ctx, event);
			case "content_block_delta":
				return this.handleBlockDelta(ctx, event);
			case "content_block_stop":
				return this.handleBlockStop(ctx, event);
			case "message_delta":
			case "message_stop":
			case "ping":
				// No action needed for these event types
				return Effect.void;
		}
	}

	private handleMessageStart(
		ctx: ClaudeSessionContext,
		event: StreamEvent & { type: "message_start" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			// Capture the assistant message ID at the START of streaming so all
			// content blocks (text, tool_use, thinking) share a single messageId.
			// Without this, currentAssistantMessageId is empty during streaming
			// (only set later in translateAssistantSnapshot) and every block falls
			// back to its own per-block UUID — creating dozens of separate messages
			// in the persistence layer instead of one cohesive assistant message.
			const msgId = event.message.id;
			if (msgId && !this.currentAssistantMessageId) {
				this.currentAssistantMessageId = msgId;
				// Emit message.created so MessageProjector creates the row
				// and TurnProjector can link the turn to its assistant message.
				yield* this.pushMessageCreated(ctx, msgId);
				// Emit session.status: busy so TurnProjector transitions
				// the turn from "pending" → "running".
				yield* this.push(
					ctx,
					makeProviderRuntimeEvent("session.status", ctx.sessionId, {
						sessionId: ctx.sessionId,
						status: "busy",
					}),
				);
			}
			// Each tool round is its own SDK message whose content_block indexes
			// restart at 0; the ledger opens a step per round so a later round's
			// blocks never land on an earlier round's parts.
			if (msgId) {
				this.ledger.messageStart(
					this.currentAssistantMessageId || msgId,
					msgId,
				);
			}
		});
	}

	private handleBlockStop(
		ctx: ClaudeSessionContext,
		event: StreamEvent & { type: "content_block_stop" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const index = event.index;
			const tool = ctx.inFlightTools.get(index);
			if (!tool) return;

			// Only complete text/thinking blocks here; tool_use blocks
			// complete when their tool_result arrives.
			if (tool.toolName === "__thinking") {
				ctx.inFlightTools.delete(index);
				yield* this.emitLedger(
					ctx,
					this.currentAssistantMessageId,
					this.ledger.blockStop(index),
				);
				return;
			}

			if (tool.toolName === "__text") {
				// Plain text blocks need no completion event. The tool.completed
				// this used to emit carried the part's own uuid as messageId,
				// which the ingress pipeline expanded into a phantom "Unknown"
				// tool plus a phantom empty assistant message row.
				ctx.inFlightTools.delete(index);
				return;
			}

			// tool_use blocks: emit buffered tool.started now with complete input
			ctx.messageOwnership?.rememberToolInput(
				tool.itemId,
				tool.toolName,
				tool.bufferedInput ?? tool.input,
			);
			if (tool.pendingStart) {
				tool.pendingStart = false;
				const taskMetadata = this.taskMetadataForToolUseId(ctx, tool.itemId);
				const finalInput =
					tool.toolName === "Agent" || tool.toolName === "Task"
						? enrichTaskInput(tool.bufferedInput ?? tool.input, taskMetadata)
						: (tool.bufferedInput ?? tool.input);
				const normalizedInput = normalizeToolInput(tool.toolName, finalInput);
				yield* this.push(
					ctx,
					makeProviderRuntimeEvent(
						"tool.started",
						ctx.sessionId,
						{
							messageId: this.currentAssistantMessageId,
							partId: tool.itemId,
							toolName: canonicalToolName(tool.toolName, normalizedInput),
							callId: tool.itemId,
							input: normalizedInput,
						},
						{ schemaVersion: 2 },
					),
				);
				yield* this.push(
					ctx,
					makeProviderRuntimeEvent("tool.running", ctx.sessionId, {
						messageId: this.currentAssistantMessageId,
						partId: tool.itemId,
					}),
				);
			}
			// Do NOT delete from inFlightTools — tool_use blocks wait for tool_result

			// tool_use blocks: do NOT complete here — wait for tool_result
		});
	}

	private handleBlockStart(
		ctx: ClaudeSessionContext,
		event: StreamEvent & { type: "content_block_start" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const index = event.index;
			const block = event.content_block;

			switch (block.type) {
				case "text":
				case "thinking": {
					const itemId = randomUUID();
					const toolName = block.type === "text" ? "__text" : "__thinking";
					const messageId = this.currentAssistantMessageId || itemId;
					const tool: ToolInFlight = {
						itemId,
						toolName,
						title: block.type === "text" ? "Assistant message" : "Thinking",
						input: {},
						partialInputJson: "",
					};
					ctx.inFlightTools.set(index, tool);
					const initial =
						block.type === "thinking" ? block.thinking : block.text;
					yield* this.emitLedger(ctx, messageId, [
						...this.ledger.blockStart(index, block.type, tool.itemId),
						...this.ledger.blockDelta(index, initial),
					]);
					return;
				}

				case "tool_use":
				case "server_tool_use":
				case "mcp_tool_use": {
					const toolName = pageOrSdkToolName(block.name ?? "unknown");
					const itemType = classifyToolItemType(toolName);
					const rawInput = block.input;
					const input =
						rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
							? (rawInput as Record<string, unknown>)
							: {};
					const blockId = block.id ?? randomUUID();
					this.rememberToolOwner(ctx, blockId, this.currentAssistantMessageId);
					const tool: ToolInFlight = {
						itemId: blockId,
						toolName,
						title: titleForItemType(itemType),
						input,
						partialInputJson: "",
						pendingStart: true,
					};
					ctx.inFlightTools.set(index, tool);
					// Do NOT emit tool.started here — buffered until content_block_stop
					return;
				}

				// Other SDK block types (redacted_thinking, web_search_tool_result,
				// web_fetch_tool_result, code_execution_tool_result,
				// bash_code_execution_tool_result, text_editor_code_execution_tool_result,
				// tool_search_tool_result, mcp_tool_result, container_upload,
				// compaction) are silently ignored — they don't map to canonical events.
				default:
					return;
			}
		});
	}

	private handleBlockDelta(
		ctx: ClaudeSessionContext,
		event: StreamEvent & { type: "content_block_delta" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const index = event.index;
			const tool = ctx.inFlightTools.get(index);
			const delta = event.delta;

			switch (delta.type) {
				case "text_delta":
				case "thinking_delta": {
					const text =
						delta.type === "text_delta" ? delta.text : delta.thinking;
					if (text.length === 0) return;

					const type = delta.type === "text_delta" ? "text" : "thinking";
					const partId = tool ? tool.itemId : this.nextPartId();
					const messageId =
						this.currentAssistantMessageId || tool?.itemId || randomUUID();
					yield* this.emitLedger(ctx, messageId, [
						...this.ledger.blockStart(index, type, partId),
						...this.ledger.blockDelta(index, text),
					]);
					return;
				}

				case "input_json_delta": {
					if (!tool) return;
					const partialJson = delta.partial_json;
					const merged = tool.partialInputJson + partialJson;
					tool.partialInputJson = merged;
					let parsed: Record<string, unknown> | undefined;
					try {
						const parsedJson: unknown = JSON.parse(merged);
						if (
							parsedJson &&
							typeof parsedJson === "object" &&
							!Array.isArray(parsedJson)
						) {
							parsed = parsedJson as Record<string, unknown>;
						}
					} catch {
						return;
					}
					if (!parsed) return;

					const fingerprint = JSON.stringify(parsed);
					if (tool.lastEmittedFingerprint === fingerprint) return;
					tool.lastEmittedFingerprint = fingerprint;
					tool.input = parsed;
					tool.bufferedInput = parsed;
					// Do NOT emit tool.input_updated or tool.running — buffered
					return;
				}

				// Other SDK delta types (citations_delta, signature_delta,
				// compaction_delta) are silently ignored.
				default:
					return;
			}
		});
	}

	private translateAssistantSnapshot(
		ctx: ClaudeSessionContext,
		message: SDKAssistantMessage,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			ctx.lastAssistantUuid = message.uuid;

			// Capture this request's usage (main chain only — subagent
			// messages carry parent_tool_use_id and live in their own context).
			if (message.parent_tool_use_id == null) {
				// `init` only arrives at query creation, so after a mid-session
				// setModel the assistant message is the first honest report of
				// which model actually served the turn.
				// `init` echoes the outbound id (`claude-opus-5[1m]`); the API reports
				// the bare one (`claude-opus-5`). Comparing identities keeps a 1M
				// window from looking like a model change on every turn.
				// `<synthetic>` marks a reply Claude Code wrote itself (quota
				// exhausted, unsupported slash command): no model served it.
				const servedBy = message.message.model;
				if (
					typeof servedBy === "string" &&
					servedBy !== "<synthetic>" &&
					(ctx.reportedApiModelId === undefined ||
						!isSameModelIdentity(servedBy, ctx.reportedApiModelId))
				) {
					ctx.reportedApiModelId = servedBy;
					yield* this.push(
						ctx,
						makeProviderRuntimeEvent("turn.model_resolved", ctx.sessionId, {
							...(ctx.currentModel ? { requestedModel: ctx.currentModel } : {}),
							...(ctx.expectedApiModelId
								? { expectedModel: ctx.expectedApiModelId }
								: {}),
							actualModel: servedBy,
						}),
					);
				}

				const usage = (message.message as { usage?: unknown }).usage;
				if (isRecord(usage)) {
					const num = (v: unknown): number | undefined =>
						typeof v === "number" ? v : undefined;
					const input = num(usage["input_tokens"]);
					const output = num(usage["output_tokens"]);
					const cacheRead = num(usage["cache_read_input_tokens"]);
					const cacheWrite = num(usage["cache_creation_input_tokens"]);
					if (
						input != null ||
						output != null ||
						cacheRead != null ||
						cacheWrite != null
					) {
						this.lastMainRequestUsage = {
							...(input != null ? { input } : {}),
							...(output != null ? { output } : {}),
							...(cacheRead != null && cacheRead > 0 ? { cacheRead } : {}),
							...(cacheWrite != null && cacheWrite > 0 ? { cacheWrite } : {}),
						};
					}
				}
			}

			const snapshotId = this.assistantSnapshotMessageId(message);
			const messageId = this.currentAssistantMessageId || snapshotId;
			this.currentAssistantMessageId = messageId;
			// A turn with partial messages has already opened this scope from
			// `message_start`, so this is a no-op there; a turn without them
			// opens it here. Subagent frames carry their own API message id and
			// must never advance the main chain's step.
			if (message.parent_tool_use_id == null) {
				this.ledger.messageStart(messageId, snapshotId);
			}

			const content = message.message.content;
			if (!Array.isArray(content)) return;
			for (const block of content) {
				if (block.type === "tool_use") {
					this.rememberToolOwner(ctx, block.id, messageId);
				}
			}

			const readableBlocks = content.filter(
				(block) =>
					isRecord(block) &&
					((block["type"] === "text" && typeof block["text"] === "string") ||
						(block["type"] === "thinking" &&
							typeof block["thinking"] === "string")),
			);
			if (readableBlocks.length === 0) return;

			// A snapshot block is the earliest block of its kind in this scope
			// that no snapshot has claimed yet — order, never index (per-block
			// snapshots restart their content array at 0) and never text (a
			// MessageDisplay hook may have rewritten it on the way here).
			const parentToolUseId = message.parent_tool_use_id ?? null;
			for (const block of content) {
				if (!isRecord(block)) continue;
				const type =
					block["type"] === "text"
						? "text"
						: block["type"] === "thinking"
							? "thinking"
							: undefined;
				if (type === undefined) continue;
				const text = block[type === "text" ? "text" : "thinking"];
				if (typeof text !== "string") continue;
				yield* this.emitLedger(
					ctx,
					messageId,
					this.ledger.snapshot({ parentToolUseId, type, text }),
				);
			}
		});
	}

	private translateUserToolResults(
		ctx: ClaudeSessionContext,
		message: SDKUserMessage,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const content = message.message.content;
			if (!Array.isArray(content)) return;
			const singleToolResult =
				content.filter(
					(block) => typeof block !== "string" && block.type === "tool_result",
				).length === 1;

			for (const block of content) {
				if (typeof block === "string") continue;
				if (block.type !== "tool_result") continue;
				const toolUseId = block.tool_use_id;
				if (!toolUseId) continue;

				// Find the in-flight tool by itemId
				let matchedIndex: number | undefined;
				let matchedTool: ToolInFlight | undefined;
				for (const [idx, t] of ctx.inFlightTools) {
					if (t.itemId === toolUseId) {
						matchedIndex = idx;
						matchedTool = t;
						break;
					}
				}
				if (!matchedTool || matchedIndex === undefined) continue;

				// A page tool answers with its JSON reply, then screenshots for the
				// agent, each followed by Claude's note of the file it saved. Only the
				// reply is stored; tool_use_result repeats the screenshots and is never stored.
				const resultContent = serializeToolResultContent(
					isPageTool(matchedTool.toolName) && Array.isArray(block.content)
						? block.content.slice(0, 1)
						: block.content,
				);
				const entered = matchedTool.toolName === "EnterWorktree";
				const workspaceTool =
					entered || matchedTool.toolName === "ExitWorktree";
				if (
					workspaceTool &&
					!singleToolResult &&
					message.parent_tool_use_id == null &&
					!block.is_error
				) {
					(this.deps.logger ?? defaultLog).warn(
						`Claude ${matchedTool.toolName} workspace result was not applied: multiple tool results in one message; session=${ctx.sessionId} call=${toolUseId}`,
					);
				}
				const result = message.tool_use_result;
				const fileChanges = !block.is_error
					? claudeToolFileChanges(
							normalizeToolInput(
								matchedTool.toolName,
								matchedTool.bufferedInput ?? matchedTool.input,
							),
							singleToolResult ? result : undefined,
						)
					: [];
				const reportedPath =
					workspaceTool &&
					singleToolResult &&
					message.parent_tool_use_id == null &&
					!block.is_error &&
					isRecord(result)
						? result[entered ? "worktreePath" : "originalCwd"]
						: undefined;
				const path =
					typeof reportedPath === "string" &&
					reportedPath.length > 0 &&
					reportedPath === reportedPath.trim()
						? reportedPath
						: undefined;

				if (resultContent.length > 0) {
					yield* this.push(
						ctx,
						makeProviderRuntimeEvent("tool.running", ctx.sessionId, {
							messageId: this.currentAssistantMessageId,
							partId: matchedTool.itemId,
						}),
					);
				}

				yield* this.push(
					ctx,
					makeProviderRuntimeEvent("tool.completed", ctx.sessionId, {
						messageId: this.currentAssistantMessageId,
						partId: matchedTool.itemId,
						result: resultContent || null,
						duration: 0,
						...(!block.is_error && matchedTool.toolName === "html_render"
							? Option.getOrUndefined(decodePageReply(resultContent))
							: {}),
						...(!block.is_error && matchedTool.toolName === "html_preview"
							? Option.getOrUndefined(decodePreviewReply(resultContent))
							: {}),
						// A failed call changed nothing; [] keeps the input fallback away.
						...(fileChanges.length > 0 || block.is_error
							? { fileChanges }
							: {}),
						...(path !== undefined
							? {
									metadata: {
										workspace: { path, entered },
									},
								}
							: {}),
					}),
				);
				ctx.inFlightTools.delete(matchedIndex);
				if (path !== undefined) {
					yield* this.push(
						ctx,
						makeProviderRuntimeEvent("workspace.changed", ctx.sessionId, {
							path,
							source: "tool",
						}),
					);
				}
			}
		});
	}

	private translateResult(
		ctx: ClaudeSessionContext,
		result: SDKResultMessage,
		terminalRunIds: readonly string[],
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			if (
				result.subtype === "success" &&
				!result.is_error &&
				!isInterruptedResult(result)
			) {
				yield* this.pushGoalChange(ctx, ctx.goalTracker?.resume());
			}
			yield* this.settleGoal(ctx);
			// Stop is not a goal action: an interrupted turn leaves the goal as it was
			// (CONTRACT.md 2057, 2970).
			if (isInterruptedResult(result, ctx.interruptRequested)) {
				yield* this.pushResult(
					ctx,
					makeProviderRuntimeEvent("turn.interrupted", ctx.sessionId, {
						// The SDK uuid names no turn; empty means "the running one".
						messageId: this.currentAssistantMessageId || "",
					}),
					terminalRunIds,
				);
				yield* this.endTurn(ctx);
				return;
			}

			if (result.subtype !== "success") {
				const errors = result.errors.join("; ") || "Unknown error";
				yield* this.pushGoalChange(ctx, ctx.goalTracker?.pause(errors));
				yield* this.pushResult(
					ctx,
					makeProviderRuntimeEvent("turn.error", ctx.sessionId, {
						// The SDK uuid names no turn; empty ends the running one.
						messageId: this.currentAssistantMessageId || "",
						error: errors,
					}),
					terminalRunIds,
				);
				yield* this.endTurn(ctx);
				return;
			}

			// result is now narrowed to SDKResultSuccess — typed access to
			// result.is_error, result.result, result.uuid, result.usage, etc.

			// Success subtype with is_error=true: the SDK wraps an upstream API
			// error (e.g. "unknown provider for model X", 502s after all retries,
			// reasoning_effort validation failures) as a synthetic successful
			// completion whose `result` field contains the error text. Surface
			// this as a turn.error so the UI shows the message instead of a
			// silent empty assistant reply.
			if (result.is_error) {
				const errorText = result.result || "Provider returned an error";
				yield* this.pushGoalChange(ctx, ctx.goalTracker?.pause(errorText));
				yield* this.pushResult(
					ctx,
					makeProviderRuntimeEvent("turn.error", ctx.sessionId, {
						// The SDK uuid names no turn; empty ends the running one.
						messageId: this.currentAssistantMessageId || "",
						error: errorText,
						code: "provider_error",
					}),
					terminalRunIds,
				);
				yield* this.endTurn(ctx);
				return;
			}

			// If the SDK bypassed streaming (short responses, slash commands handled
			// locally, skill lookups), the full response text lives in `result.result`.
			// Emit a synthetic text.delta so the UI renders it as an assistant bubble.
			// Skip when any assistant message was already seen — streaming already
			// delivered the content to avoid duplicate rendering.
			const resultText = result.result;
			if (
				resultText &&
				resultText.length > 0 &&
				!ctx.lastAssistantUuid &&
				!this.currentAssistantMessageId
			) {
				const resultUuid =
					result.uuid ?? `claude-result-${ctx.sessionId}-${Date.now()}`;
				this.currentAssistantMessageId = resultUuid;
				ctx.lastAssistantUuid = resultUuid;
				yield* this.pushMessageCreated(ctx, resultUuid);
				yield* this.push(
					ctx,
					makeProviderRuntimeEvent("text.delta", ctx.sessionId, {
						messageId: resultUuid,
						partId: `${resultUuid}-0`,
						text: resultText,
					}),
				);
			}

			// Usage totals describe this result; context is the last main request.
			const usage = result.usage;
			const usageTokens = {
				...(usage?.input_tokens != null ? { input: usage.input_tokens } : {}),
				...(usage?.output_tokens != null
					? { output: usage.output_tokens }
					: {}),
				...((usage?.cache_read_input_tokens ?? 0) > 0
					? { cacheRead: usage.cache_read_input_tokens }
					: {}),
				...((usage?.cache_creation_input_tokens ?? 0) > 0
					? { cacheWrite: usage.cache_creation_input_tokens }
					: {}),
			};
			const contextTokens = this.lastMainRequestUsage
				? (this.lastMainRequestUsage.input ?? 0) +
					(this.lastMainRequestUsage.cacheRead ?? 0) +
					(this.lastMainRequestUsage.cacheWrite ?? 0)
				: undefined;
			let effectiveWindow: number | undefined;
			for (const modelUsage of Object.values(result.modelUsage ?? {})) {
				const contextWindow = modelUsage.contextWindow;
				if (Number.isFinite(contextWindow) && contextWindow > 0) {
					effectiveWindow = Math.max(effectiveWindow ?? 0, contextWindow);
				}
			}
			if (
				effectiveWindow === undefined &&
				(ctx.currentApiModelId ?? ctx.currentModel)?.endsWith("[1m]")
			) {
				effectiveWindow = 1_000_000;
			}
			const tokens = {
				...usageTokens,
				...(effectiveWindow ? { contextWindow: effectiveWindow } : {}),
			};

			yield* this.pushResult(
				ctx,
				makeProviderRuntimeEvent("turn.completed", ctx.sessionId, {
					messageId:
						this.currentAssistantMessageId || ctx.lastAssistantUuid || "",
					// SDK-local work (/compact, a slash command) ends with a bare
					// result and no assistant message of its own, so messageId
					// above names the previous turn's answer. Key the completion
					// to the prompt this result answers so that turn settles.
					...(!this.currentAssistantMessageId && ctx.currentUserMessageId
						? { userMessageId: ctx.currentUserMessageId }
						: {}),
					providerCostTotalUsd: result.total_cost_usd,
					providerSessionId: result.session_id,
					...(contextTokens !== undefined ? { contextTokens } : {}),
					tokens,
					duration: result.duration_ms,
					providerStateUpdates: claudeProviderStateUpdates(ctx, true).map(
						({ key, value }) => ({ key, value: String(value) }),
					),
				}),
				terminalRunIds,
			);
			yield* this.endTurn(ctx);
		});
	}

	private pushResult<
		K extends "turn.completed" | "turn.error" | "turn.interrupted",
	>(
		ctx: ClaudeSessionContext,
		event: ProviderRuntimeEvent & {
			readonly type: K;
			readonly data: ProviderRuntimeEventPayloadMap[K];
		},
		terminalRunIds: readonly string[],
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			yield* this.push(ctx, event);
			if (!runTerminalStatus(event, PROVIDER)) return;
			for (const runId of new Set(terminalRunIds)) {
				if (runId === (event.runId ?? ctx.currentRunId)) continue;
				yield* this.push(ctx, {
					...event,
					eventId: createEventId(),
					runId,
					providerRefs: {},
					data:
						event.type === "turn.completed"
							? { messageId: "" }
							: { ...event.data, messageId: "" },
				});
			}
		});
	}

	/** Flush any pendingStart tools (e.g. on stream interruption).
	 *  Emits tool.started + tool.completed for each buffered tool. */
	flushPendingTools(
		ctx: ClaudeSessionContext,
	): Effect.Effect<void, EventSinkError> {
		return this.collectWrites(() => this.flushPendingToolsMessage(ctx));
	}

	private flushPendingToolsMessage(
		ctx: ClaudeSessionContext,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			for (const [index, tool] of ctx.inFlightTools) {
				if (!tool.pendingStart) continue;
				tool.pendingStart = false;
				const taskMetadata = this.taskMetadataForToolUseId(ctx, tool.itemId);
				const finalInput =
					tool.toolName === "Agent" || tool.toolName === "Task"
						? enrichTaskInput(tool.bufferedInput ?? tool.input, taskMetadata)
						: (tool.bufferedInput ?? tool.input);
				const normalizedInput = normalizeToolInput(tool.toolName, finalInput);
				yield* this.push(
					ctx,
					makeProviderRuntimeEvent(
						"tool.started",
						ctx.sessionId,
						{
							messageId: this.currentAssistantMessageId,
							partId: tool.itemId,
							toolName: canonicalToolName(tool.toolName, normalizedInput),
							callId: tool.itemId,
							input: normalizedInput,
						},
						{ schemaVersion: 2 },
					),
				);
				yield* this.push(
					ctx,
					makeProviderRuntimeEvent("tool.completed", ctx.sessionId, {
						messageId: this.currentAssistantMessageId,
						partId: tool.itemId,
						result: null,
						duration: 0,
						fileChanges: [],
					}),
				);
				ctx.inFlightTools.delete(index);
			}
		});
	}

	private collectWrites(
		work: () => Effect.Effect<void, EventSinkError>,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const previousWrites = this.bufferedWrites;
			const writes: Effect.Effect<void, EventSinkError>[] = [];
			this.bufferedWrites = writes;
			yield* work().pipe(
				Effect.ensuring(
					Effect.sync(() => {
						this.bufferedWrites = previousWrites;
					}),
				),
			);
			yield* Effect.all(writes, { discard: true });
		});
	}

	private rememberToolOwner(
		ctx: ClaudeSessionContext,
		partId: string,
		messageId: string,
	): void {
		// Task metadata can arrive after this run ends. Capture the launch, even
		// when its first canonical tool.started will be emitted in a later run.
		if (messageId && !ctx.toolMessageIds?.has(partId))
			(ctx.toolMessageIds ??= new Map()).set(partId, messageId);
		const runId =
			ctx.messageRunIds?.get(messageId) ??
			ctx.currentRunId ??
			ctx.acceptedOutputOwner?.runId;
		if (runId && !ctx.toolRunIds?.has(partId))
			(ctx.toolRunIds ??= new Map()).set(partId, runId);
	}

	private push(
		ctx: ClaudeSessionContext,
		event: ProviderRuntimeEvent,
	): Effect.Effect<void, EventSinkError> {
		const sink = this.deps.getSink(ctx);
		if (!sink) return Effect.void;
		this.lastOutputAt.set(ctx, Date.now());
		const messageId = isRecord(event.data)
			? event.data["messageId"]
			: undefined;
		const partId = isRecord(event.data) ? event.data["partId"] : undefined;
		const outputRunId = ctx.currentRunId ?? ctx.acceptedOutputOwner?.runId;
		if (
			event.type === "message.created" &&
			typeof messageId === "string" &&
			outputRunId
		) {
			(ctx.messageRunIds ??= new Map()).set(messageId, outputRunId);
		}
		if (
			(event.type === "tool.started" ||
				event.type === "tool.running" ||
				event.type === "tool.completed") &&
			typeof partId === "string"
		) {
			const ownerMessageId = ctx.toolMessageIds?.get(partId);
			if (ownerMessageId && isRecord(event.data))
				event = {
					...event,
					data: { ...event.data, messageId: ownerMessageId },
				};
		}
		const runId =
			event.runId ??
			(event.type.startsWith("turn.")
				? outputRunId
				: event.type.startsWith("tool.") && typeof partId === "string"
					? ctx.toolRunIds?.get(partId)
					: typeof messageId === "string"
						? ctx.messageRunIds?.get(messageId)
						: outputRunId);
		const write = sink.push(runId ? { ...event, runId } : event);
		if (!this.bufferedWrites) return write;
		this.bufferedWrites.push(write);
		return Effect.void;
	}
}
