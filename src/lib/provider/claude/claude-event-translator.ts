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
import { Clock, Effect } from "effect";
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
import {
	CONDUIT_TOOLS,
	conduitTool,
	conduitToolRefs,
} from "../conduit-tools.js";
import type { EventSinkError } from "../event-sink-errors.js";
import { providerRefsFromRuntimeData } from "../provider-runtime-refs.js";
import type { ListedTask, TaskFact } from "../runner/runner-task-table.js";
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
	SDKAssistantMessage,
	SDKMessage,
	SDKPartialAssistantMessage,
	SDKResultMessage,
	SDKSystemLike,
	SDKUserMessage,
	StreamEvent,
	ToolInFlight,
} from "./types.js";
import { CONDUIT_TOOL_PREFIX } from "./types.js";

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

/** A task's terminal status as its tool's outcome (ADR-0017); undefined while it runs. */
export function claudeTaskOutcome(
	status: string | undefined,
): "succeeded" | "failed" | "stopped" | undefined {
	if (status === "completed") return "succeeded";
	if (status === "failed") return "failed";
	if (status === "stopped" || status === "killed") return "stopped";
	return undefined;
}

/** startedAt: when conduit first saw this task start, the running clock's origin. */
export function claudeTaskStartedMetadata(
	message: SDKSystemLike & { subtype: "task_started" },
	startedAt: number,
): Record<string, unknown> {
	return {
		providerTaskId: message.task_id,
		status: "running",
		taskStartedAt: startedAt,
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
	const subagentType: unknown = Reflect.get(message, "subagent_type");
	return {
		providerTaskId: message.task_id,
		status: "running",
		description: message.description,
		...(typeof subagentType === "string" ? { subagentType } : {}),
		// What the task is doing now, e.g. "Running pnpm test".
		currentStep: message.description,
		...taskUsage(message.usage),
		...(message.last_tool_name ? { lastToolName: message.last_tool_name } : {}),
		...(message.summary ? { summary: message.summary } : {}),
	};
}

function taskUsage(usage: object) {
	const counts = usage as Record<string, unknown>;
	return {
		totalTokens: counts["total_tokens"] ?? 0,
		toolUses: counts["tool_uses"] ?? 0,
		durationMs: counts["duration_ms"] ?? 0,
	};
}

export function claudeTaskNotificationMetadata(
	message: SDKSystemLike & { subtype: "task_notification" },
): Record<string, unknown> {
	const usage = message.usage && taskUsage(message.usage);
	return {
		providerTaskId: message.task_id,
		status: message.status,
		outputFile: message.output_file,
		summary: message.summary,
		...(usage && {
			...usage,
			// Unlike durationMs, never a progress reading: the final duration.
			taskDurationMs: usage.durationMs,
			taskTotalTokens: usage.totalTokens,
			taskToolUses: usage.toolUses,
		}),
		...(message.skip_transcript !== undefined
			? { skipTranscript: message.skip_transcript }
			: {}),
	};
}

type TaskRunEvidence = ProviderRuntimeEventPayloadMap["evidence.task_event"];

/** A plan is never work: the list drops it, and it opens no Task Run. */
const isPlanTask = (type: string | undefined) =>
	type === "plan" || type === "plan_mode";

/**
 * 8.3 (hyx7k.4): a task frame as its Task Run's evidence, keyed by the frame's own task and run
 * id, never a fallback; the ledger alone decides what it changes. Undefined for a frame that
 * reports no run fact. The daemon stamps the label.
 */
export function claudeTaskRunEvidence(
	message: SDKMessage,
	mainToolCalls?: ReadonlySet<string>,
): TaskRunEvidence | undefined {
	if (message.type !== "system") return undefined;
	switch (message.subtype) {
		case "task_started":
			return isPlanTask(message.task_type)
				? undefined
				: runEvidence(taskRunStarted(message, mainToolCalls), message);
		case "task_updated":
			return runEvidence(taskRunUpdate(message.patch), message);
		case "task_notification":
			// Either reason is a resumed process's guess that work was lost: it changes no run.
			return message.reason === undefined
				? runEvidence(
						{
							tag: "ended",
							outcome: message.status,
							...(message.status === "failed" && message.summary
								? { error: message.summary }
								: {}),
						},
						message,
					)
				: undefined;
		default:
			return undefined;
	}
}

interface TaskFrame {
	readonly task_id: string;
	readonly run_id?: string;
}

/** The run a task frame names: its task's id, and its run's where the CLI sends one. */
export const taskRunKey = (frame: TaskFrame): TaskRunEvidence["key"] => ({
	taskId: frame.task_id,
	...(frame.run_id === undefined ? {} : { runId: frame.run_id }),
});

function runEvidence(
	event: TaskRunEvidence["event"] | undefined,
	frame: TaskFrame,
): TaskRunEvidence | undefined {
	return event && { label: "", key: taskRunKey(frame), event };
}

type TaskStart = SDKSystemLike & { subtype: "task_started" };

/**
 * 8.3 (hyx7k.15): what waits for a run's result. The caller is the main thread for a call it made,
 * even to resume an agent that keeps an older parent; else the parent task. Only a start the CLI
 * says is not in the background is waited for.
 */
function awaitedBy(
	message: TaskStart,
	mainToolCalls: ReadonlySet<string> | undefined,
): "main" | "parent" | undefined {
	if (message.is_backgrounded !== false) return undefined;
	if (message.tool_use_id && mainToolCalls?.has(message.tool_use_id))
		return "main";
	return message.parent_task_id === undefined ? undefined : "parent";
}

function taskRunStarted(
	message: TaskStart,
	mainToolCalls: ReadonlySet<string> | undefined,
): TaskRunEvidence["event"] {
	const waiting = awaitedBy(message, mainToolCalls);
	return {
		tag: "started",
		taskType: message.task_type ?? "",
		...(message.subagent_type === undefined
			? {}
			: { subagentType: message.subagent_type }),
		description: message.description,
		backgrounded: message.is_backgrounded === true,
		ambient: message.ambient === true,
		...(message.tool_use_id === undefined
			? {}
			: { toolCallId: message.tool_use_id }),
		...(message.parent_task_id === undefined
			? {}
			: { parentTaskId: message.parent_task_id }),
		...(waiting === undefined ? {} : { awaitedBy: waiting }),
	};
}

type TaskPatch = (SDKSystemLike & { subtype: "task_updated" })["patch"];

/** A patch's run facts: its end, or what changed of an open run; undefined when neither. */
function taskRunUpdate(patch: TaskPatch): TaskRunEvidence["event"] | undefined {
	const outcome = taskRunOutcome(patch.status);
	if (outcome === undefined) return taskRunChange(patch);
	return {
		tag: "ended",
		outcome,
		...(patch.error === undefined ? {} : { error: patch.error }),
		...(patch.description === undefined
			? {}
			: { description: patch.description }),
		...(patch.total_paused_ms === undefined
			? {}
			: { pausedMs: patch.total_paused_ms }),
	};
}

function taskRunOutcome(status: TaskPatch["status"]) {
	switch (status) {
		case "completed":
		case "failed":
			return status;
		case "killed":
			return "stopped";
		default:
			return undefined;
	}
}

function taskRunChange(patch: TaskPatch): TaskRunEvidence["event"] | undefined {
	const paused = patch.status === "paused" || patch.status === "running";
	const change = {
		...(patch.description === undefined
			? {}
			: { description: patch.description }),
		...(paused ? { paused: patch.status === "paused" } : {}),
		...(patch.total_paused_ms === undefined
			? {}
			: { pausedMs: patch.total_paused_ms }),
		...(patch.is_backgrounded === true ? { backgrounded: true as const } : {}),
	};
	return Object.keys(change).length === 0
		? undefined
		: { tag: "updated", ...change };
}

/** A foreground task moved to the background, a status change, or its end. The Run Ledger owns whether it is paused (8.3). */
export function claudeTaskUpdatedMetadata(
	message: SDKSystemLike & { subtype: "task_updated" },
): Record<string, unknown> {
	const { patch } = message;
	return {
		providerTaskId: message.task_id,
		...(patch.total_paused_ms === undefined
			? {}
			: { pausedMs: patch.total_paused_ms }),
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

// First match wins. "websearch" holds "search", so web searches read as file reads.
const TOOL_TITLES = [
	["Command run", ["bash", "shell", "command"]],
	["File read", ["grep", "glob", "search"]],
	["File change", ["edit", "write", "patch", "create", "delete"]],
	["MCP tool call", ["mcp"]],
] as const;

function toolTitle(toolName: string): string {
	const name = toolName.toLowerCase();
	if (name === "read") return "File read";
	const match = TOOL_TITLES.find(([, keys]) =>
		keys.some((key) => name.includes(key)),
	);
	return match?.[0] ?? "Tool call";
}

export function isInterruptedResult(
	result: SDKResultMessage,
	interruptRequested = false,
): boolean {
	if (result.subtype === "success") return false;
	if (interruptRequested && result.subtype === "error_during_execution")
		return true;
	// Where Claude Code says why the turn ended, its error text is not read for it.
	if (result.terminal_reason !== undefined)
		return (
			result.terminal_reason === "aborted_streaming" ||
			result.terminal_reason === "aborted_tools"
		);
	return errorTextSaysInterrupted(result);
}

function errorTextSaysInterrupted(
	result: Exclude<SDKResultMessage, { readonly subtype: "success" }>,
): boolean {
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
			.map(serializeToolResultBlock)
			.filter((part) => part != null && part !== "")
			.join("\n");
	}
	if (content == null) return "";
	return JSON.stringify(content);
}

type UserContentBlock = Exclude<
	SDKUserMessage["message"]["content"],
	string
>[number];
type ToolResultBlock = Extract<UserContentBlock, { type: "tool_result" }>;

function isToolResultBlock(block: UserContentBlock): block is ToolResultBlock {
	return typeof block !== "string" && block.type === "tool_result";
}

// A conduit tool answers with its JSON reply, then any screenshots for the agent,
// each followed by Claude's note of the file it saved. Only the reply is stored;
// tool_use_result repeats the screenshots and is never stored.
function toolResultText(toolName: string, content: unknown): string {
	return serializeToolResultContent(
		conduitTool(CONDUIT_TOOLS, toolName) && Array.isArray(content)
			? content.slice(0, 1)
			: content,
	);
}

/** A failed call changed nothing; [] keeps the input fallback away. */
function completedFileChanges(
	tool: ToolInFlight,
	isError: boolean | undefined,
	result: unknown,
): { readonly fileChanges?: ReturnType<typeof claudeToolFileChanges> } {
	if (isError) return { fileChanges: [] };
	const fileChanges = claudeToolFileChanges(
		normalizeToolInput(tool.toolName, tool.bufferedInput ?? tool.input),
		result,
	);
	return fileChanges.length > 0 ? { fileChanges } : {};
}

function reportedWorkspacePath(
	result: unknown,
	entered: boolean,
): string | undefined {
	const path = isRecord(result)
		? result[entered ? "worktreePath" : "originalCwd"]
		: undefined;
	return isCleanPath(path) ? path : undefined;
}

/** A non-empty path with no surrounding whitespace. */
function isCleanPath(path: unknown): path is string {
	return typeof path === "string" && path.length > 0 && path === path.trim();
}

type SDKResultSuccess = Extract<SDKResultMessage, { subtype: "success" }>;

type TokenCounts = {
	readonly input?: number;
	readonly output?: number;
	readonly cacheRead?: number;
	readonly cacheWrite?: number;
};

const USAGE_TOKEN_FIELDS = [
	"input_tokens",
	"output_tokens",
	"cache_read_input_tokens",
	"cache_creation_input_tokens",
] as const;

function isCleanSuccess(result: SDKResultMessage): boolean {
	return (
		result.subtype === "success" &&
		!result.is_error &&
		!isInterruptedResult(result)
	);
}

/** Token counts from an SDK usage record; cache counts only when non-zero. */
function tokenCounts(usage: unknown): TokenCounts {
	if (!isRecord(usage)) return {};
	const {
		input_tokens: input,
		output_tokens: output,
		cache_read_input_tokens: cacheRead,
		cache_creation_input_tokens: cacheWrite,
	} = usage;
	return {
		...(typeof input === "number" ? { input } : {}),
		...(typeof output === "number" ? { output } : {}),
		...(typeof cacheRead === "number" && cacheRead > 0 ? { cacheRead } : {}),
		...(typeof cacheWrite === "number" && cacheWrite > 0 ? { cacheWrite } : {}),
	};
}

/** A result's usage totals; cache counts only when non-zero. */
function resultTokenCounts(usage: SDKResultSuccess["usage"] | undefined) {
	if (!usage) return {};
	const {
		input_tokens: input,
		output_tokens: output,
		cache_read_input_tokens: cacheRead,
		cache_creation_input_tokens: cacheWrite,
	} = usage;
	return {
		...(input != null ? { input } : {}),
		...(output != null ? { output } : {}),
		...((cacheRead ?? 0) > 0 ? { cacheRead } : {}),
		...((cacheWrite ?? 0) > 0 ? { cacheWrite } : {}),
	};
}

/** The prompt size of one request: everything it read, cached or not. */
function requestContextTokens(
	usage: TokenCounts | undefined,
): number | undefined {
	if (!usage) return undefined;
	return (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

/** The widest window any model reported, else 1M for a `[1m]` model. */
function contextWindow(
	modelUsage: SDKResultSuccess["modelUsage"] | undefined,
	model: string | undefined,
): number | undefined {
	const windows = Object.values(modelUsage ?? {})
		.map((usage) => usage.contextWindow)
		.filter((window) => Number.isFinite(window) && window > 0);
	if (windows.length > 0) return Math.max(...windows);
	return model?.endsWith("[1m]") ? 1_000_000 : undefined;
}

/** Text and thinking blocks with their readable text, in order. */
function readableSnapshotBlocks(
	content: readonly unknown[],
): { readonly type: "text" | "thinking"; readonly text: string }[] {
	return content.flatMap((block) => {
		if (!isRecord(block)) return [];
		const type = block["type"];
		if (type !== "text" && type !== "thinking") return [];
		const text = block[type];
		return typeof text === "string" ? [{ type, text }] : [];
	});
}

function numberOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" ? value : undefined;
}

/** What the turn asked for and what actually served it. */
function modelEvidence(
	ctx: ClaudeSessionContext,
	actualModel: string,
): {
	readonly requestedModel?: string;
	readonly expectedModel?: string;
	readonly actualModel: string;
} {
	return {
		...(ctx.currentModel ? { requestedModel: ctx.currentModel } : {}),
		...(ctx.expectedApiModelId
			? { expectedModel: ctx.expectedApiModelId }
			: {}),
		actualModel,
	};
}

/** The event a system/status reports, if any. */
function statusEvent(
	ctx: ClaudeSessionContext,
	message: SDKSystemLike & { subtype: "status" },
): ProviderRuntimeEvent | undefined {
	if (message.compact_result === "failed")
		return makeProviderRuntimeEvent("session.compaction", ctx.sessionId, {
			sessionId: ctx.sessionId,
			state: "failed",
			detail: message.compact_error
				? `Compaction failed: ${message.compact_error}`
				: "Compaction failed",
		});
	if (message.compact_result === "success") return undefined;
	if (message.status === "compacting")
		return makeProviderRuntimeEvent("session.compaction", ctx.sessionId, {
			sessionId: ctx.sessionId,
			state: "started",
			detail: "Compacting conversation…",
		});
	// `requesting` means the SDK is issuing an API call — the
	// busiest state there is. Mapping it to idle killed the
	// composer bounce bar and the sidebar processing dot every
	// time the main agent resumed after a subagent (this is the
	// only status the main chain emits while blocked on a Task).
	// Only an explicit null status means "no operation".
	// A turn in flight is still working, though: the SDK also sends
	// a bare null status mid-turn when the permission mode changes,
	// and endTurn reports the turn's real idle.
	if (message.status !== "requesting" && ctx.turnInFlight) return undefined;
	return makeProviderRuntimeEvent("session.status", ctx.sessionId, {
		sessionId: ctx.sessionId,
		status: message.status === "requesting" ? "busy" : "idle",
	});
}

function compactionCompleted(compactMetadata: unknown): {
	readonly detail: string;
	readonly preTokens?: number;
	readonly postTokens?: number;
} {
	const metadata = isRecord(compactMetadata) ? compactMetadata : {};
	const preTokens = numberOrUndefined(metadata["pre_tokens"]);
	const postTokens = numberOrUndefined(metadata["post_tokens"]);
	return {
		detail: compactionDetail(
			metadata["trigger"] === "auto",
			preTokens,
			postTokens,
		),
		...(preTokens !== undefined ? { preTokens } : {}),
		...(postTokens !== undefined ? { postTokens } : {}),
	};
}

function compactionDetail(
	auto: boolean,
	preTokens: number | undefined,
	postTokens: number | undefined,
): string {
	const detail = auto ? "Context compacted (auto)" : "Context compacted";
	if (preTokens === undefined) return detail;
	return postTokens === undefined
		? `${detail} · from ${fmtTokens(preTokens)}`
		: `${detail} · ${fmtTokens(preTokens)} → ${fmtTokens(postTokens)}`;
}

function apiRetryReason(
	message: SDKSystemLike & { subtype: "api_retry" },
): string {
	// error is SDKAssistantMessageError (string literal union)
	const errorKind: string = message.error ?? "unknown";
	const delayMs = message.retry_delay_ms;
	return [
		`Retrying (attempt ${message.attempt}/${message.max_retries})`,
		// error_status is number | null in the SDK type
		...(message.error_status != null ? [`HTTP ${message.error_status}`] : []),
		...(errorKind !== "unknown" ? [errorKind] : []),
		...(delayMs !== undefined
			? [`next in ${Math.round(delayMs / 100) / 10}s`]
			: []),
	].join(" · ");
}

const TOOL_DETAIL_FIELDS = new Map([
	["Bash", "command"],
	["Monitor", "command"],
	["Agent", "subagent_type"],
	["Task", "subagent_type"],
]);

/** The SDK's list as the task table holds it: plans are no tasks, and a listed task keeps its time. */
function listedTasks(
	ctx: ClaudeSessionContext,
	message: SDKSystemLike & { subtype: "background_tasks_changed" },
	now: number,
): readonly ListedTask[] {
	return message.tasks
		.filter(
			(task) => task.task_type !== "plan" && task.task_type !== "plan_mode",
		)
		.map((task) => ({
			id: task.task_id,
			...(task.run_id === undefined ? {} : { runId: task.run_id }),
			type: task.task_type,
			description: task.description,
			...(task.ambient ? { ambient: true as const } : {}),
			firstSeenAt:
				ctx.tasks?.listed?.find(({ id }) => id === task.task_id)?.firstSeenAt ??
				now,
		}));
}

function publishedBackgroundTask(
	ctx: ClaudeSessionContext,
	task: ListedTask,
): PublishedTask {
	const known = ctx.tasks?.facts.get(task.id);
	const ancestorTaskIds = taskAncestors(ctx, task.id, known?.parentTaskId);
	return {
		id: task.id,
		...(task.runId === undefined ? {} : { runId: task.runId }),
		type: task.type,
		description: task.description,
		...(task.ambient ? { ambient: true as const } : {}),
		firstSeenAt: Math.min(
			task.firstSeenAt,
			known?.startedAt ?? task.firstSeenAt,
		),
		...backgroundTaskDetail(ctx, task.type, known),
		...knownTaskLinks(known),
		...(ancestorTaskIds.length > 1 ? { ancestorTaskIds } : {}),
	};
}

function backgroundTaskDetail(
	ctx: ClaudeSessionContext,
	type: string,
	known: TaskFact | undefined,
): { readonly detail?: string } {
	const tool = known && ctx.messageOwnership?.toolInputFor(known.toolUseId);
	if (!tool) return {};
	const detail =
		type === "local_workflow" ? known?.workflowName : toolDetail(tool);
	return typeof detail === "string" && detail.trim() ? { detail } : {};
}

function toolDetail(tool: {
	readonly name: string;
	readonly input: unknown;
}): unknown {
	const field = TOOL_DETAIL_FIELDS.get(tool.name);
	return field && isRecord(tool.input) ? tool.input[field] : undefined;
}

function knownTaskLinks(known: TaskFact | undefined): {
	readonly childSessionId?: string;
	readonly parentTaskId?: string;
} {
	return {
		...(known?.childSessionId ? { childSessionId: known.childSessionId } : {}),
		...(known?.parentTaskId ? { parentTaskId: known.parentTaskId } : {}),
	};
}

/** The task's parent chain, nearest first, stopping at a cycle. */
export function taskAncestors(
	ctx: Pick<ClaudeSessionContext, "tasks">,
	taskId: string,
	parentTaskId: string | undefined,
): string[] {
	const ancestors: string[] = [];
	const seen = new Set([taskId]);
	for (let parent = parentTaskId; parent && !seen.has(parent); ) {
		seen.add(parent);
		ancestors.push(parent);
		parent = ctx.tasks?.facts.get(parent)?.parentTaskId;
	}
	return ancestors;
}

function serializeToolResultBlock(block: unknown): string {
	if (typeof block === "string") return block;
	if (isRecord(block) && block["type"] === "text") {
		const text = block["text"];
		if (typeof text === "string") return text;
	}
	return JSON.stringify(block);
}

function fmtTokens(tokens: number): string {
	return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : `${tokens}`;
}

/** conduit's tools under their canonical names, which the projection and frontend key off. */
function conduitOrSdkToolName(name: string): string {
	const bare = name.slice(CONDUIT_TOOL_PREFIX.length);
	return name.startsWith(CONDUIT_TOOL_PREFIX) &&
		conduitTool(CONDUIT_TOOLS, bare)
		? bare
		: name;
}

function canonicalToolName(
	toolName: string,
	input: CanonicalToolInput | unknown,
): string {
	return isRecord(input) && input["tool"] === "Task" ? "Task" : toolName;
}

type ContentBlock = (StreamEvent & {
	type: "content_block_start";
})["content_block"];

function isTaskTool(toolName: string): boolean {
	return toolName === "Agent" || toolName === "Task";
}

/** A tool's input streams as JSON: take it once it parses whole, and only when it changed. */
function bufferInputJson(tool: ToolInFlight, partialJson: string): void {
	tool.partialInputJson += partialJson;
	const parsed = parseJsonObject(tool.partialInputJson);
	if (!parsed) return;
	const fingerprint = JSON.stringify(parsed);
	if (tool.lastEmittedFingerprint === fingerprint) return;
	tool.lastEmittedFingerprint = fingerprint;
	tool.input = parsed;
	tool.bufferedInput = parsed;
}

function parseJsonObject(json: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(json);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

// A task's known fields fill its tool input, under any of the input's own names.
const TASK_INPUT_FIELDS = [
	["description", ["description"]],
	["prompt", ["prompt"]],
	["subagentType", ["subagentType", "subagent_type"]],
] as const;

function enrichTaskInput(
	rawInput: unknown,
	metadata: Record<string, unknown> = {},
): Record<string, unknown> {
	const input: Record<string, unknown> = isRecord(rawInput)
		? { ...rawInput }
		: {};
	for (const [field, inputNames] of TASK_INPUT_FIELDS) {
		const known = metadata[field];
		if (
			typeof known === "string" &&
			inputNames.every((name) => typeof input[name] !== "string")
		)
			input[field] = known;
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

/** Whether a tool launched a task that runs on in the background, so its result is a receipt, not its end. */
export function isBackgroundLaunch(
	ctx: Pick<ClaudeSessionContext, "tasks">,
	toolUseId: string,
): boolean {
	return backgroundTask(ctx, toolUseId) !== undefined;
}

function backgroundTask(
	ctx: Pick<ClaudeSessionContext, "tasks">,
	toolUseId: string,
) {
	for (const [taskId, task] of ctx.tasks?.facts ?? [])
		if (task.toolUseId === toolUseId && task.background)
			return { taskId, task };
	return undefined;
}

/** Records that a background tool's result was only its launch. */
function recordBackgroundLaunch(
	ctx: Pick<ClaudeSessionContext, "tasks">,
	toolUseId: string,
): boolean {
	const found = backgroundTask(ctx, toolUseId);
	if (!found) return false;
	ctx.tasks?.facts.set(found.taskId, {
		...found.task,
		backgroundCall: { toolUseId, ended: false },
	});
	return true;
}

/** Claims the end of a background tool call. Claude reports one end twice, as
 *  task_updated then task_notification, and only the first ends the call. */
export function claimBackgroundEnd(
	ctx: Pick<ClaudeSessionContext, "tasks">,
	toolUseId: string,
): boolean {
	const found = backgroundTask(ctx, toolUseId);
	const call = found?.task.backgroundCall;
	if (!found || (call?.ended && call.toolUseId === toolUseId)) return false;
	ctx.tasks?.facts.set(found.taskId, {
		...found.task,
		backgroundCall: { toolUseId, ended: true },
	});
	return true;
}

/** What names a task, from its stored record or its latest metadata. */
function taskIdentity(source: {
	readonly description?: unknown;
	readonly subagentType?: unknown;
	readonly workflowName?: unknown;
}) {
	const { description, subagentType, workflowName } = source;
	return {
		...(typeof description === "string" ? { description } : {}),
		...(typeof subagentType === "string" ? { subagentType } : {}),
		...(typeof workflowName === "string" ? { workflowName } : {}),
	};
}

/** A listed task as the translator publishes it. */
type PublishedTask = BackgroundTask & {
	/** The SDK's run id (8.3): the list names that Task Run. */
	readonly runId?: string;
	/** The SDK's: not activity, but still a live task (8.2). */
	readonly ambient?: true;
};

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
			readonly tasks: readonly (Omit<PublishedTask, "firstSeenAt"> & {
				readonly firstSeenAt?: number;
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
	// Per-request usage of the LAST main-chain assistant message. The SDK's
	// result.usage is cumulative across every API request in the turn (cache
	// reads re-count the whole prompt per tool round), so it wildly overstates
	// context occupancy. The last request's usage IS the current context.
	private lastMainRequestUsage: TokenCounts | undefined;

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
		terminalRunIds: readonly string[] = [],
	): Effect.Effect<void, EventSinkError> {
		return this.collectWrites(() =>
			this.translateMessage(ctx, message, terminalRunIds).pipe(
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
			terminalRunIds,
		);
	}

	private translateMessage(
		ctx: ClaudeSessionContext,
		message: SDKMessage,
		terminalRunIds: readonly string[] = [],
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			yield* this.observeSdkMessage(ctx, message);
			switch (message.type) {
				case "command_lifecycle":
					// A started input is answered by a new assistant message, even
					// when the SDK folds it into a turn that is still streaming.
					if (message.state === "started") this.currentAssistantMessageId = "";
					return;
				case "system":
					return yield* this.translateSystem(ctx, message);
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
					// (active_goal, auth_status, rate_limit_event, prompt_suggestion, etc.)
					return;
			}
		});
	}

	/** Any message carries the resume cursor, and may move the goal. */
	private observeSdkMessage(
		ctx: ClaudeSessionContext,
		message: SDKMessage,
	): Effect.Effect<void, EventSinkError> {
		// All SDK message variants carry session_id (required or optional),
		// but the union doesn't guarantee it statically — use an `in` guard.
		if ("session_id" in message && typeof message.session_id === "string")
			ctx.resumeSessionId = message.session_id;
		const tracker = (ctx.goalTracker ??= new ClaudeGoalTracker(ctx.sessionId));
		return this.pushGoalChange(
			ctx,
			tracker.observe(message, ctx.cumulativeTokens ?? 0),
		);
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
	): Effect.Effect<void, EventSinkError> {
		return Effect.suspend(() => {
			switch (message.subtype) {
				case "status":
					return this.translateStatus(ctx, message);
				case "compact_boundary":
					return this.push(
						ctx,
						makeProviderRuntimeEvent("session.compaction", ctx.sessionId, {
							sessionId: ctx.sessionId,
							state: "completed",
							...compactionCompleted(message.compact_metadata),
						}),
					);
				// SDK is retrying a failed API call. Surface it as
				// session.status:retry so the shell row can show retry progress
				// instead of silence. The reason travels as the status message.
				case "api_retry":
					return this.push(
						ctx,
						makeProviderRuntimeEvent(
							"session.status",
							ctx.sessionId,
							{
								sessionId: ctx.sessionId,
								status: "retry",
								message: apiRetryReason(message),
							},
							{ source: "api_retry" },
						),
					);
				// The full live set, replacing the previous one. Ambient tasks
				// (watchers, housekeeping) stay: the ledger reads them as monitoring
				// and still counts them (8.1 deletes the ambient filter).
				case "background_tasks_changed":
					return this.translateBackgroundTasksChanged(ctx, message);
				case "init":
					return this.translateInit(ctx, message);
				default:
					return this.translateTaskSystem(ctx, message);
			}
		});
	}

	private translateTaskSystem(
		ctx: ClaudeSessionContext,
		message: SDKSystemLike,
	): Effect.Effect<void, EventSinkError> {
		switch (message.subtype) {
			// Token usage updates. The SDK type declares usage as
			// { total_tokens, tool_uses, duration_ms } but runtime payloads
			// include input_tokens/output_tokens/cache_read_input_tokens.
			// Cast to Record for those extended fields not in the SDK type.
			case "task_progress":
				return this.translateTaskProgress(ctx, message);
			case "task_started":
				return this.translateTaskStarted(ctx, message);
			case "task_notification":
				return this.translateTaskNotification(ctx, message);
			case "task_updated":
				return this.translateTaskUpdated(ctx, message);
			default:
				// Ignore other system subtypes (hook_*, etc.)
				return Effect.void;
		}
	}

	private translateStatus(
		ctx: ClaudeSessionContext,
		message: SDKSystemLike & { subtype: "status" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			// Carries the mode only when it changed, and most statuses push
			// nothing, so report before deciding what to push.
			yield* this.reportPermissionMode(ctx, message.permissionMode);
			const event = statusEvent(ctx, message);
			if (event) yield* this.push(ctx, event);
		});
	}

	// task_updated names no tool call: its task_started did.
	private translateTaskUpdated(
		ctx: ClaudeSessionContext,
		message: SDKSystemLike & { subtype: "task_updated" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const task = ctx.tasks?.facts.get(message.task_id);
			if (!task) return;
			yield* this.pushTaskMetadata(
				ctx,
				task.toolUseId,
				claudeTaskUpdatedMetadata(message),
				message.patch.is_backgrounded === true,
			);
			// A foreground tool waits for its notification's summary or its result.
			const outcome = claudeTaskOutcome(message.patch.status);
			if (outcome && claimBackgroundEnd(ctx, task.toolUseId))
				yield* this.endTaskTool(ctx, task.toolUseId, outcome, null);
		});
	}

	private translateBackgroundTasksChanged(
		ctx: ClaudeSessionContext,
		message: SDKSystemLike & { subtype: "background_tasks_changed" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const now = yield* Clock.currentTimeMillis;
			const listed = listedTasks(ctx, message, now);
			ctx.tasks?.list(listed);
			const published = this.deps.onBackgroundTask?.({
				sessionId: ctx.sessionId,
				kind: "snapshot",
				tasks: listed.map((task) => publishedBackgroundTask(ctx, task)),
			});
			if (published) yield* published;
		});
	}

	private translateInit(
		ctx: ClaudeSessionContext,
		message: SDKSystemLike & { subtype: "init" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const evidence = modelEvidence(ctx, message.model);
			if (!ctx.currentRunId && ctx.currentTurnId) {
				ctx.pendingRunModel = { inputId: ctx.currentTurnId, model: evidence };
			}
			yield* this.push(
				ctx,
				makeProviderRuntimeEvent(
					"turn.model_resolved",
					ctx.sessionId,
					evidence,
				),
			);
			ctx.reportedApiModelId = message.model;
			yield* this.reportPermissionMode(ctx, message.permissionMode);
			this.warnOnModelDrift(ctx, message.model);
			if (!ctx.workspaceStartReported && isCleanPath(message.cwd)) {
				ctx.workspaceStartReported = true;
				yield* this.push(
					ctx,
					makeProviderRuntimeEvent("workspace.changed", ctx.sessionId, {
						path: message.cwd,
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
		});
	}

	private warnOnModelDrift(ctx: ClaudeSessionContext, model: string): void {
		if (
			ctx.expectedApiModelId === undefined ||
			isSameModelIdentity(ctx.expectedApiModelId, model)
		)
			return;
		(this.deps.logger ?? defaultLog).warn(
			`Claude model drift: session=${ctx.sessionId} requested=${ctx.currentModel ?? "<none>"} expected=${ctx.expectedApiModelId} actual=${model}`,
		);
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

	private translateTaskStarted(
		ctx: ClaudeSessionContext,
		message: SDKSystemLike & { subtype: "task_started" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			if (!message.tool_use_id) return;
			const startedAt =
				ctx.tasks?.facts.get(message.task_id)?.startedAt ??
				(yield* Clock.currentTimeMillis);
			yield* this.pushTaskMetadata(
				ctx,
				message.tool_use_id,
				claudeTaskStartedMetadata(message, startedAt),
				message.is_backgrounded === true,
			);
			const task = ctx.tasks?.facts.get(message.task_id);
			if (task) ctx.tasks?.facts.set(message.task_id, { ...task, startedAt });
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
			const toolUseId = message.tool_use_id;
			yield* this.pushTaskMetadata(
				ctx,
				toolUseId,
				claudeTaskNotificationMetadata(message),
			);
			// A tool still in flight ends with the report; a launched one already holds its receipt.
			const result = this.findInFlightTool(toolUseId, ctx)
				? message.summary || "Task completed"
				: null;
			const ends = isBackgroundLaunch(ctx, toolUseId)
				? claimBackgroundEnd(ctx, toolUseId)
				: result !== null;
			if (ends)
				yield* this.endTaskTool(
					ctx,
					toolUseId,
					claudeTaskOutcome(message.status),
					result,
				);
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

	/** `background`: the message marks the task backgrounded (ADR-0017), set-only on its row. */
	private pushTaskMetadata(
		ctx: ClaudeSessionContext,
		parentToolUseId: string,
		metadata: Record<string, unknown>,
		background = false,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const mark = background ? { background: true as const } : {};
			const providerTaskId = metadata["providerTaskId"];
			const taskId =
				typeof providerTaskId === "string" ? providerTaskId : undefined;
			const task =
				taskId === undefined ? undefined : ctx.tasks?.facts.get(taskId);
			const parentMessageId = this.latestAssistantMessageId(
				ctx,
				task?.parentMessageId,
			);
			const mergedMetadata = { ...taskIdentity(task ?? {}), ...metadata };
			if (taskId !== undefined)
				ctx.tasks?.facts.set(taskId, {
					...task,
					toolUseId: parentToolUseId,
					...(parentMessageId ? { parentMessageId } : {}),
					...taskIdentity(mergedMetadata),
					...mark,
				});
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
					...mark,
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
		const launched = backgroundTask(ctx, parentToolUseId)?.task.backgroundCall;
		if (launched?.toolUseId === parentToolUseId) return Effect.void;
		const tool = this.findInFlightTool(parentToolUseId, ctx);
		if (!tool)
			return this.startBackgroundBashTool(
				ctx,
				parentToolUseId,
				metadata,
				messageId,
			);
		if (!tool.pendingStart || !isTaskTool(tool.toolName)) return Effect.void;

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
			title: toolTitle("Bash"),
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

	/** A task's terminal report ends its tool with the task's outcome (ADR-0017). */
	private endTaskTool(
		ctx: ClaudeSessionContext,
		toolUseId: string,
		outcome: ReturnType<typeof claudeTaskOutcome>,
		result: string | null,
	): Effect.Effect<void, EventSinkError> {
		if (!outcome) return Effect.void;
		this.deleteInFlightTool(toolUseId, ctx);
		return this.push(
			ctx,
			makeProviderRuntimeEvent("tool.completed", ctx.sessionId, {
				messageId: this.latestAssistantMessageId(ctx),
				partId: toolUseId,
				result,
				outcome,
			}),
		);
	}

	private latestAssistantMessageId(
		ctx: ClaudeSessionContext,
		fallback = "",
	): string {
		return this.currentAssistantMessageId || ctx.lastAssistantUuid || fallback;
	}

	private taskMetadataForToolUseId(
		ctx: ClaudeSessionContext,
		parentToolUseId: string,
	): Record<string, unknown> | undefined {
		for (const [providerTaskId, task] of ctx.tasks?.facts ?? []) {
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

			yield* this.startStoppedToolUse(ctx, tool);
		});
	}

	/** A tool_use block's input is whole at its stop: start it now. It stays
	 *  in flight, and completes when its tool_result arrives. */
	private startStoppedToolUse(
		ctx: ClaudeSessionContext,
		tool: ToolInFlight,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			ctx.messageOwnership?.rememberToolInput(
				tool.itemId,
				tool.toolName,
				tool.bufferedInput ?? tool.input,
			);
			if (!tool.pendingStart) return;
			yield* this.pushBufferedToolStart(ctx, tool);
			yield* this.push(
				ctx,
				makeProviderRuntimeEvent("tool.running", ctx.sessionId, {
					messageId: this.currentAssistantMessageId,
					partId: tool.itemId,
				}),
			);
		});
	}

	/** Emit a buffered tool's tool.started, a task tool's input filled from its task. */
	private pushBufferedToolStart(
		ctx: ClaudeSessionContext,
		tool: ToolInFlight,
	): Effect.Effect<void, EventSinkError> {
		tool.pendingStart = false;
		const bufferedInput = tool.bufferedInput ?? tool.input;
		const finalInput = isTaskTool(tool.toolName)
			? enrichTaskInput(
					bufferedInput,
					this.taskMetadataForToolUseId(ctx, tool.itemId),
				)
			: bufferedInput;
		const input = normalizeToolInput(tool.toolName, finalInput);
		return this.push(
			ctx,
			makeProviderRuntimeEvent(
				"tool.started",
				ctx.sessionId,
				{
					messageId: this.currentAssistantMessageId,
					partId: tool.itemId,
					toolName: canonicalToolName(tool.toolName, input),
					callId: tool.itemId,
					input,
				},
				{ schemaVersion: 2 },
			),
		);
	}

	private handleBlockStart(
		ctx: ClaudeSessionContext,
		event: StreamEvent & { type: "content_block_start" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.suspend(() => {
			const block = event.content_block;
			switch (block.type) {
				case "text":
				case "thinking":
					return this.startTextBlock(ctx, event.index, block);
				case "tool_use":
				case "server_tool_use":
				case "mcp_tool_use":
					this.startToolBlock(ctx, event.index, block);
					return Effect.void;
				// Other SDK block types (redacted_thinking, web_search_tool_result,
				// web_fetch_tool_result, code_execution_tool_result,
				// bash_code_execution_tool_result, text_editor_code_execution_tool_result,
				// tool_search_tool_result, mcp_tool_result, container_upload,
				// compaction) are silently ignored — they don't map to canonical events.
				default:
					return Effect.void;
			}
		});
	}

	private startTextBlock(
		ctx: ClaudeSessionContext,
		index: number,
		block: Extract<ContentBlock, { type: "text" | "thinking" }>,
	): Effect.Effect<void, EventSinkError> {
		const itemId = randomUUID();
		const isText = block.type === "text";
		ctx.inFlightTools.set(index, {
			itemId,
			toolName: isText ? "__text" : "__thinking",
			title: isText ? "Assistant message" : "Thinking",
			input: {},
			partialInputJson: "",
		});
		return this.emitLedger(ctx, this.currentAssistantMessageId || itemId, [
			...this.ledger.blockStart(index, block.type, itemId),
			...this.ledger.blockDelta(
				index,
				block.type === "text" ? block.text : block.thinking,
			),
		]);
	}

	/** tool.started waits for the block's stop, when its input is whole. */
	private startToolBlock(
		ctx: ClaudeSessionContext,
		index: number,
		block: Extract<
			ContentBlock,
			{ type: "tool_use" | "server_tool_use" | "mcp_tool_use" }
		>,
	): void {
		const toolName = conduitOrSdkToolName(block.name ?? "unknown");
		const itemId = block.id ?? randomUUID();
		this.rememberToolOwner(ctx, itemId, this.currentAssistantMessageId);
		ctx.inFlightTools.set(index, {
			itemId,
			toolName,
			title: toolTitle(toolName),
			input: isRecord(block.input) ? block.input : {},
			partialInputJson: "",
			pendingStart: true,
		});
	}

	private handleBlockDelta(
		ctx: ClaudeSessionContext,
		event: StreamEvent & { type: "content_block_delta" },
	): Effect.Effect<void, EventSinkError> {
		return Effect.suspend(() => {
			const tool = ctx.inFlightTools.get(event.index);
			const delta = event.delta;
			switch (delta.type) {
				case "text_delta":
					return this.streamText(ctx, event.index, tool, "text", delta.text);
				case "thinking_delta":
					return this.streamText(
						ctx,
						event.index,
						tool,
						"thinking",
						delta.thinking,
					);
				case "input_json_delta":
					if (tool) bufferInputJson(tool, delta.partial_json);
					return Effect.void;
				// Other SDK delta types (citations_delta, signature_delta,
				// compaction_delta) are silently ignored.
				default:
					return Effect.void;
			}
		});
	}

	private streamText(
		ctx: ClaudeSessionContext,
		index: number,
		tool: ToolInFlight | undefined,
		type: "text" | "thinking",
		text: string,
	): Effect.Effect<void, EventSinkError> {
		if (text.length === 0) return Effect.void;
		const partId = tool ? tool.itemId : this.nextPartId();
		const messageId =
			this.currentAssistantMessageId || tool?.itemId || randomUUID();
		return this.emitLedger(ctx, messageId, [
			...this.ledger.blockStart(index, type, partId),
			...this.ledger.blockDelta(index, text),
		]);
	}

	private translateAssistantSnapshot(
		ctx: ClaudeSessionContext,
		message: SDKAssistantMessage,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			ctx.lastAssistantUuid = message.uuid;
			// Main chain only — subagent messages carry parent_tool_use_id and
			// live in their own context.
			const mainChain = message.parent_tool_use_id == null;
			if (mainChain) yield* this.observeMainRequest(ctx, message);

			const snapshotId = this.assistantSnapshotMessageId(message);
			const messageId = this.currentAssistantMessageId || snapshotId;
			this.currentAssistantMessageId = messageId;
			// A turn with partial messages has already opened this scope from
			// `message_start`, so this is a no-op there; a turn without them
			// opens it here. Subagent frames carry their own API message id and
			// must never advance the main chain's step.
			if (mainChain) this.ledger.messageStart(messageId, snapshotId);

			const content = message.message.content;
			if (!Array.isArray(content)) return;
			for (const block of content) {
				if (block.type === "tool_use")
					this.rememberToolOwner(ctx, block.id, messageId);
			}

			// A snapshot block is the earliest block of its kind in this scope
			// that no snapshot has claimed yet — order, never index (per-block
			// snapshots restart their content array at 0) and never text (a
			// MessageDisplay hook may have rewritten it on the way here).
			const parentToolUseId = message.parent_tool_use_id ?? null;
			for (const { type, text } of readableSnapshotBlocks(content)) {
				yield* this.emitLedger(
					ctx,
					messageId,
					this.ledger.snapshot({ parentToolUseId, type, text }),
				);
			}
		});
	}

	/** Report the model that served a main-chain request, then capture its usage. */
	private observeMainRequest(
		ctx: ClaudeSessionContext,
		message: SDKAssistantMessage,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			yield* this.reportServingModel(ctx, message.message.model);
			const usage = (message.message as { usage?: unknown }).usage;
			if (
				isRecord(usage) &&
				USAGE_TOKEN_FIELDS.some((field) => typeof usage[field] === "number")
			)
				this.lastMainRequestUsage = tokenCounts(usage);
		});
	}

	// `init` only arrives at query creation, so after a mid-session setModel
	// the assistant message is the first honest report of which model
	// actually served the turn. `init` echoes the outbound id
	// (`claude-opus-5[1m]`); the API reports the bare one (`claude-opus-5`).
	// Comparing identities keeps a 1M window from looking like a model change
	// on every turn. `<synthetic>` marks a reply Claude Code wrote itself
	// (quota exhausted, unsupported slash command): no model served it.
	private reportServingModel(
		ctx: ClaudeSessionContext,
		servedBy: unknown,
	): Effect.Effect<void, EventSinkError> {
		if (typeof servedBy !== "string" || servedBy === "<synthetic>")
			return Effect.void;
		if (
			ctx.reportedApiModelId !== undefined &&
			isSameModelIdentity(servedBy, ctx.reportedApiModelId)
		)
			return Effect.void;
		ctx.reportedApiModelId = servedBy;
		return this.push(
			ctx,
			makeProviderRuntimeEvent(
				"turn.model_resolved",
				ctx.sessionId,
				modelEvidence(ctx, servedBy),
			),
		);
	}

	private translateUserToolResults(
		ctx: ClaudeSessionContext,
		message: SDKUserMessage,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const content = message.message.content;
			if (!Array.isArray(content)) return;
			const results = content.flatMap((block) =>
				isToolResultBlock(block) ? [block] : [],
			);
			for (const block of results) {
				const tool = block.tool_use_id
					? this.findInFlightTool(block.tool_use_id, ctx)
					: undefined;
				if (tool)
					yield* this.completeToolResult(
						ctx,
						message,
						block,
						tool,
						results.length === 1,
					);
			}
		});
	}

	private completeToolResult(
		ctx: ClaudeSessionContext,
		message: SDKUserMessage,
		block: ToolResultBlock,
		tool: ToolInFlight,
		single: boolean,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const resultContent = toolResultText(tool.toolName, block.content);
			const path = this.workspaceMove(ctx, message, block, tool, single);
			this.deleteInFlightTool(tool.itemId, ctx);
			if (!block.is_error && recordBackgroundLaunch(ctx, tool.itemId))
				return yield* this.push(
					ctx,
					makeProviderRuntimeEvent("tool.running", ctx.sessionId, {
						messageId: this.currentAssistantMessageId,
						partId: tool.itemId,
						result: resultContent,
					}),
				);
			const fileChanges = completedFileChanges(
				tool,
				block.is_error,
				single ? message.tool_use_result : undefined,
			);
			if (resultContent.length > 0) {
				yield* this.push(
					ctx,
					makeProviderRuntimeEvent("tool.running", ctx.sessionId, {
						messageId: this.currentAssistantMessageId,
						partId: tool.itemId,
					}),
				);
			}
			yield* this.push(
				ctx,
				makeProviderRuntimeEvent("tool.completed", ctx.sessionId, {
					messageId: this.currentAssistantMessageId,
					partId: tool.itemId,
					result: resultContent || null,
					outcome: block.is_error ? "failed" : "succeeded",
					...(block.is_error
						? {}
						: conduitToolRefs(tool.toolName, resultContent)),
					...fileChanges,
					...(path !== undefined
						? {
								metadata: {
									workspace: {
										path,
										entered: tool.toolName === "EnterWorktree",
									},
								},
							}
						: {}),
				}),
			);
			if (path !== undefined) {
				yield* this.push(
					ctx,
					makeProviderRuntimeEvent("workspace.changed", ctx.sessionId, {
						path,
						source: "tool",
					}),
				);
			}
		});
	}

	/** Where a main-chain worktree move left the session, if it reported one. */
	private workspaceMove(
		ctx: ClaudeSessionContext,
		message: SDKUserMessage,
		block: ToolResultBlock,
		tool: ToolInFlight,
		single: boolean,
	): string | undefined {
		if (
			(tool.toolName !== "EnterWorktree" && tool.toolName !== "ExitWorktree") ||
			message.parent_tool_use_id != null ||
			block.is_error
		)
			return undefined;
		if (!single) {
			(this.deps.logger ?? defaultLog).warn(
				`Claude ${tool.toolName} workspace result was not applied: multiple tool results in one message; session=${ctx.sessionId} call=${block.tool_use_id}`,
			);
			return undefined;
		}
		return reportedWorkspacePath(
			message.tool_use_result,
			tool.toolName === "EnterWorktree",
		);
	}

	private translateResult(
		ctx: ClaudeSessionContext,
		result: SDKResultMessage,
		terminalRunIds: readonly string[],
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			if (isCleanSuccess(result))
				yield* this.pushGoalChange(ctx, ctx.goalTracker?.resume());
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
			} else if (result.subtype !== "success") {
				yield* this.pushTurnError(
					ctx,
					{ error: result.errors.join("; ") || "Unknown error" },
					terminalRunIds,
				);
			} else if (result.is_error) {
				// Success subtype with is_error=true: the SDK wraps an upstream API
				// error (e.g. "unknown provider for model X", 502s after all retries,
				// reasoning_effort validation failures) as a synthetic successful
				// completion whose `result` field contains the error text. Surface
				// this as a turn.error so the UI shows the message instead of a
				// silent empty assistant reply.
				yield* this.pushTurnError(
					ctx,
					{
						error: result.result || "Provider returned an error",
						code: "provider_error",
					},
					terminalRunIds,
				);
			} else {
				yield* this.completeTurn(ctx, result, terminalRunIds);
			}
			yield* this.endTurn(ctx);
		});
	}

	private pushTurnError(
		ctx: ClaudeSessionContext,
		failure: { readonly error: string; readonly code?: "provider_error" },
		terminalRunIds: readonly string[],
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			yield* this.pushGoalChange(ctx, ctx.goalTracker?.pause(failure.error));
			yield* this.pushResult(
				ctx,
				makeProviderRuntimeEvent("turn.error", ctx.sessionId, {
					// The SDK uuid names no turn; empty ends the running one.
					messageId: this.currentAssistantMessageId || "",
					...failure,
				}),
				terminalRunIds,
			);
		});
	}

	private completeTurn(
		ctx: ClaudeSessionContext,
		result: SDKResultSuccess,
		terminalRunIds: readonly string[],
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			yield* this.pushResultText(ctx, result);
			// Usage totals describe this result; context is the last main request.
			const contextTokens = requestContextTokens(this.lastMainRequestUsage);
			const window = contextWindow(
				result.modelUsage,
				ctx.currentApiModelId ?? ctx.currentModel,
			);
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
					tokens: {
						...resultTokenCounts(result.usage),
						...(window ? { contextWindow: window } : {}),
					},
					duration: result.duration_ms,
					providerStateUpdates: claudeProviderStateUpdates(ctx, true).map(
						({ key, value }) => ({ key, value: String(value) }),
					),
				}),
				terminalRunIds,
			);
		});
	}

	// If the SDK bypassed streaming (short responses, slash commands handled
	// locally, skill lookups), the full response text lives in `result.result`.
	// Emit a synthetic text.delta so the UI renders it as an assistant bubble.
	// Skip when any assistant message was already seen — streaming already
	// delivered the content to avoid duplicate rendering.
	private pushResultText(
		ctx: ClaudeSessionContext,
		result: SDKResultSuccess,
	): Effect.Effect<void, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const text = result.result;
			if (
				!(text && text.length > 0) ||
				ctx.lastAssistantUuid ||
				this.currentAssistantMessageId
			)
				return;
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
					text,
				}),
			);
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
	 *  Emits tool.started for each buffered tool; it ends with its Run (ADR-0017 4). */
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
				yield* this.pushBufferedToolStart(ctx, tool);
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
		const runId = ctx.messageRunIds?.get(messageId) ?? outputRunId(ctx);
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
		const write = sink.push(attributeEvent(ctx, event));
		if (!this.bufferedWrites) return write;
		this.bufferedWrites.push(write);
		return Effect.void;
	}
}

