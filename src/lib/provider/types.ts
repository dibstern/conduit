// src/lib/provider/types.ts
// Core interface and supporting types for provider execution instances.
// Instances are execution-only — they don't own sessions, messages, or history.
// Conduit owns all state. Instances turn prompts into event streams.

import type { Effect, Scope, Stream } from "effect";
import type { Account } from "../contracts/account.js";
import type { AttachmentRef } from "../contracts/attachment-ref.js";
import type { ProviderSessionCapabilities } from "../contracts/provider-instance.js";
import type { ProviderRuntimeEvent } from "../contracts/providers/provider-runtime-event.js";
import type {
	SessionGoalChangedPayload,
	SessionHandoffDeliveredPayload,
} from "../contracts/stored-event.js";
import type { ModelInfo as WireModelInfo } from "../contracts/ws-rpc.js";
import type { NativeThread } from "../persistence/effect/provider-state-effect.js";
import type {
	ProviderPermissionUpdate,
	SessionPermissionMode,
} from "../shared-types.js";
import type {
	ClaudeConfigDir,
	ClaudeLaunchConfig,
} from "./claude/claude-sdk-env.js";
import type { ProviderInstanceFailure } from "./errors.js";
import type { EventSinkError } from "./event-sink-errors.js";
import type { Evidence, RunEffect } from "./run-ledger/run-ledger-model.js";

export type PermissionDecision = "once" | "always" | "reject";

export interface PermissionRequest {
	readonly requestId: string;
	readonly runId?: string;
	readonly toolName: string;
	readonly toolInput: Record<string, unknown>;
	readonly sessionId: string;
	readonly turnId: string;
	readonly providerItemId: string;
	readonly always?: string[];
	readonly permissionSuggestions?: readonly ProviderPermissionUpdate[];
	readonly permissionTitle?: string;
	readonly permissionDisplayName?: string;
	readonly permissionDescription?: string;
	/** The provider's own explanation of why it asked, e.g. a safety check
	 *  that fires even in bypass mode. */
	readonly permissionReason?: string;
}

export interface PermissionResponse {
	readonly decision: PermissionDecision;
	readonly permissionUpdates?: readonly ProviderPermissionUpdate[];
}

/** Stable identity and answer data for a committed provider control. */
export interface ProviderControlContext {
	readonly commandId: string;
	readonly providerProcessId: string;
	/** Original Stop cutoff, before its owner snapshot and delivery. */
	readonly requestedAt?: number;
	/** Conditional End for the original Stop cohort only. */
	readonly retireRunIds?: readonly string[];
	/** An End that retires the runner for its project's removal (3.11). */
	readonly projectRemoved?: true;
	readonly response?: PermissionResponse;
	readonly operation?: "reply" | "reject";
}

export type ProviderControlCommandStatus =
	| "not_received"
	| "running"
	| "completed"
	| "failed"
	| "gone";

export interface QuestionRequest {
	readonly requestId: string;
	readonly runId?: string;
	readonly toolUseId?: string;
	readonly delivery?: "async";
	readonly questions: Array<{
		question: string;
		header: string;
		options: Array<{ label: string; description: string }>;
		multiSelect?: boolean;
		custom?: boolean;
		isOther?: boolean;
		isSecret?: boolean;
	}>;
}

/**
 * EventSink is the provider instance's write interface to conduit's event store.
 *
 * - `push(event)`: ingest a provider runtime event, then append/project
 *   Conduit-owned domain events.
 * - `requestPermission(request)`: Effect that emits permission.asked, waits
 *   until permission.resolved arrives, then returns the decision.
 * - `requestQuestion(request)`: Effect that emits question.asked, waits until
 *   question.resolved arrives, then returns the answers.
 * - `resolvePermission(...)` / `resolveQuestion(...)`: complete the matching
 *   pending request when the UI returns an answer.
 */
export interface EventSink {
	push(event: ProviderRuntimeEvent): Effect.Effect<void, EventSinkError>;
	requestPermission(
		request: PermissionRequest,
	): Effect.Effect<PermissionResponse, EventSinkError>;
	requestQuestion(
		request: QuestionRequest,
	): Effect.Effect<Record<string, unknown>, EventSinkError>;
	resolvePermission(
		requestId: string,
		response: PermissionResponse,
	): Effect.Effect<void, EventSinkError>;
	resolveQuestion(
		requestId: string,
		answers: Record<string, unknown>,
	): Effect.Effect<void, EventSinkError>;
	/** Clear a provider-withdrawn request even when recovery restored no waiter. */
	withdrawInteraction?(
		requestId: string,
		kind: "permission" | "question",
	): Effect.Effect<void, EventSinkError>;
	cancelSessionInteractions?(
		reason: string,
		options?: { readonly recoverQuestions?: boolean },
	): Effect.Effect<void>;
	/** Closing a project preserves unanswered interactions for its next generation. */
	detachInteractions?(): Effect.Effect<void>;
	/**
	 * Liveness hook. Providers never call this; the orchestration reactor
	 * calls it for every streamed event on the path where provider output goes
	 * straight to ingestion, so the processing timeout stays alive
	 * mid-turn and ends with the turn.
	 */
	noteActivity?(event: ProviderRuntimeEvent): void;
}

