// src/lib/provider/claude/types.ts
/**
 * Types used by the Claude Agent SDK provider instance.
 *
 * The SDK's `query()` returns a long-lived session: you feed it an
 * AsyncIterable of user messages and read back an AsyncIterable of SDK
 * messages. One `query()` runs for the entire conduit session (not per turn).
 * sendTurnEffect() enqueues into the prompt queue; a background consumer drains
 * the output stream and translates events for EventSink.
 *
 * SDK types are imported from `@anthropic-ai/claude-agent-sdk` and
 * re-exported for convenience. Conduit-specific types (session context,
 * pending approvals, tool tracking, etc.) are defined here.
 */

import type { Effect, Fiber, Semaphore } from "effect";
import type { ClaudeSDKCommandLifecycleMessage } from "../../contracts/providers/claude-agent-sdk.js";
import type { ProviderRuntimeEventPayloadMap } from "../../contracts/providers/provider-runtime-event.js";
import type { NativeThread } from "../../persistence/effect/provider-state-effect.js";
import type { SessionPermissionMode } from "../../shared-types.js";
import type { ClaudeAdapterError } from "../event-sink-errors.js";
import type {
	EventSink,
	PermissionDecision,
	PreWarmSessionInput,
	ResolvedSendTurnInput,
} from "../types.js";
import type { ClaudeGoalTracker } from "./claude-goal-tracker.js";
import type { ClaudeMessageOwnership } from "./claude-message-ownership.js";
import type {
	ClaudeConfigDir,
	ClaudeLaunchConfig,
	ClaudeLogin,
} from "./claude-sdk-env.js";
import type { ClaudeSubagentTranscriptCursor } from "./claude-subagent-materializer.js";
import type { EffectPromptQueueClosed } from "./effect-prompt-queue.js";

/** conduit's tools sit on one in-process MCP server; the agent sees this prefix on their names. */
export const CONDUIT_MCP_SERVER = "conduit";
export const CONDUIT_TOOL_PREFIX = `mcp__${CONDUIT_MCP_SERVER}__`;

export type ClaudeSendTurnInput = ResolvedSendTurnInput & ClaudeLaunchConfig;
export type ClaudePreWarmSessionInput = PreWarmSessionInput &
	ClaudeLaunchConfig;

/** Persisted child transcript state carried across the runner boundary as data. */
export interface ClaudeSubagentTranscriptSnapshot {
	readonly messages: readonly {
		readonly id: string;
		readonly role: "user" | "assistant";
	}[];
	readonly parts: readonly {
		readonly id: string;
		readonly messageId: string;
		readonly type: string;
		readonly text: string | null;
		readonly status: string | null;
	}[];
}

export interface ClaudeThreadReadInput {
	readonly cursor?: string | undefined;
	readonly textOffset?: number | undefined;
	readonly limit?: number | undefined;
}

export type ClaudeThreadReadResult =
	| {
			readonly items: readonly {
				readonly id: string;
				readonly role: string;
				readonly text: string;
				readonly textOffset: number;
				readonly interrupted: boolean;
			}[];
			readonly nextCursor?: string;
			readonly nextTextOffset?: number;
	  }
	| { readonly code: string; readonly message: string };

// Imported from the real Claude Agent SDK and re-exported so that internal
// modules can import from "./types.js" without depending on the SDK directly.