/** The run whose output is live: the current run's, or the one accepted for it. */
function outputRunId(ctx: ClaudeSessionContext): string | undefined {
	return ctx.currentRunId ?? ctx.acceptedOutputOwner?.runId;
}

type EventRefs = { readonly messageId?: string; readonly partId?: string };

function eventRefs(event: ProviderRuntimeEvent): EventRefs {
	if (!isRecord(event.data)) return {};
	const { messageId, partId } = event.data;
	return {
		...(typeof messageId === "string" ? { messageId } : {}),
		...(typeof partId === "string" ? { partId } : {}),
	};
}

/** Stamp an event with its run, and a tool's progress with its launching message. */
function attributeEvent(
	ctx: ClaudeSessionContext,
	event: ProviderRuntimeEvent,
): ProviderRuntimeEvent {
	const refs = eventRefs(event);
	const liveRunId = outputRunId(ctx);
	if (event.type === "message.created")
		recordMessageRun(ctx, refs.messageId, liveRunId);
	const owned = withLaunchingMessage(ctx, event, refs.partId);
	const runId = owned.runId ?? impliedRunId(ctx, event.type, refs, liveRunId);
	return runId ? { ...owned, runId } : owned;
}

function recordMessageRun(
	ctx: ClaudeSessionContext,
	messageId: string | undefined,
	runId: string | undefined,
): void {
	if (messageId !== undefined && runId)
		(ctx.messageRunIds ??= new Map()).set(messageId, runId);
}

/** A tool's lifecycle events name the message that launched it. */
function withLaunchingMessage(
	ctx: ClaudeSessionContext,
	event: ProviderRuntimeEvent,
	partId: string | undefined,
): ProviderRuntimeEvent {
	const ownerMessageId =
		partId === undefined ? undefined : ctx.toolMessageIds?.get(partId);
	if (!ownerMessageId) return event;
	switch (event.type) {
		case "tool.started":
		case "tool.running":
		case "tool.completed":
			return isRecord(event.data)
				? { ...event, data: { ...event.data, messageId: ownerMessageId } }
				: event;
		default:
			return event;
	}
}

/** An event without its own run takes its turn's, its tool's, or its message's. */
function impliedRunId(
	ctx: ClaudeSessionContext,
	type: string,
	refs: EventRefs,
	liveRunId: string | undefined,
): string | undefined {
	if (type.startsWith("turn.")) return liveRunId;
	if (type.startsWith("tool.") && refs.partId !== undefined)
		return ctx.toolRunIds?.get(refs.partId);
	if (refs.messageId !== undefined)
		return ctx.messageRunIds?.get(refs.messageId);
	return liveRunId;
}