/**
 * `accepted` acknowledges intake; terminal outcomes acknowledge the durable receipt.
 * `joined` remains for legacy replies. Only a projected run terminal ends work.
 * `steer-declined`: the provider did not run this input as a steer.
 */
export type TurnStatus =
	| "accepted"
	| "indeterminate"
	| "completed"
	| "error"
	| "interrupted"
	| "cancelled"
	| "joined"
	| "steer-declined";

export interface TurnTokens {
	readonly input: number;
	readonly output: number;
	readonly cacheRead?: number;
	readonly cacheWrite?: number;
	readonly reasoning?: number;
	readonly contextWindow?: number;
}

export type TurnErrorCode =
	| "turn_unprepared"
	| "auth_required"
	| "usage_limited"
	| "context_overflow"
	| "codex_thread_missing"
	| "agent_busy"
	| "rate_limited"
	| "model_unavailable"
	| "network_error"
	| "sandbox_unavailable"
	| "send_failed"
	| "provider_error"
	| "provider_unavailable"
	| "interrupted"
	| "timeout"
	| "unknown";

export interface TurnError {
	readonly code: TurnErrorCode;
	readonly message: string;
	readonly retryable?: boolean;
	/** The provider has already applied its automatic retry policy. */
	readonly retryHandled?: boolean;
}

export interface ProviderStateUpdate {
	readonly key: string;
	readonly value: unknown;
}

export interface TurnResult {
	readonly status: TurnStatus;
	/** Daemon correlation captured before a runner transmission is written. */
	readonly runnerSend?: {
		readonly runnerId: string;
		readonly transmission: number;
	};
	readonly cost: number;
	readonly tokens: TurnTokens;
	readonly durationMs: number;
	/** Durable receipts also carry Conduit's persisted command failure codes. */
	readonly error?: Omit<TurnError, "code"> & { readonly code: string };
	/** Claude rejected the resume at startup, before emitting system/init. */
	readonly nativeResumeRejected?: boolean;
	readonly providerStateUpdates: readonly ProviderStateUpdate[];
	readonly handoff?: SessionHandoffDeliveredPayload;
}

export interface ModelSelection {
	readonly providerId: string;
	readonly modelId: string;
}

/** A user-selectable context-window option, e.g. 200k vs 1m. */
export interface ContextWindowOption {
	readonly value: string;
	readonly label: string;
	readonly isDefault?: boolean;
}

export interface ModelInfo {
	readonly id: string;
	readonly name: string;
	readonly providerId: string;
	/** Backend-only SDK oracle for the exact model id reported at runtime. */
	readonly resolvedModel?: string;
	readonly limit?: { context?: number; output?: number };
	readonly variants?: Record<string, Record<string, unknown>>;
	readonly parameters?: WireModelInfo["parameters"];
	/** Full request ids for catalog entries grouped by routing scope. */
	readonly routingOptions?: readonly ContextWindowOption[];
	/**
	 * Optional per-model context-window selector entries. When present and
	 * non-empty, the UI renders a dropdown alongside the effort picker. The
	 * entry marked `isDefault: true` is selected when the user has no
	 * persisted override.
	 */
	readonly contextWindowOptions?: readonly ContextWindowOption[];
}

export interface HistoryMessage {
	readonly id?: string;
	readonly role: "user" | "assistant";
	readonly content?: string;
	readonly text?: string;
	readonly parts?: readonly Record<string, unknown>[];
	readonly tokens?: unknown;
	readonly cost?: number;
	readonly time?: unknown;
}

/** The owning project resolves this immutable launch context above adapters. */
export interface ProviderCall {
	readonly projectId: string;
	readonly sessionId: string;
	readonly account: Account;
	readonly workspaceRoot: string;
	readonly extraFolders: readonly string[];
	readonly shellEnv: Readonly<Record<string, string | undefined>>;
	readonly shellConfig?:
		| import("../contracts/project-shell-env.js").ProjectShellEnvConfig
		| undefined;
}