export type {
	CanUseTool,
	Options,
	PermissionMode,
	PermissionResult,
	PermissionUpdate,
	PermissionUpdateDestination,
	SDKAPIRetryMessage,
	SDKAssistantMessage,
	SDKPartialAssistantMessage,
	SDKResultError,
	SDKResultMessage,
	SDKResultSuccess,
	SDKStatusMessage,
	SDKSystemMessage,
	SDKTaskProgressMessage,
	SDKUserMessage,
	SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";

import type {
	SDKActiveGoalMessage,
	SDKPartialAssistantMessage,
	Query as SDKQuery,
	SDKMessage as SDKStreamMessage,
	SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

// active_goal is declared by the SDK separately from its iterator's union.
// Accept it if a future CLI forwards this currently internal envelope.
// command_lifecycle is emitted by the CLI but not yet declared by the SDK.
export type SDKMessage =
	| SDKStreamMessage
	| SDKActiveGoalMessage
	| ClaudeSDKCommandLifecycleMessage;

// Keep SDK query controls while allowing the wire vocabulary accepted above.
export type Query = Omit<
	SDKQuery,
	keyof AsyncGenerator<SDKStreamMessage, void, unknown>
> &
	AsyncGenerator<SDKMessage, void, unknown>;

// BetaRawMessageStreamEvent is not directly exported by the SDK, but we
// can extract it from SDKPartialAssistantMessage. This is a discriminated
// union with type: 'message_start' | 'message_delta' | 'message_stop' |
// 'content_block_start' | 'content_block_delta' | 'content_block_stop'.
// The SDK's typings omit the SSE keepalive `ping` event, but the runtime
// passes it through (observed live 2026-07-15); widen so handlers can ignore
// it explicitly instead of failing decode.
export type StreamEvent =
	| SDKPartialAssistantMessage["event"]
	| { readonly type: "ping" };

// Multiple SDK types share `type: 'system'` but differ in `subtype`.
// When `translate()` switches on `message.type === 'system'`, TypeScript
// narrows to this union. Further narrowing on `subtype` is done inside
// `translateSystem()`.
export type SDKSystemLike = Extract<
	import("@anthropic-ai/claude-agent-sdk").SDKMessage,
	{ type: "system" }
>;

/** Cursor metadata for the live SDK query. Durable resume state uses NativeThread. */
export interface ClaudeResumeCursor {
	readonly resumeSessionId?: string;
	readonly lastAssistantUuid?: string;
	readonly turnCount: number;
}

/**
 * Answers one in-flight `canUseTool` callback, keyed by the SDK's request id.
 * The ask itself (tool, input, questions) is the permission.asked or
 * question.asked event, read from pending_approvals; its pending status and
 * timeout are the Run Ledger's. `registeredAt` is when this waiter began
 * (epoch ms), which fences a delayed Stop's `requestedAt` cutoff.
 */
export interface ApprovalResolver {
	readonly registeredAt: number;
	resolve(
		decision: PermissionDecision,
	): Effect.Effect<void, ClaudeAdapterError>;
}

export interface QuestionResolver {
	readonly registeredAt: number;
	resolve(
		answers: Record<string, unknown>,
	): Effect.Effect<void, ClaudeAdapterError>;
	reject(error: Error): Effect.Effect<void, ClaudeAdapterError>;
}

/**
 * Tracks a tool_use content block while it streams so that tool.running
 * events can be emitted as input_json deltas arrive.
 */
export interface ToolInFlight {
	readonly itemId: string;
	readonly toolName: string;
	readonly title: string;
	input: Record<string, unknown>;
	partialInputJson: string;
	lastEmittedFingerprint?: string;
	/** Tool_use blocks buffer until content_block_stop. */
	pendingStart?: boolean;
	/** Accumulated parsed input from input_json_delta. */
	bufferedInput?: Record<string, unknown>;
}

export interface ClaudeSubagentTaskContext {
	readonly toolUseId: string;
	readonly childSessionId?: string;
	readonly parentMessageId?: string;
	readonly description?: string;
	readonly subagentType?: string;
	readonly workflowName?: string;
	/** The task that started this one, for a task started inside an agent. */
	readonly parentTaskId?: string;
	/** Epoch ms when conduit first saw task_started: a running task's clock. */
	readonly startedAt?: number;
	readonly pausedAt?: number | null;
	readonly pausedMs?: number;
	/** The task runs on in the background, so its tool's result is a launch receipt. */
	readonly background?: true;
	/** The background tool call whose launch receipt or end was already sent. */
	readonly backgroundCall?: {
		readonly toolUseId: string;
		readonly ended: boolean;
	};
	/** The task's terminal report, independent of transcript read success. */
	readonly outcome?: "completed" | "error" | "interrupted";
	readonly failureMessage?: string;
}

export interface ClaudeSubagentLivePoller {
	readonly sdkSubagentId: string;
	readonly childSessionId: string;
	readonly parentClaudeSessionId: string;
	active: boolean;
	fiber?: Fiber.Fiber<void, never>;
}

/**
 * Per-session Claude state keyed by conduit sessionId. The Effect-owned Claude
 * provider runtime stores these contexts and owns the SDK stream fibers.
 */
/** State retained by the session controller when its account-bound query closes. */
export interface ClaudeSessionController {
	readonly goalTracker: ClaudeGoalTracker;
	readonly approvalResolvers: Map<string, ApprovalResolver>;
	readonly questionResolvers: Map<string, QuestionResolver>;
	readonly messageOwnership: ClaudeMessageOwnership;
	readonly messageOwnershipPermit: Semaphore.Semaphore;
	readonly messageRunIds: Map<string, string>;
	readonly toolRunIds: Map<string, string>;
	readonly toolMessageIds: Map<string, string>;
	readonly subagentTasks: Map<string, ClaudeSubagentTaskContext>;
	readonly subagentPollers: Map<string, ClaudeSubagentLivePoller>;
	readonly subagentTranscripts: Map<string, ClaudeSubagentTranscriptCursor>;
	readonly failedSubagentSessions: Set<string>;
	readonly subagentRunIds: Map<string, string>;
}

export interface ClaudeSessionContext {
	readonly sessionId: string;
	readonly controller?: ClaudeSessionController;
	readonly login?: ClaudeLogin;
	/** Query replacement leaves controller ownership open; session end closes it. */
	rebinding?: boolean;
	readonly instanceId?: string;
	readonly nativeThread?: NativeThread | undefined;
	readonly workspaceRoot: string;
	goalTracker?: ClaudeGoalTracker;
	cumulativeTokens?: number;
	readonly startedAt: string;
	readonly promptQueue: PromptQueueController;
	readonly query: Query;
	/** Claude config directory selected when this SDK query was created. */
	readonly configDir: ClaudeConfigDir;
	/** Serializes turn admission while each caller awaits the prior turn.
	 *  Runtime-owned contexts always set this; translator-only test contexts may omit it. */
	readonly turnAdmissionSemaphore?: Semaphore.Semaphore;
	readonly approvalResolvers: Map<string, ApprovalResolver>;
	readonly questionResolvers: Map<string, QuestionResolver>;
	readonly inFlightTools: Map<number, ToolInFlight>;
	readonly subagentTasks?: Map<string, ClaudeSubagentTaskContext>;
	readonly subagentPollers?: Map<string, ClaudeSubagentLivePoller>;
	messageOwnership?: ClaudeMessageOwnership;
	/** Serializes ownership decisions and their delivery across SDK and feed inputs. */
	messageOwnershipPermit?: Semaphore.Semaphore;
	/** Shared by stream routing and transcript reads, retained across parent results. */
	subagentTranscripts?: Map<string, ClaudeSubagentTranscriptCursor>;
	failedSubagentSessions?: Set<string>;
	/** The observed run each child session's transcript prompt opened, until its final read. */
	subagentRunIds?: Map<string, string>;
	/** Ownership-end settlement fences final reads that were already in flight. */
	subagentRunsClosed?: boolean;
	/** EventSink for this session — updated on each turn (latest sink wins). */
	eventSink: EventSink | undefined;
	currentTurnId: string | undefined;
	currentTurnStartedAt?: number;
	/** Set only when the SDK accepts an input, retained until its result. */
	currentRunId?: string | undefined;
	/** Native output can resume after a result while another input awaits intake. */
	acceptedOutputOwner?: {
		readonly inputId: string;
		readonly runId: string;
		readonly userMessageId: string;
	};
	/** Stop's captured runs cannot take new members while this query stays live. */
	closedRunIds?: Set<string>;
	/**
	 * J6 (AMENDMENT-2026-11-16): steers the SDK started inside the open run, by
	 * input id. Each holds its sink until that run's result joins it or leaves
	 * it to start its own run.
	 */
	placedSteers?: Map<string, ResolvedSendTurnInput>;
	/** J6 (AMENDMENT-2026-11-16): inputs the interrupt receipt says will still run. */
	stillQueued?: ReadonlySet<string> | undefined;
	/** Init can report a model before the SDK accepts the first input. */
	pendingRunModel?:
		| {
				readonly inputId: string;
				readonly model: ProviderRuntimeEventPayloadMap["turn.model_resolved"];
		  }
		| undefined;
	/** Explicit owners keep delayed message/tool updates out of newer runs. */
	messageRunIds?: Map<string, string>;
	toolRunIds?: Map<string, string>;
	toolMessageIds?: Map<string, string>;
	/** Canonical prompt identity, retained for late rejected background notices. */
	currentUserMessageId?: string | undefined;
	/** A returning account's failed resume is retried by the server gate. */
	resumeFallbackAllowed?: boolean;
	/** Remains true for this query after its first system/init message. */
	queryInitialized?: boolean;
	/** One SDK cwd backstop report per query, independent of turn resets. */
	workspaceStartReported?: boolean;
	usageLimit?:
		| { readonly rateLimitType: string; readonly resetsAt?: number }
		| undefined;
	usageLimitReported?: boolean | undefined;
	/** Synthetic SDK rounds wait for their result before translation. */
	pendingSyntheticMessages?: SDKMessage[] | undefined;
	/** True from prompt submit or an autonomous SDK turn until its result. The SDK's
	 *  system/init reports idle to clear a busy status stranded by a crash
	 *  mid-turn, but it arrives ~1s AFTER the prompt starts — so it needs to
	 *  know whether a turn is actually running. currentTurnId cannot answer
	 *  that: it is set at submit and never cleared. */
	turnInFlight?: boolean;
	/** A wake's turnInFlight is set: its turn_started is reported, its turn_ended not yet (2.1 row 215). */
	wakeTurn?: boolean;
	/** Native commands (8.5) sent into this query and not yet answered by their result. */
	nativeCommandIds?: Set<string>;
	/** A native command's synthetic reply, held until its zero-turn result names the input. */
	nativeReply?: SDKMessage | undefined;
	/** The native command the CLI started last: the input a synthetic reply answers. */
	nativeStarted?: string | undefined;
	/** Number of live tasks in the latest filtered SDK snapshot, including monitors. */
	liveBackgroundTaskCount?: number;
	/** The task list last reported, as JSON: an unchanged one is not sent again. */
	sentBackgroundTasks?: string;
	/** Input whose Stop kept the query live for background tasks or a pending steer. */
	interruptInputId?: string | undefined;
	/** The terminal result covers the interrupted input. Set only while translating it. */
	interruptRequested?: boolean;
	/** Conduit's requested catalog/base model id for the current turn. */
	currentModel: string | undefined;
	/** Exact model id sent to the Claude SDK after context-window normalization. */
	currentApiModelId?: string;
	/** Oracle-normalized model id expected from the SDK's system/init report. */
	expectedApiModelId?: string;
	/** Last model id reported as actually serving this session, so a mid-session
	 *  switch re-reports instead of leaving the creation-time model standing. */
	reportedApiModelId?: string;
	/** Last permission mode the SDK reported for this session. The SDK owns the
	 *  live mode, so this -- not conduit's stored request -- is what conduit has
	 *  been told is in force. Undefined until the first system/init lands, which
	 *  is why the first report always fires. */
	reportedPermissionMode?: SessionPermissionMode;
	currentAgent?: string;
	/** Reasoning effort in force on the live query. Undefined means SDK default. */
	currentVariant?: string;
	/** A prior admission may have partially mutated the SDK query. The next
	 *  admission must re-apply both model and effort before enqueueing. */
	settingsOutOfSync?: boolean;
	resumeSessionId: string | undefined;
	lastAssistantUuid: string | undefined;
	/** Message identity linked to the active turn, available before its SDK snapshot. */
	activeAssistantMessageId?: string;
	turnCount: number;
	stopped: boolean;
}

/**
 * Minimal interface the PromptQueue implementation must satisfy. Defined
 * here to decouple ClaudeSessionContext from the concrete class.
 */
export interface PromptQueueController extends AsyncIterable<SDKUserMessage> {
	/** Fails once the queue is closed, so a sender never waits on a lost prompt. */
	enqueue(
		message: SDKUserMessage,
		signal?: AbortSignal,
	): Effect.Effect<void, EffectPromptQueueClosed>;
	/** True only when the input has not crossed the SDK iterator boundary. */
	recall(inputId: string): Effect.Effect<boolean>;
	close(): Effect.Effect<void>;
}