export interface SendTurnInput
	extends Pick<ProviderCall, "sessionId" | "workspaceRoot" | "extraFolders">,
		Partial<Pick<ProviderCall, "projectId" | "shellEnv" | "shellConfig">> {
	/** Durable run reservation created by the send_turn outbox transaction. */
	readonly runId?: string;
	/** Durable acknowledgement of this reservation's intake or pre-intake end. */
	readonly awaitIntake?: Effect.Effect<TurnResult, ProviderInstanceFailure>;
	readonly inputId: string;
	/**
	 * Resume an open cut-off with a hidden control prompt on its native thread.
	 * No user message is placed; the turn belongs to the cut-off message.
	 */
	readonly continuation?: { readonly cutOffMessageId: string };
	/** The claimed outbox attempt; retries advance it, restart replay preserves it. */
	readonly commandAttempt?: number;
	readonly prompt: string;
	/** Kept ahead of Claude's context handoff without changing the displayed user text. */
	readonly workspaceMoveDirective?: string;
	/** What the user sent, when the prompt wraps it in a hidden handoff. */
	readonly text?: string;
	readonly handoff?: SessionHandoffDeliveredPayload;
	/** ad4c: the switch this fresh thread answers and the full handoff it is seeded with. */
	readonly switchHandoff?: {
		readonly switchSequence: number;
		readonly text: string;
	};
	readonly history: readonly HistoryMessage[];
	readonly providerState: Readonly<Record<string, unknown>>;
	/** Resolved once at admission and retained for this turn, including replay. */
	readonly account?: Account | undefined;
	readonly instanceId?: string;
	readonly nativeThread?: NativeThread | undefined;
	/** Server-resolved cursor; Claude adapters never infer it from history/state. */
	readonly resumeSessionId?: string | undefined;
	/** A committed rewind; null starts over, otherwise names the last kept message. */
	readonly rewind?: {
		readonly resumeSessionAt: string | null;
		readonly targetMessageId?: string;
		/** Every row the move took off the path the provider holds, earliest first. */
		readonly removedMessageIds?: readonly string[];
	};
	/** SDK chain UUID resolved from a committed rewind, used only when launching. */
	readonly resumeSessionAt?: string | undefined;
	/** First Claude launch forks its ancestor transcript under the Conduit id. */
	readonly forkSession?: boolean | undefined;
	/** Clear an inherited native goal before admitting the first visible prompt. */
	readonly clearInheritedGoal?: boolean | undefined;
	/** Server preparation requires replacing an idle SDK query. */
	readonly startFreshNativeSession?: boolean;
	/** The single fresh retry after a returning account's native resume failed. */
	readonly nativeResumeFallback?: boolean;
	/**
	 * Optional shared model selection. OpenCode may omit the model from its
	 * provider request. Claude's conduit path infers a catalog model, and its
	 * runtime rejects direct model-less dispatches.
	 */
	readonly model?: ModelSelection;
	readonly configDir?: ClaudeConfigDir | undefined;
	/** Claude model expectation resolved in its account scope; null means unknown. */
	readonly expectedApiModelId?: string | null;
	readonly folderSource?: ClaudeLaunchConfig["folderSource"] | undefined;
	/** Projected Claude goal facts and cumulative usage seed a reopened SDK query. */
	readonly goalState?: SessionGoalChangedPayload;
	readonly cumulativeTokens?: number;
	readonly eventSink: EventSink;
	/** Config snapshot admitted with the durable turn, including disabled idle exit. */
	readonly autoSettleAfterDays?: number | null | undefined;
	readonly abortSignal: AbortSignal;
	/** A Stop of this send's Run: it recalls the prompt only while unsent (82tn.32.52). */
	readonly stopSignal?: AbortSignal;
	readonly permissionMode?: SessionPermissionMode;
	/** Session rules enforce the Side Thread's mode. */
	readonly sideThread?: boolean;
	readonly variant?: string;
	readonly contextWindow?: string;
	/** No OpenCode catalog was cached at admission, so the adapter checks the pick (82tn.32.52). */
	readonly pickUnchecked?: true;
	/** Stored references for images, plain text and PDFs. */
	readonly images?: readonly AttachmentRef[];
	readonly agent?: string;
}

/** Bytes exist only at adapter execution; placement keeps the original ref. */
export type ResolvedSendTurnInput = Omit<SendTurnInput, "images"> & {
	readonly images?: readonly {
		readonly ref: AttachmentRef;
		readonly dataUrl: string;
	}[];
};

/** Launch inputs only: pre-warming never admits a user turn. */
export type PreWarmSessionInput = Pick<
	SendTurnInput,
	| "sessionId"
	| "projectId"
	| "shellEnv"
	| "shellConfig"
	| "workspaceRoot"
	| "extraFolders"
	| "providerState"
	| "account"
	| "instanceId"
	| "nativeThread"
	| "resumeSessionId"
	| "resumeSessionAt"
	| "forkSession"
	| "clearInheritedGoal"
	| "model"
	| "configDir"
	| "expectedApiModelId"
	| "folderSource"
	| "permissionMode"
	| "sideThread"
	| "variant"
	| "contextWindow"
	| "agent"
	| "goalState"
	| "cumulativeTokens"
> & {
	/** Recheck directory environment readiness when this reserved warm gets its first send. */
	readonly draftPreWarm?: true;
};

export type CommandSource =
	| "builtin"
	| "user-command"
	| "project-command"
	| "user-skill"
	| "project-skill"
	| "plugin-skill"
	| "sdk";

export interface CommandInfo {
	readonly name: string;
	readonly description?: string;
	readonly args?: string;
	readonly source: CommandSource;
	readonly skillRef?: string;
}

export interface DiscoveredSkill {
	readonly name: string;
	readonly source: CommandSource;
	readonly description?: string;
	readonly location:
		| { readonly _tag: "File"; readonly path: string; readonly root: string }
		| { readonly _tag: "Provider" };
}

export interface ProviderAgentInfo {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly model?: string;
}

export interface ProviderCapabilities {
	readonly models: readonly ModelInfo[];
	readonly supportsTools: boolean;
	readonly supportsThinking: boolean;
	readonly supportsPermissions: boolean;
	readonly supportsQuestions: boolean;
	readonly supportsAttachments: boolean;
	readonly supportsFork: boolean;
	readonly supportsRevert: boolean;
	readonly commands: readonly CommandInfo[];
	readonly skills?: readonly DiscoveredSkill[];
	readonly agents?: readonly ProviderAgentInfo[];
}

/** Live SDK facts can exist before the first completed native-thread receipt. */
export interface ProviderNativeSession {
	readonly instanceId: string;
	readonly configDir?: ClaudeConfigDir | undefined;
	readonly agent?: string | undefined;
	readonly resumeSessionId?: string | undefined;
}

/**
 * ProviderInstance -- the contract for provider execution.
 *
 * Implementations wrap a provider's REST/SDK surface and translate provider
 * events into provider runtime events via the EventSink. Instances do not own
 * session state, message history, or projections -- conduit does.
 *
 * Compared to t3code's provider instance shape (~12 methods with Effect):
 * - No startSession/stopSession/listSessions -- conduit owns session lifecycle
 * - No readThread/rollbackThread -- conduit reads from its own projections
 * - No streamEvents -- instance pushes via EventSink, no output stream needed
 */
export interface ProviderInstance {
	/** Native turn activity can outlive the last owned provider run. */
	readonly hasActiveTurnsEffect?: (sessionId: string) => Effect.Effect<boolean>;
	readonly turnEnds?:
		| Effect.Effect<Stream.Stream<string>, never, Scope.Scope>
		| undefined;
	/** Liveness includes retired survivors that cannot accept controls. */
	readonly hasLiveProcessEffect?: (sessionId: string) => Effect.Effect<boolean>;
	/** Process identity captured without starting work; refuses unavailable sessions. */
	readonly getControlProcessIdEffect?: (
		sessionId: string,
	) => Effect.Effect<string | undefined, ProviderInstanceFailure>;
	/** Reconcile a committed command on its original process without starting work. */
	readonly getControlCommandStatusEffect?: (
		sessionId: string,
		control: ProviderControlContext,
	) => Effect.Effect<ProviderControlCommandStatus, ProviderInstanceFailure>;
	/** Unique identifier for this provider (e.g. "opencode", "claude") */
	readonly providerId: string;
	/** Native identity used for a locally placed input before provider acceptance. */
	readonly userMessageIdForInput?: (inputId: string) => string;

	/** Query the provider for available models, commands, and capabilities */
	discoverEffect(
		workspaceRoot?: string,
		account?: Account,
		options?: { readonly refresh?: boolean },
		call?: ProviderCall,
	): Effect.Effect<ProviderCapabilities, ProviderInstanceFailure>;

	/**
	 * Generate ephemeral text in an empty config-directory scratch folder.
	 * No tools, hooks, MCP servers or project instructions may reach this call.
	 * Interruption must stop the query and release its temporary resources.
	 */
	generateTextEffect(input: {
		readonly account: Account;
		readonly model: ModelSelection;
		readonly effort: string;
		readonly instructions: string;
		readonly prompt: string;
	}): Effect.Effect<string, ProviderInstanceFailure>;

	/** Send a user turn to the provider and stream response events via EventSink */
	sendTurnEffect(
		input: ResolvedSendTurnInput,
	): Effect.Effect<TurnResult, ProviderInstanceFailure>;

	/** Report a live cursor, including its cleared state, without writing a receipt. */
	readonly getNativeSessionEffect?: (
		sessionId: string,
	) => Effect.Effect<
		ProviderNativeSession | undefined,
		ProviderInstanceFailure
	>;

	/**
	 * Read what a Run Ledger probe asks of the native session: its input's presence or the
	 * session's idle or busy state (3.7, 3.12). Without it a probe records no finding.
	 */
	readonly probeEffect?: (
		sessionId: string,
		target: Extract<RunEffect, { kind: "probe" }>["target"],
		call?: ProviderCall,
	) => Effect.Effect<
		Extract<Evidence, { kind: "probe_result" }>["finding"],
		ProviderInstanceFailure
	>;

	/** Prepare an idle runtime without sending a prompt, when supported. */
	readonly preWarmSessionEffect?: (
		input: PreWarmSessionInput,
	) => Effect.Effect<void, ProviderInstanceFailure>;

	/**
	 * Interrupt the in-progress turn. With `runIds` (a Stop's committed cohort,
	 * 4.6), never a send's turn whose run it does not name.
	 */
	interruptTurnEffect(
		sessionId: string,
		runIds?: readonly string[],
		call?: ProviderCall,
		control?: ProviderControlContext,
	): Effect.Effect<void, ProviderInstanceFailure>;

	/**
	 * Deliver a native command (8.5), named by its commandId: at once, never held behind a turn and
	 * never a chat message. Absent when the provider has no native commands.
	 */
	readonly sendNativeCommandEffect?: (
		sessionId: string,
		commandId: string,
		text: string,
		call?: ProviderCall,
	) => Effect.Effect<void, ProviderInstanceFailure>;

	/** Stop a background task while leaving the query and its input queue live. */
	readonly stopTaskEffect?: (
		sessionId: string,
		taskId: string,
		call?: ProviderCall,
	) => Effect.Effect<void, ProviderInstanceFailure>;

	/** Resolve a pending permission request (from EventSink.requestPermission) */
	resolvePermissionEffect(
		sessionId: string,
		requestId: string,
		decision: PermissionDecision,
		providerProcessId?: string,
		call?: ProviderCall,
		control?: ProviderControlContext,
	): Effect.Effect<void, ProviderInstanceFailure>;

	/** Resolve a pending question (from EventSink.requestQuestion) */
	resolveQuestionEffect(
		sessionId: string,
		requestId: string,
		answers: Record<string, unknown>,
		call?: ProviderCall,
		control?: ProviderControlContext,
	): Effect.Effect<void, ProviderInstanceFailure>;

	/**
	 * Push a mid-session model / context-window / effort change onto the live
	 * query, when the provider can apply settings outside a turn.
	 */
	readonly applyLiveSettingsEffect?: (
		sessionId: string,
		settings: {
			readonly modelId?: string | undefined;
			readonly contextWindow?: string | undefined;
			readonly variant?: string | undefined;
		},
		call?: ProviderCall,
	) => Effect.Effect<void, ProviderInstanceFailure>;

	/** Update a live provider query's classifier mode when supported. */
	readonly setPermissionModeEffect?: (
		sessionId: string,
		mode: SessionPermissionMode,
		call?: ProviderCall,
	) => Effect.Effect<void, ProviderInstanceFailure>;

	/** Graceful shutdown -- clean up connections, abort pending turns */
	shutdownEffect(): Effect.Effect<void, ProviderInstanceFailure>;

	/**
	 * Terminate the provider's session-level state (SDK query, pending turns,
	 * approvals, queued messages). Idempotent. Does NOT unbind the session
	 * from the provider -- that's a higher-level concern. Next sendTurnEffect()
	 * re-creates state from scratch.
	 */
	endSessionEffect(
		sessionId: string,
		call?: ProviderCall,
		control?: ProviderControlContext,
	): Effect.Effect<void, ProviderInstanceFailure>;
}

export interface ProviderDriver<Input, R = never, E = never> {
	readonly providerId: string;
	readonly capabilities: ProviderSessionCapabilities;
	readonly create: (
		input: Input,
	) => Effect.Effect<ProviderInstance, E, R | Scope.Scope>;
}
