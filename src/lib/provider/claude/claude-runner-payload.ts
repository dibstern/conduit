// src/lib/provider/claude/claude-runner-payload.ts
/**
 * The runner payload owns live Claude Agent SDK state.
 *
 * Architectural notes:
 * - One SDK query() per conduit session, not per turn.
 * - The first send-turn command creates an EffectPromptQueue (backed by Effect Queue)
 *   + calls query() + starts a background stream consumer. Subsequent
 *   turns enqueue into the existing queue.
 * - Discovery reads the live model list through ClaudeCapabilitiesService. The
 *   service owns the 5-minute TTL/in-flight cache; the probe spawns a throwaway
 *   SDK query, reads initializationResult(), and aborts before any API call.
 *   Nothing persists to disk. Commands and skills are enumerated from the
 *   resolved account folder and <workspace>/.claude/.
 * - Shutdown is graceful: close every session's prompt queue, call the
 *   runtime's close(), then clear the session map.
 */

import { randomUUID, type UUID } from "node:crypto";
import { resolve } from "node:path";
import {
	type Settings,
	query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import {
	Deferred,
	Effect,
	Exit,
	Fiber,
	FiberMap,
	HashMap,
	HashSet,
	Ref,
	Schedule,
	type Scope,
	Semaphore,
} from "effect";
import type { AccountsState } from "../../account-directory.js";
import type { Account } from "../../contracts/account.js";
import type {
	ClaudeSDKCommandLifecycleMessage,
	ClaudeSDKPermissionMode,
} from "../../contracts/providers/claude-agent-sdk.js";
import type { ProviderRuntimeEventPayloadMap } from "../../contracts/providers/provider-runtime-event.js";
import type { ClaudeOneShotQueryFactory } from "../../domain/daemon/Services/claude-one-shot.js";
import * as Failure from "../../effect/failure-classification.js";
import { createLogger } from "../../logger.js";
import type { ClaudeEventPersistEffect } from "../../persistence/effect/claude-event-persist-effect.js";
import { ProviderInstanceFailure } from "../errors.js";
import {
	type ClaudeAdapterError,
	ClaudeBoundaryError,
	ClaudeResumeRefused,
	ClaudeRuntimeError,
	type EventSinkError,
	EventSinkIngestionError,
	isClaudeResumeFailure,
	isClaudeResumeRefused,
} from "../event-sink-errors.js";
import { STOP_ABORT_WAIT_MS } from "../orchestration-command-contracts.js";
import { makeInProcessSessionRunner } from "../runner/in-process-session-runner.js";
import type { LiveSettings, RunnerPayload } from "../runner/runner-payload.js";
import type { RunnerProviderInstanceDeps } from "../runner/runner-provider-instance.js";
import type { RunnerSinkBindings } from "../runner/runner-sink-bindings.js";
import {
	makeRunnerTaskTable,
	type RunnerTaskTable,
} from "../runner/runner-task-table.js";
import { makeSendAdmissionWait } from "../runner/send-admission.js";
import {
	currentRunnerQuery,
	type NativeSessionRunner,
	type SessionCommand,
	type SessionFailure,
	type SessionOutput,
	type SessionOutputReply,
	type SessionRunner,
	type SessionTurn,
} from "../runner/session-runner.js";
import type {
	EventSink,
	PermissionDecision,
	ProviderCall,
	ProviderCapabilities,
	ProviderNativeSession,
	ResolvedSendTurnInput,
	TurnResult,
} from "../types.js";
import { claudeApiModelId } from "./claude-api-model-id.js";
import type { ClaudeCapabilitiesService } from "./claude-capabilities-service.js";
import {
	type BackgroundTaskTransition,
	ClaudeEventTranslator,
	claudeTaskRunEvidence,
	isInterruptedResult,
	taskRunKey,
} from "./claude-event-translator.js";
import { makeClaudeForkQuery } from "./claude-fork-query.js";
import {
	ClaudeGoalTracker,
	isGoalSetReply,
	type ReadClaudeGoalStatus,
} from "./claude-goal-tracker.js";
import {
	type ClaudeOwnershipDecision,
	createClaudeMessageOwnership,
} from "./claude-message-ownership.js";
import {
	applyClaudeOwnershipDecisionEffect,
	decideClaudeMessageOwnershipEffect,
	endClaudeMessageOwnershipEffect,
	finalReadClaudeSubagentFeedEffect,
	startClaudeSubagentFeedEffect,
} from "./claude-message-ownership-runtime.js";
import { ClaudePermissionBridge } from "./claude-permission-bridge.js";
import { buildClaudeQueryOptions } from "./claude-query-options.js";
import {
	claudeLaunchConfigFromAccounts,
	normalizeClaudeLaunchInput,
	normalizeClaudeSessionTurn,
} from "./claude-runner-wire.js";
import {
	discoverCapabilitiesEffect,
	expectedApiModelIdEffect,
	setExpectedApiModelId,
} from "./claude-runtime-discovery.js";
import { claudeRuntimeEvent } from "./claude-runtime-event.js";
import {
	claimSetupLock,
	getOrUndefined,
	getSession,
	getSetupLock,
	getState,
	isCurrentSession,
	isStreamEnded,
	markStreamEnded,
	markStreamLive,
	removeSession,
	removeSetupLock,
	setSession,
} from "./claude-runtime-state.js";
import {
	acceptIntakeEffect,
	addPendingIntake,
	buildUserMessage,
	cancelIntakeEffect,
	hasPendingTurn,
	type PendingIntakes,
	pendingIntakes,
	removePendingIntake,
	resolveIntakeErrorEffect,
	sdkResultToTurnResult,
	settlePendingIntakesEffect,
	settleUnacceptedResultEffect,
	unacceptedResultInputIds,
} from "./claude-runtime-turn.js";
import {
	type ClaudeConfigDir,
	claudeLoginChange,
	configuredClaudeConfigDir,
	sdkDefaultClaudeConfigDir,
} from "./claude-sdk-env.js";
import {
	asError,
	ClaudeSDKDecodeError,
	decodeProviderMessage,
	validateUserMessage,
} from "./claude-sdk-validation.js";
import {
	type ClaudeSessionForkSdk,
	defaultClaudeSessionForkSdk,
	resolveRewindUpToUuid,
} from "./claude-session-fork.js";
import type { ClaudeSubagentSdk } from "./claude-subagent-materializer.js";
import { claudeSubagentSessionId } from "./claude-subagent-materializer.js";
import {
	emitClaudeUsageLimit,
	interceptClaudeUsageLimit,
} from "./claude-usage-limit.js";
import {
	type ClaudeWarmedQueryOwner,
	makeClaudeWarmedQueryOwner,
} from "./claude-warmed-query.js";
import { makeEffectPromptQueue } from "./effect-prompt-queue.js";
import { toSdkPermissionMode } from "./permission-mode-map.js";
import { captureClaudeSdkMessage } from "./sdk-trace-capture.js";
import type {
	CanUseTool,
	ClaudePreWarmSessionInput,
	ClaudeSendTurnInput,
	ClaudeSessionContext,
	ClaudeSessionController,
	ClaudeThreadReadInput,
	ClaudeThreadReadResult,
	PromptQueueController,
	Query,
	SDKAssistantMessage,
	SDKMessage,
	Options as SDKOptions,
	SDKResultMessage,
	SDKUserMessage,
} from "./types.js";

const log = createLogger("claude-provider-runtime");
type EffortLevel = NonNullable<SDKOptions["effort"]>;
const INTERRUPTED_TURN: TurnResult = {
	status: "interrupted",
	cost: 0,
	tokens: { input: 0, output: 0 },
	durationMs: 0,
	providerStateUpdates: [],
};

export interface ClaudeProviderInstanceDeps {
	/** Resolve history from the calling session's current project borrow. */
	readonly readThread?: (
		sessionId: string,
		input: ClaudeThreadReadInput,
	) => Effect.Effect<ClaudeThreadReadResult>;
	readonly readGoalStatus?: ReadClaudeGoalStatus;
	/** Answers the page tools; absent, the runner offers none. */
	readonly pageTools?: import("../../page-tool/page-tool-calls.js").PageToolCalls;
	/** Answers the Browser Tools; absent, the runner offers none. */
	readonly browserTools?: import("../../page-tool/browser-tool-calls.js").BrowserToolCalls;
	/** conduit's own permission prompt for the conduit tools that ask first. */
	readonly approvals?: import("../conduit-tools.js").ConduitApprovals;
	/** Answers Session Orchestration's tools; absent, the runner offers none. */
	readonly sessionTools?: import("../conduit-tools.js").ConduitToolServices["sessionTools"];
	readonly daemonConfigDir?: string;
	readonly processTable?: import("../runner/process-table.js").ProcessTable;
	readonly accounts?: Effect.Effect<AccountsState>;
	readonly autoSettleAfterDays?: Effect.Effect<number | null | undefined>;
	readonly claudeLaunchConfig?: () => import("./claude-sdk-env.js").ClaudeLaunchConfig;
	readonly projectRootForSession?: NonNullable<
		import("../runner/runner-provider-instance.js").RunnerProviderInstanceDeps["projectRootForSession"]
	>;
	readonly recoveryForSession?: NonNullable<
		import("../runner/runner-provider-instance.js").RunnerProviderInstanceDeps["recoveryForSession"]
	>;
	readonly claudeSettingsOverrides?: () => Settings | undefined;
	/** Injectable factory for the SDK's query() function. Defaults to the real SDK. */
	readonly queryFactory?: (params: {
		configDir: ClaudeConfigDir;
		prompt: AsyncIterable<SDKUserMessage>;
		options?: SDKOptions;
	}) => Query;
	/** One-shot text generation runs independently of the long-lived session runner. */
	readonly generateTextQueryFactory?: ClaudeOneShotQueryFactory;
	readonly subagentSdk?: ClaudeSubagentSdk;
	readonly sessionForkSdk?: ClaudeSessionForkSdk;
	readonly ensureClaudeSubagentSession?: ClaudeEventPersistEffect["ensureClaudeSubagentSession"];
	readonly readClaudeSubagentTranscript?: ClaudeEventPersistEffect["readClaudeSubagentTranscript"];
	readonly persistUserMessage?: ClaudeEventPersistEffect["persistUserMessage"];
	readonly subagentPollTimeoutMs?: number;
	readonly subagentPollIntervalMs?: number;
	readonly capabilitiesService?: ClaudeCapabilitiesService;
	/** Tests can host the session engine locally; production defaults to a process. */
	readonly runnerFactory?: (
		...args: Parameters<typeof makeClaudeSessionRunner>
	) => Effect.Effect<SessionRunner, never, Scope.Scope>;
}

export type ClaudeSessionRunnerDeps = Pick<
	ClaudeProviderInstanceDeps,
	| "daemonConfigDir"
	| "processTable"
	| "accounts"
	| "autoSettleAfterDays"
	| "claudeLaunchConfig"
	| "projectRootForSession"
	| "recoveryForSession"
	| "readThread"
	| "pageTools"
	| "browserTools"
	| "approvals"
	| "sessionTools"
	| "claudeSettingsOverrides"
	| "queryFactory"
	| "subagentSdk"
	| "sessionForkSdk"
	| "subagentPollTimeoutMs"
	| "subagentPollIntervalMs"
	| "capabilitiesService"
	| "readGoalStatus"
> & {
	readonly accountResources?: RunnerProviderInstanceDeps["accountResources"];
	readonly isBackgroundBusy?: () => boolean;
	readonly onSubagentFinalizationComplete?: () => void;
	readonly onTurnStateChanged?: (sessionId: string, inFlight: boolean) => void;
	readonly onSourceDelivery?: import("../runner/runner-host.js").RunnerLaunchCallbacks["sourceDelivery"];
	/** The host's task table; a runner without a host keeps its own. */
	readonly tasks?: RunnerTaskTable;
	readonly onAbandonedRun?: (inputId: string) => void;
	readonly onNativeSessionId?: (
		sessionId: string,
		nativeSessionId: string,
	) => void;
	readonly prepareQuery?: (input: ClaudePreWarmSessionInput) => Promise<void>;
	/** Each SDK query this runner creates, as its output names it (CONTRACT 6.1). */
	/** True when the query replaced an earlier one of this runner. */
	readonly onQueryStarted?: (query: Query) => boolean;
};

export interface ClaudeProviderRuntimeState {
	readonly sessions: HashMap.HashMap<string, ClaudeSessionContext>;
	readonly setupLocks: HashMap.HashMap<string, Deferred.Deferred<void, Error>>;
	readonly pendingIntakes: HashMap.HashMap<string, PendingIntakes>;
	readonly endedStreams: HashSet.HashSet<string>;
	readonly shutdownAfterTurn: HashSet.HashSet<string>;
}

interface ClaudeSubagentFinalizationFiberKey {
	readonly id: string;
	readonly sessionId: string;
	readonly turnId: string;
}

const emptyClaudeProviderRuntimeState = (): ClaudeProviderRuntimeState => ({
	sessions: HashMap.empty(),
	setupLocks: HashMap.empty(),
	pendingIntakes: HashMap.empty(),
	endedStreams: HashSet.empty(),
	shutdownAfterTurn: HashSet.empty(),
});

export const makeClaudeSessionRunner = (
	deps: ClaudeSessionRunnerDeps,
	emit: (
		output: SessionOutput,
	) => Effect.Effect<SessionOutputReply, SessionFailure>,
): Effect.Effect<
	NativeSessionRunner & {
		/** The Run a tool call belongs to: its tool_use's Run, else the session's current one. */
		readonly toolRunId: (
			sessionId: string,
			toolUseId: string | undefined,
		) => Effect.Effect<string | undefined>;
	},
	never,
	Scope.Scope
> =>
	Effect.gen(function* () {
		const stateRef = yield* Ref.make<ClaudeProviderRuntimeState>(
			emptyClaudeProviderRuntimeState(),
		);
		let payload!: ClaudeRunnerPayload;
		const runner = yield* makeInProcessSessionRunner(
			(sinks) =>
				Effect.gen(function* () {
					const scope = yield* Effect.scope;
					const streamFibers = yield* FiberMap.make<string, void, unknown>();
					const shutdownFibers = yield* FiberMap.make<string, void, never>();
					const subagentFinalizationFibers = yield* FiberMap.make<
						ClaudeSubagentFinalizationFiberKey,
						void,
						never
					>();
					const warmedQueries = yield* makeClaudeWarmedQueryOwner(
						deps.queryFactory ??
							(sdkQuery as NonNullable<
								ClaudeProviderInstanceDeps["queryFactory"]
							>),
						deps.prepareQuery,
						deps.readGoalStatus,
						deps.onNativeSessionId,
						deps.onQueryStarted,
					);
					payload = new ClaudeRunnerPayload(
						deps,
						stateRef,
						streamFibers,
						subagentFinalizationFibers,
						shutdownFibers,
						warmedQueries,
						emit,
						scope,
						sinks,
					);
					return payload;
				}),
			emit,
		);
		// Preserve existing local state inspection and malformed-message injection.
		Object.defineProperty(runner, "buildUserMessage", {
			get: () => payload.buildUserMessage,
			set: (build: typeof buildUserMessage) => {
				payload.buildUserMessage = build;
			},
		});
		return Object.assign(runner, {
			stateRef,
			toolRunId: (sessionId: string, toolUseId: string | undefined) =>
				getSession(stateRef, sessionId).pipe(
					Effect.map(
						(ctx) =>
							(toolUseId === undefined
								? undefined
								: ctx?.toolRunIds?.get(toolUseId)) ?? ctx?.currentRunId,
					),
				),
		});
	});

/** 8.5: a native command is its own SDK input. Claude queues it behind a running turn (8.6), so
 *  it never goes with priority "now". Command ids are browser-minted UUIDs; receipts and the
 *  result name it. */
const nativeCommandMessage = (commandId: string, text: string) => ({
	type: "user" as const,
	message: { role: "user" as const, content: text },
	parent_tool_use_id: null,
	uuid: commandId as UUID,
	priority: "next" as const,
});

/** Inside a turn only the CLI's local_command_run marks a local command's synthetic reply;
 *  between turns any synthetic reply does (an unknown command's has no marker). */
const isNativeReply = (
	ctx: ClaudeSessionContext,
	message: SDKMessage,
): message is SDKAssistantMessage =>
	message.type === "assistant" &&
	message.parent_tool_use_id == null &&
	message.message.model === "<synthetic>" &&
	("local_command_run" in message || !ctx.turnInFlight);

/** A set runs the goal's work under its own input, so its result can come hours later
 *  (conduit-test-t10wc). Its `Goal set:` reply confirms it at once, against the input the
 *  CLI started last. */
const goalSetInput = (
	ctx: ClaudeSessionContext,
	reply: SDKAssistantMessage,
): string | undefined =>
	isGoalSetReply(reply) ? ctx.nativeStarted : undefined;

/** The query's config folder, resolved against its workspace. */
const resolvedClaudeConfigDir = ({
	configDir,
	workspaceRoot,
}: {
	readonly configDir: ClaudeSendTurnInput["configDir"];
	readonly workspaceRoot: string;
}) =>
	configDir._tag === "SdkDefault"
		? sdkDefaultClaudeConfigDir(resolve(workspaceRoot, configDir.path))
		: configuredClaudeConfigDir(resolve(workspaceRoot, configDir.path));

function sessionFailure(operation: string, cause: unknown): SessionFailure {
	const failure =
		cause instanceof ProviderInstanceFailure ||
		(cause instanceof ClaudeBoundaryError && cause.operation === "prepareQuery")
			? cause.cause
			: cause;
	return {
		operation:
			cause instanceof ProviderInstanceFailure ? cause.operation : operation,
		message:
			typeof failure === "object" &&
			failure !== null &&
			"message" in failure &&
			typeof failure.message === "string"
				? failure.message
				: asError(failure).message,
		...(failure instanceof Error ? { name: failure.name } : {}),
		...(typeof failure === "object" &&
		failure !== null &&
		"code" in failure &&
		(typeof failure.code === "string" || typeof failure.code === "number")
			? { code: failure.code }
			: {}),
		...(typeof failure === "object" &&
		failure !== null &&
		"retryable" in failure &&
		typeof failure.retryable === "boolean"
			? { retryable: failure.retryable }
			: {}),
	};
}

/**
 * Claude Code runs a parent turn from here: its own output, or a finished task's report. A report
 * with a reason only guesses that work was lost (8.3): it starts none, so no result would end one.
 */
const startsParentTurn = (message: SDKMessage): boolean =>
	message.type === "system"
		? message.subtype === "task_notification" &&
			message.status !== "stopped" &&
			message.reason === undefined
		: (message.type === "assistant" ||
				(message.type === "stream_event" &&
					message.event.type === "message_start")) &&
			message.parent_tool_use_id == null;

/** 8.3 (hyx7k.15): the main thread's tool calls, so a run one of them started names what waits for it. */
function recordMainToolCalls(
	ctx: ClaudeSessionContext,
	message: SDKMessage,
): void {
	if (message.type !== "assistant" || message.parent_tool_use_id != null)
		return;
	for (const block of message.message.content)
		if (block.type === "tool_use")
			(ctx.mainToolCalls ??= new Set()).add(block.id);
}

class ClaudeRunnerPayload implements RunnerPayload {
	readonly providerId = "claude";
	private readonly sourceDeliveries = new WeakMap<
		ClaudeSessionContext,
		() => void
	>();
	private readonly endingOwnership = new WeakSet<ClaudeSessionContext>();
	private readonly controllers = new Map<string, ClaudeSessionController>();
	/** Every task of every session, kept for the runner's lifetime. */
	private readonly tasks: RunnerTaskTable;
	/** Native commands a launch sends before its prompt (8.5): its query's first inputs. */
	private readonly launchFirst = new Map<
		string,
		NonNullable<SessionTurn["nativeFirst"]>
	>();
	/** Native commands Claude has answered; a restart's reload may send one again (1xjj0). */
	private readonly answeredNativeCommands = new Set<string>();
	private readonly turnSettings = new WeakMap<
		EventSink,
		Settings | undefined
	>();

	/** Permission bridge is stateless; the live sink comes from the session context. */
	private permissionBridge: ClaudePermissionBridge =
		new ClaudePermissionBridge();

	/** Injectable query factory (defaults to real SDK). */
	private readonly queryFactory: NonNullable<
		ClaudeProviderInstanceDeps["queryFactory"]
	>;

	constructor(
		private readonly deps: ClaudeSessionRunnerDeps,
		private readonly stateRef: Ref.Ref<ClaudeProviderRuntimeState>,
		private readonly streamFibers: FiberMap.FiberMap<string, void, unknown>,
		private readonly subagentFinalizationFibers: FiberMap.FiberMap<
			ClaudeSubagentFinalizationFiberKey,
			void,
			never
		>,
		private readonly shutdownFibers: FiberMap.FiberMap<string, void, never>,
		private readonly warmedQueries: ClaudeWarmedQueryOwner,
		private readonly emit: (
			output: SessionOutput,
		) => Effect.Effect<SessionOutputReply, SessionFailure>,
		private readonly scope: Scope.Scope,
		private readonly sinks: RunnerSinkBindings,
	) {
		this.queryFactory =
			deps.queryFactory ??
			(sdkQuery as NonNullable<ClaudeProviderInstanceDeps["queryFactory"]>);
		this.tasks = deps.tasks ?? makeRunnerTaskTable();
	}

	hasPendingSubagentFinalizers(sessionId: string): boolean {
		return Array.from(this.subagentFinalizationFibers).some(
			([key]) => key.sessionId === sessionId,
		);
	}

	hasActiveTurnsEffect(sessionId: string): Effect.Effect<boolean> {
		return Effect.gen({ self: this }, function* () {
			return (
				(yield* getSetupLock(this.stateRef, sessionId)) !== undefined ||
				(yield* hasPendingTurn(this.stateRef, sessionId))
			);
		});
	}
	hasDemandEffect(sessionId: string): Effect.Effect<boolean> {
		return Effect.gen({ self: this }, function* () {
			const ctx = yield* getSession(this.stateRef, sessionId);
			return (
				(yield* this.hasActiveTurnsEffect(sessionId)) ||
				(ctx?.liveBackgroundTaskCount ?? 0) > 0 ||
				(ctx?.approvalResolvers.size ?? 0) > 0 ||
				(ctx?.questionResolvers.size ?? 0) > 0 ||
				this.hasPendingSubagentFinalizers(sessionId)
			);
		});
	}

	getResumeSessionIdEffect(
		sessionId: string,
	): Effect.Effect<string | null | undefined> {
		return getSession(this.stateRef, sessionId).pipe(
			Effect.map((ctx) => (ctx ? (ctx.resumeSessionId ?? null) : undefined)),
		);
	}

	getNativeSessionEffect(
		sessionId: string,
	): Effect.Effect<ProviderNativeSession | undefined> {
		return getSession(this.stateRef, sessionId).pipe(
			Effect.map((ctx) =>
				ctx
					? {
							instanceId: ctx.instanceId ?? "claude",
							configDir: ctx.configDir,
							agent: ctx.currentAgent,
							resumeSessionId: ctx.resumeSessionId,
						}
					: undefined,
			),
		);
	}

	resolvePermission(
		sessionId: string,
		requestId: string,
		decision: PermissionDecision,
	): Effect.Effect<void, SessionFailure> {
		return this.resolvePermissionEffect(sessionId, requestId, decision).pipe(
			Effect.mapError((cause) => sessionFailure("resolve-permission", cause)),
		);
	}
	resolveQuestion(
		sessionId: string,
		requestId: string,
		answers: Record<string, unknown>,
	): Effect.Effect<void, SessionFailure> {
		return this.resolveQuestionEffect(sessionId, requestId, answers).pipe(
			Effect.mapError((cause) => sessionFailure("resolve-question", cause)),
		);
	}

	prepareTurn(
		command: Extract<SessionCommand, { type: "send-turn" }>,
		sink: EventSink,
	): Effect.Effect<void> {
		return Effect.sync(() =>
			this.turnSettings.set(sink, command.claudeSettingsOverrides),
		);
	}
	sendTurn(
		{ nativeFirst = [], ...input }: SessionTurn,
		sink: EventSink,
		signal: AbortSignal,
	): Effect.Effect<TurnResult, SessionFailure> {
		// A live query takes them now; otherwise the launch this send makes takes them first.
		return Effect.gen({ self: this }, function* () {
			const setup = yield* getSetupLock(this.stateRef, input.sessionId);
			if (setup) yield* Effect.exit(Deferred.await(setup));
			const ctx = yield* this.liveSessionEffect(input.sessionId);
			const fresh = nativeFirst.filter(
				({ commandId }) =>
					!this.holdsNativeCommand(input.sessionId, commandId, ctx),
			);
			for (const [index, { commandId, text }] of fresh.entries())
				if (
					!(yield* this.enqueueNativeEffect(input.sessionId, commandId, text))
				) {
					this.launchFirst.set(input.sessionId, [
						...(this.launchFirst.get(input.sessionId) ?? []),
						...fresh.slice(index),
					]);
					return;
				}
		}).pipe(
			Effect.andThen(
				Effect.suspend(() =>
					this.sendTurnEffect({
						...normalizeClaudeSessionTurn(input),
						eventSink: sink,
						abortSignal: signal,
					}),
				),
			),
			Effect.mapError((cause) => sessionFailure("send-turn", cause)),
		);
	}
	interrupt(
		sessionId: string,
		runIds?: readonly string[],
		requestedAt?: number,
	): Effect.Effect<void, SessionFailure> {
		return this.interruptTurnEffect(sessionId, runIds, requestedAt).pipe(
			Effect.mapError((cause) => sessionFailure("interrupt", cause)),
		);
	}
	applySettings(
		sessionId: string,
		settings: LiveSettings,
	): Effect.Effect<void, SessionFailure> {
		const permissionOnly =
			settings.permissionMode !== undefined &&
			!("modelId" in settings) &&
			!("contextWindow" in settings) &&
			!("variant" in settings);
		return (
			permissionOnly
				? Effect.void
				: this.applyLiveSettingsEffect(sessionId, settings)
		).pipe(
			Effect.andThen(
				settings.permissionMode === undefined
					? Effect.void
					: this.setPermissionModeEffect(
							sessionId,
							toSdkPermissionMode(settings.permissionMode),
						),
			),
			Effect.mapError((cause) => sessionFailure("apply-live-settings", cause)),
		);
	}
	endSession(
		sessionId: string,
		retireRunIds?: readonly string[],
	): Effect.Effect<void, SessionFailure> {
		return this.endSessionEffect(sessionId, retireRunIds).pipe(
			Effect.mapError((cause) => sessionFailure("end-session", cause)),
		);
	}
	preWarm(
		command: Extract<SessionCommand, { type: "pre-warm" }>,
	): Effect.Effect<void, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			// An ended query's replacement warms beside it, for the launch that retires it.
			if (
				((yield* getSession(this.stateRef, command.sessionId)) &&
					!(yield* isStreamEnded(this.stateRef, command.sessionId))) ||
				(yield* getSetupLock(this.stateRef, command.sessionId))
			)
				return;
			yield* this.warmedQueries.preWarmEffect(
				normalizeClaudeLaunchInput({
					...command.input,
					shellConfig: command.input.shellConfig ?? command.shellConfig,
				}),
				command.claudeSettingsOverrides,
				command.input.shellEnv ?? command.shellEnv,
				this.getPermissionBridge(),
				command.settingsSnapshot !== undefined,
			);
		}).pipe(Effect.mapError((cause) => sessionFailure("pre-warm", cause)));
	}
	stopTask(
		sessionId: string,
		taskId: string,
	): Effect.Effect<void, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			const ctx = yield* getSession(this.stateRef, sessionId);
			if (!ctx || ctx.stopped)
				return yield* Effect.fail(
					new ClaudeBoundaryError({
						operation: "stopTask",
						cause: "Claude session is not running in this runner",
					}),
				);
			yield* Effect.tryPromise({
				try: () => ctx.query.stopTask(taskId),
				catch: (cause) =>
					new ClaudeBoundaryError({ operation: "stopTask", cause }),
			});
		}).pipe(Effect.mapError((cause) => sessionFailure("stop-task", cause)));
	}
	sendNativeCommand(
		sessionId: string,
		commandId: string,
		text: string,
	): Effect.Effect<void, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			// A launch in progress takes the session live, or fails and leaves this one to launch.
			const setup = yield* getSetupLock(this.stateRef, sessionId);
			if (setup) yield* Effect.exit(Deferred.await(setup));
			if (
				this.holdsNativeCommand(
					sessionId,
					commandId,
					yield* this.liveSessionEffect(sessionId),
				)
			)
				return;
			if (
				(yield* this.enqueueNativeEffect(sessionId, commandId, text)) ||
				(yield* this.launchIdleEffect(sessionId, commandId, text))
			)
				return;
			// Main keeps it and launches this session's provider for it (1xjj0).
			return yield* new ClaudeRuntimeError({
				code: "native_command_not_live",
				message: "Claude session is not running in this runner",
			});
		}).pipe(
			Effect.mapError((cause) => sessionFailure("native-command", cause)),
		);
	}
	/** The session's query while it reads input: not stopped, its stream not ended. */
	private liveSessionEffect(
		sessionId: string,
	): Effect.Effect<ClaudeSessionContext | undefined> {
		return Effect.gen({ self: this }, function* () {
			const ctx = yield* getSession(this.stateRef, sessionId);
			return ctx &&
				!ctx.stopped &&
				!(yield* isStreamEnded(this.stateRef, sessionId))
				? ctx
				: undefined;
		});
	}
	/**
	 * Main reloads every unanswered command after a restart, which this runner may outlive. One a
	 * query took and never answered before it ended is sent again.
	 */
	private holdsNativeCommand(
		sessionId: string,
		commandId: string,
		live: ClaudeSessionContext | undefined,
	): boolean {
		return (
			this.answeredNativeCommands.has(commandId) ||
			live?.nativeCommandIds?.has(commandId) === true ||
			this.launchFirst
				.get(sessionId)
				?.some((command) => command.commandId === commandId) === true
		);
	}
	/** Sends a native command into the session's live query; false when there is none. */
	private enqueueNativeEffect(
		sessionId: string,
		commandId: string,
		text: string,
	): Effect.Effect<boolean> {
		return Effect.gen({ self: this }, function* () {
			// An ended query reads no more input, but its queue still takes it.
			const ctx = yield* this.liveSessionEffect(sessionId);
			if (!ctx) return false;
			(ctx.nativeCommandIds ??= new Set()).add(commandId);
			const sent = yield* Effect.exit(
				ctx.promptQueue.enqueue(nativeCommandMessage(commandId, text)),
			);
			if (Exit.isSuccess(sent)) return true;
			ctx.nativeCommandIds?.delete(commandId);
			return false;
		});
	}
	/**
	 * A goal is a message to Claude (CONTRACT.md 8.5, 8.6), so with no live query it starts the
	 * warm one main launched for it, idle, and sends the command as its first input. A goal set
	 * then starts Claude's own turn as a wake; a clear completes with no turn (1xjj0).
	 */
	private launchIdleEffect(
		sessionId: string,
		commandId: string,
		text: string,
	): Effect.Effect<boolean, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			const setupLock = yield* Deferred.make<void, Error>();
			const pending = yield* claimSetupLock(
				this.stateRef,
				sessionId,
				setupLock,
			);
			if (pending) {
				yield* Effect.exit(Deferred.await(pending));
				return yield* this.enqueueNativeEffect(sessionId, commandId, text);
			}
			let launched: ClaudeSessionContext | undefined;
			return yield* Effect.gen({ self: this }, function* () {
				// A stopped query is retiring; its replacement is a send's to make. An ended one is
				// replaced here, as a send replaces it.
				const existing = yield* getSession(this.stateRef, sessionId);
				if (existing && !(yield* isStreamEnded(this.stateRef, sessionId)))
					return yield* this.enqueueNativeEffect(sessionId, commandId, text);
				const adopted = yield* this.warmedQueries.adoptEffect(sessionId);
				if (!adopted) return false;
				// After adopting: retiring the ended query discards the session's warm one.
				if (existing) yield* this.removeSessionEffect(sessionId);
				const { resource: warmed, input } = adopted;
				yield* markStreamLive(this.stateRef, sessionId);
				const controller = yield* this.controllerEffect(
					sessionId,
					input.goalState,
				);
				const expectedApiModelId = yield* expectedApiModelIdEffect(
					this.deps.capabilitiesService,
					input.model?.modelId,
					input.contextWindow,
					input.workspaceRoot,
					input.agent,
					input,
				);
				const apiModelId = claudeApiModelId(
					input.model?.modelId,
					input.contextWindow,
				);
				const eventSink = this.sinks.makeSessionSink(
					`launch:${commandId}`,
					sessionId,
				);
				const ctx: ClaudeSessionContext = {
					nativeCommandIds: new Set([commandId]),
					...controller,
					controller,
					sessionId,
					login: {
						...input,
						root: input.workspaceRoot,
						shellConfig: input.shellConfig,
					},
					instanceId: input.instanceId ?? "claude",
					nativeThread: input.nativeThread,
					workspaceRoot: input.workspaceRoot,
					workspaceStartReported: existing?.workspaceStartReported ?? false,
					configDir: resolvedClaudeConfigDir(input),
					cumulativeTokens: input.cumulativeTokens ?? 0,
					startedAt: new Date().toISOString(),
					promptQueue: warmed.promptQueue,
					turnAdmissionSemaphore: yield* Semaphore.make(1),
					inFlightTools: new Map(),
					eventSink,
					currentTurnId: undefined,
					queryInitialized: false,
					turnInFlight: false,
					currentModel: input.model?.modelId,
					...(apiModelId ? { currentApiModelId: apiModelId } : {}),
					...(expectedApiModelId ? { expectedApiModelId } : {}),
					...(input.agent ? { currentAgent: input.agent } : {}),
					...(input.variant === undefined
						? {}
						: { currentVariant: input.variant }),
					settingsOutOfSync: false,
					resumeSessionId: warmed.options.forkSession
						? warmed.options.sessionId
						: warmed.options.resume,
					lastAssistantUuid: undefined,
					turnCount: 0,
					stopped: false,
					query: warmed.query,
				};
				launched = ctx;
				warmed.bindContext(ctx);
				yield* setSession(this.stateRef, sessionId, ctx);
				if (warmed.replaced) yield* this.beginReplacingQueryEffect(ctx);
				yield* this.runStreamEffect(ctx);
				yield* warmed.promptQueue
					.enqueue(nativeCommandMessage(commandId, text))
					.pipe(
						Effect.mapError(
							(cause) => new ClaudeRuntimeError({ message: cause.message }),
						),
					);
				return true;
			}).pipe(
				Effect.onExit((exit) =>
					Effect.gen({ self: this }, function* () {
						if (Exit.isSuccess(exit)) {
							yield* Deferred.succeed(setupLock, undefined);
							return;
						}
						yield* Deferred.fail(
							setupLock,
							asError(Failure.squashCause(exit.cause)),
						);
						if (!launched) return;
						const ctx = launched;
						yield* Effect.exit(ctx.promptQueue.close());
						yield* Effect.try(() => ctx.query.close()).pipe(Effect.ignore);
						if ((yield* getSession(this.stateRef, sessionId)) === ctx)
							yield* this.removeSessionEffect(sessionId);
						else yield* this.sinks.releaseSinkEffect(ctx.eventSink);
					}),
				),
				Effect.ensuring(removeSetupLock(this.stateRef, sessionId)),
			);
		});
	}
	private controllerEffect(
		sessionId: string,
		goalState: ClaudeSendTurnInput["goalState"],
	): Effect.Effect<ClaudeSessionController> {
		return Effect.gen({ self: this }, function* () {
			const existing = this.controllers.get(sessionId);
			if (existing) return existing;
			// A new controller is a new query: what an earlier one learned stays in its record.
			const tasks = this.tasks.open(sessionId);
			const controller: ClaudeSessionController = {
				goalTracker: new ClaudeGoalTracker(sessionId, goalState),
				approvalResolvers: new Map(),
				questionResolvers: new Map(),
				messageOwnership: createClaudeMessageOwnership({
					childSessionIdFor: (taskId, message) =>
						claudeSubagentSessionId({
							parentConduitSessionId: sessionId,
							parentClaudeSessionId: message.session_id ?? "",
							sdkSubagentId: taskId,
						}),
					delisted: tasks.delisted,
				}),
				messageOwnershipPermit: yield* Semaphore.make(1),
				messageRunIds: new Map(),
				toolRunIds: new Map(),
				toolMessageIds: new Map(),
				tasks,
				subagentPollers: new Map(),
				subagentTranscripts: new Map(),
				failedSubagentSessions: new Set(),
				subagentRunIds: new Map(),
			};
			this.controllers.set(sessionId, controller);
			return controller;
		});
	}
	private runStreamEffect(ctx: ClaudeSessionContext) {
		const translator = new ClaudeEventTranslator({
			getSink: (ctx) => ctx.eventSink,
			...(this.deps.readGoalStatus
				? { readGoalStatus: this.deps.readGoalStatus }
				: {}),
			onBackgroundTask: (transition) =>
				this.recordBackgroundTaskEffect(transition),
			readStoredCall: (ctx, partId) =>
				this.readSubagentTranscriptEffect(ctx, ctx.sessionId, partId).pipe(
					Effect.mapError((cause) => new EventSinkIngestionError({ cause })),
				),
		});
		return FiberMap.run(
			this.streamFibers,
			ctx.sessionId,
			this.runStreamConsumerEffect(ctx, translator).pipe(
				Effect.provideService(currentRunnerQuery, ctx.query),
			),
		);
	}
	setPermissionMode(
		sessionId: string,
		mode: ClaudeSDKPermissionMode,
	): Effect.Effect<void, SessionFailure> {
		return this.setPermissionModeEffect(sessionId, mode).pipe(
			Effect.mapError((cause) => sessionFailure("set-permission-mode", cause)),
		);
	}
	shutdown(): Effect.Effect<void, SessionFailure> {
		return this.shutdownEffect().pipe(
			Effect.mapError((cause) => sessionFailure("shutdown", cause)),
		);
	}
	shutdownAfterTurn(sessionId: string): Effect.Effect<void, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			const ctx = yield* getSession(this.stateRef, sessionId);
			if (!ctx && !this.sinks.hasSessionSinks(sessionId)) {
				yield* this.warmedQueries.discardEffect(sessionId);
				return;
			}
			yield* Ref.update(this.stateRef, (state) => ({
				...state,
				shutdownAfterTurn: HashSet.add(state.shutdownAfterTurn, sessionId),
			}));
			yield* this.scheduleShutdownAfterTurnEffect(sessionId);
		}).pipe(
			Effect.mapError((cause) => sessionFailure("shutdown-after-turn", cause)),
		);
	}

	private scheduleShutdownAfterTurnEffect(
		sessionId: string,
	): Effect.Effect<void> {
		return FiberMap.run(
			this.shutdownFibers,
			sessionId,
			Effect.gen({ self: this }, function* () {
				while (
					HashSet.has(
						(yield* getState(this.stateRef)).shutdownAfterTurn,
						sessionId,
					)
				) {
					while (yield* this.hasActiveTurnsEffect(sessionId))
						yield* Effect.sleep("10 millis");
					const finalizers = Array.from(this.subagentFinalizationFibers).filter(
						([key]) => key.sessionId === sessionId,
					);
					yield* Effect.forEach(finalizers, ([, fiber]) => Fiber.await(fiber), {
						discard: true,
					});
					// Sends admitted while finalization ran still use the warm query.
					if (
						(yield* this.hasActiveTurnsEffect(sessionId)) ||
						Array.from(this.subagentFinalizationFibers).some(
							([key]) => key.sessionId === sessionId,
						)
					)
						continue;
					const state = yield* getState(this.stateRef);
					// Eviction cancels the request for the old query generation.
					if (!HashSet.has(state.shutdownAfterTurn, sessionId)) return;
					const ctx = getOrUndefined(HashMap.get(state.sessions, sessionId));
					if (ctx)
						yield* this.disposeSessionEffect(
							ctx,
							"Runner shutting down after turn",
						);
					else
						yield* Ref.update(this.stateRef, (state) => ({
							...state,
							shutdownAfterTurn: HashSet.remove(
								state.shutdownAfterTurn,
								sessionId,
							),
						}));
					return;
				}
			}).pipe(Effect.ignore),
			{ onlyIfMissing: true },
		).pipe(Effect.asVoid);
	}

	/**
	 * A replacing query is a new CLI process, which lists no background tasks at startup (sdk.d.ts
	 * background_tasks_changed): its record starts over, and its set starts empty under its own
	 * label. The host keeps that set and replays it on attach, settling a reattach after a replaced
	 * query (CONTRACT.md 2805, 2810-2814).
	 */
	private beginReplacingQueryEffect(
		ctx: ClaudeSessionContext,
	): Effect.Effect<void> {
		return Effect.suspend(() => {
			ctx.tasks?.begin();
			return this.publishTasksEffect(ctx, []);
		});
	}

	/**
	 * Every task set the runner publishes goes through here: each settles a replaced query's
	 * lists (8.3), as each snapshot settled main's idle.
	 */
	private publishTasksEffect(
		ctx: ClaudeSessionContext,
		tasks: ProviderRuntimeEventPayloadMap["evidence.tasks_snapshot"]["tasks"],
	): Effect.Effect<void> {
		const sink = ctx.eventSink;
		if (!sink) return Effect.void;
		return Effect.suspend(() => {
			this.tasks.markListsKnown();
			return sink
				.push(
					claudeRuntimeEvent("evidence.tasks_snapshot", ctx.sessionId, {
						label: "",
						tasks,
					}),
				)
				.pipe(Effect.ignore);
		});
	}

	/** `ended`: the context of a query that has just ended, already gone from the session map. */
	private recordBackgroundTaskEffect(
		transition: BackgroundTaskTransition,
		ended?: ClaudeSessionContext,
	): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			const ctx =
				ended ?? (yield* getSession(this.stateRef, transition.sessionId));
			const tasks = transition.kind === "snapshot" ? transition.tasks : [];
			// Ambient tasks hold neither the query nor the runner, as on main (runner-idle.ts).
			if (ctx)
				ctx.liveBackgroundTaskCount = tasks.filter(
					(task) => !task.ambient,
				).length;
			// 8.2, 8.3: the ledger's task set, labelled by the daemon. A query's end clears its
			// stream's tasks (CONTRACT.md 2825-2826), so it reports an empty set; its record only
			// ends, so the provider's lists alone decide which tasks it delisted.
			if (transition.kind === "session-ended") ctx?.tasks?.end();
			if (ctx)
				yield* this.publishTasksEffect(
					ctx,
					tasks.map(({ id, runId, type, description, ambient }) => ({
						key: { taskId: id, ...(runId === undefined ? {} : { runId }) },
						taskType: type,
						description,
						ambient: ambient === true,
					})),
				);
		});
	}

	/**
	 * The server places the message before this turn may produce output. A
	 * continuation places nothing: it resumes the cut-off message's turn.
	 */
	private placeUserMessageEffect(
		input: ResolvedSendTurnInput,
	): Effect.Effect<void, ClaudeAdapterError> {
		const sinkId = this.sinks.sinkId(input.eventSink);
		if (!sinkId || input.continuation) return Effect.void;
		return this.emit({
			type: "place-user-message",
			sinkId,
			input: {
				sessionId: input.sessionId,
				inputId: input.inputId,
				...(input.runId ? { runId: input.runId } : {}),
				text: input.text ?? input.prompt,
				...(input.images ? { images: input.images.map(({ ref }) => ref) } : {}),
			},
		}).pipe(
			Effect.asVoid,
			Effect.mapError(
				(cause) =>
					new ClaudeBoundaryError({
						operation: "placeUserMessage",
						cause: new Error(cause.message),
					}),
			),
		);
	}

	private ensureSubagentSessionEffect(
		ctx: ClaudeSessionContext,
		input: Parameters<
			NonNullable<ClaudeProviderInstanceDeps["ensureClaudeSubagentSession"]>
		>[0],
	): Effect.Effect<void, ClaudeAdapterError> {
		const sinkId = this.sinks.sinkId(ctx.eventSink);
		if (!sinkId) return Effect.void;
		return this.emit({ type: "ensure-subagent-session", sinkId, input }).pipe(
			Effect.asVoid,
			Effect.mapError(
				(cause) =>
					new ClaudeBoundaryError({
						operation: "ensureClaudeSubagentSession",
						cause: new Error(cause.message),
					}),
			),
		);
	}

	private readSubagentTranscriptEffect(
		ctx: ClaudeSessionContext,
		childSessionId: string,
		partId?: string,
	) {
		const sinkId = this.sinks.sinkId(ctx.eventSink);
		return Effect.gen({ self: this }, function* () {
			if (!sinkId)
				return yield* Effect.fail({
					operation: "read-subagent-transcript",
					message: "Missing Claude transcript sink",
				});
			const output = {
				type: "read-subagent-transcript" as const,
				sinkId,
				childSessionId,
				...(partId === undefined ? {} : { partId }),
			};
			let reply = yield* this.emit(output);
			// A reconnect can replay a read older than the last acknowledged output.
			// Its reply is no longer retained, so ask again with a new sequence.
			if (!reply.subagentTranscript) reply = yield* this.emit(output);
			if (!reply.subagentTranscript)
				return yield* Effect.fail({
					operation: output.type,
					message: "Missing persisted Claude subagent transcript reply",
				});
			return reply.subagentTranscript;
		}).pipe(
			Effect.mapError(
				(cause) =>
					new ClaudeBoundaryError({
						operation: "readClaudeSubagentTranscript",
						cause: new Error(cause.message),
					}),
			),
		);
	}

	private invalidateSourceDelivery(ctx: ClaudeSessionContext): void {
		const finish = this.sourceDeliveries.get(ctx);
		this.sourceDeliveries.delete(ctx);
		finish?.();
	}

	private removeSessionEffect(sessionId: string): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			yield* this.warmedQueries.discardEffect(sessionId);
			const ctx = yield* getSession(this.stateRef, sessionId);
			if (ctx) this.invalidateSourceDelivery(ctx);
			yield* removeSession(this.stateRef, sessionId);
			yield* this.recordBackgroundTaskEffect(
				{ sessionId, kind: "session-ended" },
				ctx,
			);
			yield* this.sinks.releaseSinkEffect(ctx?.eventSink);
			for (const steer of ctx?.placedSteers?.values() ?? [])
				yield* this.sinks.releaseSinkEffect(steer.eventSink);
		});
	}

	buildUserMessage = buildUserMessage;

	private mapProviderFailure<A, E>(
		operation: string,
		effect: Effect.Effect<A, E>,
	): Effect.Effect<A, ProviderInstanceFailure> {
		return effect.pipe(
			Effect.mapError(
				(cause) =>
					new ProviderInstanceFailure({
						providerId: this.providerId,
						operation,
						// Unwrap so the side-effect reactor still sees the SDK error's code and retryable fields.
						cause: cause instanceof ClaudeBoundaryError ? cause.cause : cause,
					}),
			),
		);
	}

	discoverEffect(
		workspaceRoot?: string,
		account?: Account,
		options?: { readonly refresh?: boolean },
		call?: ProviderCall,
	): Effect.Effect<ProviderCapabilities, ProviderInstanceFailure> {
		return this.mapProviderFailure(
			"discover",
			Effect.gen({ self: this }, function* () {
				const directory = call?.workspaceRoot ?? workspaceRoot;
				if (!directory)
					return yield* Effect.fail(
						new Error("Claude discovery requires a workspace directory"),
					);
				const selectedAccount = call?.account ?? account;
				const configDir =
					selectedAccount?.driver === "claude"
						? selectedAccount.folder
						: (
								this.deps.claudeLaunchConfig?.() ??
								claudeLaunchConfigFromAccounts(
									yield* this.deps.accounts ?? Effect.succeed(undefined),
								)
							).configDir;
				return yield* discoverCapabilitiesEffect(
					directory,
					this.deps.capabilitiesService,
					configDir,
					options,
					call,
				);
			}),
		);
	}

	/**
	 * `undefined` means "no expectation" -- under exactOptionalPropertyTypes that
	 * has to clear the field rather than store an undefined in it, or the drift
	 * check would compare against a value nobody stands behind.
	 */

	sendTurnEffect(
		input: ClaudeSendTurnInput,
	): Effect.Effect<TurnResult, ProviderInstanceFailure> {
		const attributes = {
			providerId: this.providerId,
			sessionId: input.sessionId,
			turnId: input.inputId,
		};
		return this.mapProviderFailure(
			"sendTurn",
			this.sendTurnLocalEffect(input).pipe(
				Effect.catch((err) =>
					Effect.gen({ self: this }, function* () {
						// Admission refusal leaves the source query and its goal running.
						if (
							err instanceof ClaudeBoundaryError &&
							err.cause !== null &&
							typeof err.cause === "object" &&
							"code" in err.cause &&
							err.cause.code === "account_switch_busy"
						)
							return yield* Effect.fail(err);
						const ctx = yield* getSession(this.stateRef, input.sessionId);
						const tracker = ctx
							? (ctx.goalTracker ??= new ClaudeGoalTracker(
									input.sessionId,
									input.goalState,
								))
							: (this.controllers.get(input.sessionId)?.goalTracker ??
								new ClaudeGoalTracker(input.sessionId, input.goalState));
						const goalChange = tracker.pause(asError(err).message);
						if (goalChange) {
							// The pause write must never replace the send's original failure.
							yield* Effect.suspend(() =>
								input.eventSink.push(
									claudeRuntimeEvent(
										"session.goal_changed",
										input.sessionId,
										goalChange,
									),
								),
							).pipe(Effect.exit);
						}
						return yield* Effect.fail(err);
					}),
				),
				Effect.annotateLogs(attributes),
				Effect.withSpan("claude.sendTurn", { attributes }),
			),
		);
	}

	private sendTurnLocalEffect(
		input: ClaudeSendTurnInput,
	): Effect.Effect<TurnResult, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			const { sessionId } = input;
			if (input.abortSignal.aborted)
				return { ...INTERRUPTED_TURN, status: "cancelled" as const };

			const state = yield* getState(this.stateRef);
			const existingCtx = getOrUndefined(
				HashMap.get(state.sessions, sessionId),
			);
			const loginChange = existingCtx
				? claudeLoginChange(
						existingCtx.login ?? {
							configDir: existingCtx.configDir,
							root: existingCtx.workspaceRoot,
							instanceId: existingCtx.instanceId,
						},
						{ ...input, root: input.workspaceRoot },
					)
				: "None";
			// Per-session mutex: prevent duplicate session creation.
			const pending = getOrUndefined(HashMap.get(state.setupLocks, sessionId));
			if (pending) {
				if (loginChange === "Account")
					return yield* new ClaudeBoundaryError({
						operation: "rebind Claude query",
						cause: {
							code: "account_switch_busy",
							retryable: true,
							message:
								"Claude query setup is in progress. Resend to switch accounts.",
						},
					});
				if (existingCtx && this.hasAgentChanged(existingCtx, input)) {
					return yield* Effect.fail(
						this.agentSwitchDuringActiveTurnError(existingCtx, input),
					);
				}
				yield* Deferred.await(pending).pipe(
					Effect.mapError(
						(cause) =>
							new ClaudeBoundaryError({ operation: "awaitSetup", cause }),
					),
				);
				return yield* this.sendTurnLocalEffect(input);
			}

			if (
				input.rewind !== undefined &&
				(yield* hasPendingTurn(this.stateRef, sessionId))
			)
				return yield* Effect.fail(
					new ClaudeRuntimeError({
						message: "Cannot commit a Claude rewind while a turn is active",
					}),
				);
			if (existingCtx?.stopped) {
				// Safety net: any path that stopped this context (interruptTurn,
				// endSession, shutdown) leaves it in sessions with a closed prompt
				// queue; enqueueing would throw. Evict silently and create fresh.
				log.info(`Evicting stopped session on sendTurn: ${sessionId}`);
				yield* this.removeSessionEffect(sessionId);
				return yield* this.createSessionAndSendTurnEffect(
					input,
					existingCtx.workspaceStartReported,
				);
			} else if (existingCtx && loginChange === "Account") {
				// Account changes never join the source query, even while it is busy.
				return yield* this.createSessionAndSendTurnEffect(
					input,
					existingCtx.workspaceStartReported,
					existingCtx,
				);
			} else if (
				existingCtx?.rebinding &&
				!(yield* hasPendingTurn(this.stateRef, sessionId))
			) {
				// The server's fresh-native retry replaces the rejected query while
				// retaining this session's facts, just like an account rebind.
				return yield* this.createSessionAndSendTurnEffect(
					input,
					existingCtx.workspaceStartReported,
					existingCtx,
				);
			} else if (
				existingCtx &&
				loginChange === "Settings" &&
				!(yield* hasPendingTurn(this.stateRef, sessionId)) &&
				!this.deps.isBackgroundBusy?.()
			) {
				return yield* this.createSessionAndSendTurnEffect(
					input,
					existingCtx.workspaceStartReported,
					existingCtx,
				);
			} else if (existingCtx && this.hasAgentChanged(existingCtx, input)) {
				if (yield* hasPendingTurn(this.stateRef, sessionId)) {
					return yield* Effect.fail(
						this.agentSwitchDuringActiveTurnError(existingCtx, input),
					);
				}
				return yield* this.restartSessionEffect(
					existingCtx,
					input,
					"Claude agent changed",
				);
			} else if (
				existingCtx &&
				(input.startFreshNativeSession || input.rewind !== undefined) &&
				!(yield* hasPendingTurn(this.stateRef, sessionId))
			) {
				return yield* this.restartSessionEffect(
					existingCtx,
					input,
					"Server requested a fresh Claude session",
				);
			} else if (
				existingCtx &&
				(yield* isStreamEnded(this.stateRef, sessionId))
			) {
				log.info(`Evicting ended session stream on sendTurn: ${sessionId}`);
				yield* this.removeSessionEffect(sessionId);
			} else if (existingCtx) {
				return yield* this.enqueueTurnEffect(existingCtx, input);
			}

			return yield* this.createSessionAndSendTurnEffect(
				input,
				existingCtx?.workspaceStartReported,
			);
		});
	}

	private createSessionAndSendTurnEffect(
		input: ClaudeSendTurnInput,
		workspaceStartReported = false,
		previous?: ClaudeSessionContext,
	): Effect.Effect<TurnResult, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			const { sessionId } = input;
			const apiModelId = claudeApiModelId(
				input.model?.modelId,
				input.contextWindow,
			);
			if (apiModelId === undefined) {
				return yield* Effect.fail(
					new ClaudeRuntimeError({
						message:
							"Claude runtime invariant violated: model is required before query creation",
					}),
				);
			}
			const intake = yield* Deferred.make<TurnResult, Error>();
			const setupLock = yield* Deferred.make<void, Error>();
			const pending = yield* claimSetupLock(
				this.stateRef,
				sessionId,
				setupLock,
			);
			if (pending) {
				if (previous)
					return yield* new ClaudeBoundaryError({
						operation: "rebind Claude query",
						cause: {
							code: "account_switch_busy",
							retryable: true,
							message: "Claude query setup is in progress. Resend the turn.",
						},
					});
				yield* Deferred.await(pending).pipe(
					Effect.mapError(
						(cause) =>
							new ClaudeBoundaryError({ operation: "awaitSetup", cause }),
					),
				);
				return yield* this.sendTurnLocalEffect(input);
			}
			let promptQueue: PromptQueueController | undefined;
			let activeQuery: Query | undefined;
			let streamFiber: Fiber.Fiber<void, unknown> | undefined;
			const setup = Effect.gen({ self: this }, function* () {
				if (previous) {
					let retirementCommitted = false;
					const busy = new ClaudeBoundaryError({
						operation: "rebind Claude query",
						cause: {
							code: "account_switch_busy",
							retryable: true,
							message:
								"Cannot rebind a busy Claude query. Resend when it is quiet.",
						},
					});
					// Setup is reserved before releasing message ownership, so another
					// send cannot create a query between retirement and replacement.
					// A result can settle its caller before releasing this permit.
					yield* (previous.messageOwnershipPermit ??= Semaphore.makeUnsafe(1))
						.withPermits(1)(
							Effect.gen({ self: this }, function* () {
								if (
									!(yield* isCurrentSession(this.stateRef, previous)) ||
									previous.stopped ||
									input.abortSignal.aborted ||
									(yield* hasPendingTurn(this.stateRef, sessionId)) ||
									(previous.liveBackgroundTaskCount ?? 0) > 0 ||
									previous.approvalResolvers.size > 0 ||
									previous.questionResolvers.size > 0 ||
									this.hasPendingSubagentFinalizers(sessionId) ||
									this.deps.isBackgroundBusy?.()
								)
									return yield* Effect.fail(busy);
								previous.rebinding = true;
								previous.stopped = true;
								retirementCommitted = true;
							}).pipe(Effect.uninterruptible),
						)
						.pipe(
							Effect.timeoutOrElse({
								duration: STOP_ABORT_WAIT_MS,
								orElse: () => Effect.fail(busy),
							}),
							Effect.ensuring(
								Effect.gen({ self: this }, function* () {
									if (!retirementCommitted) return;
									// Consumer cleanup and target intake also need message ownership.
									yield* FiberMap.remove(this.shutdownFibers, sessionId);
									yield* previous.promptQueue.close().pipe(Effect.ignore);
									yield* Effect.try(() => previous.query.close()).pipe(
										Effect.ignore,
									);
									yield* FiberMap.remove(this.streamFibers, sessionId);
									yield* this.removeSessionEffect(sessionId);
								}),
							),
						);
				}
				yield* markStreamLive(this.stateRef, sessionId);
				this.sinks.retainSink(input.eventSink);
				yield* addPendingIntake(this.stateRef, sessionId, input.inputId, {
					deferred: intake,
					unplaced: input,
					releaseSink: this.sinks.releaseSinkEffect(input.eventSink),
				});
				const expectedApiModelId = yield* expectedApiModelIdEffect(
					this.deps.capabilitiesService,
					input.model?.modelId,
					input.contextWindow,
					input.workspaceRoot,
					input.agent,
					input,
				);
				const userMessage = yield* Effect.try({
					try: () => validateUserMessage(this.buildUserMessage(input)),
					catch: (cause) =>
						new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
				});
				yield* this.placeUserMessageEffect(input);
				let resumeSessionAt = input.resumeSessionAt;
				const rewindPoint = input.rewind?.resumeSessionAt;
				if (
					rewindPoint !== undefined &&
					rewindPoint !== null &&
					input.resumeSessionId === undefined &&
					input.handoff === undefined
				)
					return yield* Effect.fail(
						new ClaudeRuntimeError({
							message:
								"Claude rewind has no native session or kept-history handoff",
						}),
					);
				if (
					rewindPoint !== undefined &&
					rewindPoint !== null &&
					input.resumeSessionId !== undefined
				) {
					const resumeSessionId = input.resumeSessionId;
					const configDir = input.configDir;
					const transcript = yield* Effect.tryPromise({
						try: () =>
							(
								this.deps.sessionForkSdk ?? defaultClaudeSessionForkSdk
							).readTranscript(resumeSessionId, {
								dir: input.workspaceRoot,
								configDir,
							}),
						catch: (cause) =>
							new ClaudeBoundaryError({
								operation: "resolveClaudeRewind",
								cause,
							}),
					});
					// Conduit uses API message ids; SDK resume needs the transcript's
					// chain uuid. Keep tool-result tails belonging to the kept turn.
					const resolvedPoint = resolveRewindUpToUuid(
						transcript,
						rewindPoint,
						input.rewind?.targetMessageId,
					);
					resumeSessionAt = resolvedPoint ?? undefined;
					if (resolvedPoint === undefined)
						return yield* Effect.fail(
							new ClaudeRuntimeError({
								message: `Rewind point ${rewindPoint} before ${input.rewind?.targetMessageId ?? "the discarded turns"} was not found in the Claude transcript`,
							}),
						);
				}
				const launchInput =
					rewindPoint === null ||
					(input.rewind !== undefined && resumeSessionAt === undefined)
						? {
								...input,
								resumeSessionId: undefined,
								resumeSessionAt: undefined,
								nativeThread: undefined,
							}
						: { ...input, resumeSessionAt };
				const bridge = this.getPermissionBridge();
				let ctx: ClaudeSessionContext | undefined;
				const canUseTool: CanUseTool = async (
					toolName,
					toolInput,
					permissionOptions,
				) => {
					if (!ctx)
						return { behavior: "deny", message: "Claude session is not ready" };
					return bridge.canUseTool(ctx, toolName, toolInput, permissionOptions);
				};
				const abortController = new AbortController();
				const launchOptions = yield* Effect.try({
					try: () =>
						buildClaudeQueryOptions(
							launchInput,
							abortController,
							canUseTool,
							this.turnSettings.get(input.eventSink),
							input.shellEnv,
						),
					catch: (cause) =>
						new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
				});
				if (input.rewind !== undefined)
					yield* this.warmedQueries.discardEffect(sessionId);
				const warmed = yield* this.warmedQueries.takeEffect(
					sessionId,
					launchOptions,
					{ ...input, root: input.workspaceRoot },
				);
				const prepareQuery = this.deps.prepareQuery;
				if (!warmed && prepareQuery)
					yield* Effect.tryPromise({
						try: () => prepareQuery(launchInput),
						catch: (cause) =>
							new ClaudeBoundaryError({ operation: "prepareQuery", cause }),
					});
				activeQuery = warmed?.query;
				const queue = warmed?.promptQueue ?? (yield* makeEffectPromptQueue());
				promptQueue = queue;
				const turnAdmissionSemaphore = yield* Semaphore.make(1);

				const options = warmed?.options ?? launchOptions;
				const resumeSessionId = options.forkSession
					? options.sessionId
					: options.resume;
				const controller = yield* this.controllerEffect(
					sessionId,
					input.goalState,
				);
				const first = this.launchFirst.get(sessionId) ?? [];
				this.launchFirst.delete(sessionId);
				const context = {
					...(first.length > 0
						? {
								nativeCommandIds: new Set(
									first.map(({ commandId }) => commandId),
								),
							}
						: {}),
					...controller,
					controller,
					sessionId,
					login: {
						...input,
						root: input.workspaceRoot,
						shellConfig: input.shellConfig,
					},
					instanceId: input.instanceId ?? "claude",
					nativeThread: launchInput.nativeThread,
					workspaceRoot: input.workspaceRoot,
					workspaceStartReported,
					configDir: input.configDir,
					cumulativeTokens:
						input.cumulativeTokens ?? previous?.cumulativeTokens ?? 0,
					startedAt: previous?.startedAt ?? new Date().toISOString(),
					promptQueue: queue,
					turnAdmissionSemaphore,
					inFlightTools: new Map(),
					eventSink: input.eventSink,
					currentTurnId: input.inputId,
					currentTurnStartedAt: Date.now(),
					currentUserMessageId:
						input.continuation?.cutOffMessageId ?? input.inputId,
					resumeFallbackAllowed:
						input.rewind === undefined &&
						!!launchInput.resumeSessionId &&
						(!!launchInput.handoff || !!input.clearInheritedGoal),
					queryInitialized: false,
					turnInFlight: true,
					currentModel: input.model?.modelId,
					currentApiModelId: apiModelId,
					...(expectedApiModelId ? { expectedApiModelId } : {}),
					...(input.agent ? { currentAgent: input.agent } : {}),
					...(input.variant === undefined
						? {}
						: { currentVariant: input.variant }),
					settingsOutOfSync: false,
					resumeSessionId,
					lastAssistantUuid: undefined,
					turnCount: previous?.turnCount ?? 0,
					stopped: false,
				};

				// A warmed query's queue may already be closed under us.
				const admitPrompt = Effect.forEach(
					first,
					({ commandId, text }) =>
						queue.enqueue(nativeCommandMessage(commandId, text)),
					{ discard: true },
				)
					.pipe(Effect.andThen(queue.enqueue(userMessage, input.abortSignal)))
					.pipe(
						Effect.mapError(
							(cause) => new ClaudeRuntimeError({ message: cause.message }),
						),
					);
				// Cold creation retains the SDK's original first-prompt admission.
				if (!warmed) yield* admitPrompt;
				const query =
					warmed?.query ??
					(yield* Effect.try({
						try: () => {
							const createQuery = (prompt: AsyncIterable<SDKUserMessage>) =>
								this.queryFactory({
									configDir: launchInput.configDir,
									prompt,
									options,
								});
							return launchInput.clearInheritedGoal
								? makeClaudeForkQuery(
										createQuery,
										queue,
										launchInput,
										this.deps.readGoalStatus,
										(nativeId) =>
											this.deps.onNativeSessionId?.(sessionId, nativeId),
									)
								: createQuery(queue);
						},
						catch: (cause) =>
							new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
					}));
				activeQuery = query;
				const replaced =
					warmed?.replaced ?? this.deps.onQueryStarted?.(query) ?? false;
				if (launchInput.clearInheritedGoal)
					yield* Effect.tryPromise({
						try: () => query.initializationResult(),
						catch: (cause) =>
							cause instanceof ClaudeResumeRefused
								? cause
								: new ClaudeBoundaryError({
										operation: "Claude fork initialization",
										cause,
									}),
					});
				ctx = {
					...context,
					query,
					configDir: resolvedClaudeConfigDir(input),
				};
				warmed?.bindContext(ctx);
				if (warmed) yield* admitPrompt;

				this.sinks.retainSink(ctx.eventSink);
				yield* setSession(this.stateRef, sessionId, ctx);

				yield* input.eventSink
					.push(
						claudeRuntimeEvent("session.status", sessionId, {
							sessionId,
							status: "busy",
						}),
					)
					.pipe(Effect.ignore);
				// A first query is already empty.
				if (replaced) yield* this.beginReplacingQueryEffect(ctx);

				streamFiber = yield* this.runStreamEffect(ctx);
			});

			yield* setup.pipe(
				Effect.raceFirst(
					Deferred.await(setupLock).pipe(
						Effect.mapError(
							(cause) =>
								new ClaudeBoundaryError({ operation: "awaitSetup", cause }),
						),
					),
				),
				Effect.tap(() =>
					Deferred.succeed(setupLock, undefined).pipe(Effect.ignore),
				),
				Effect.onExit((exit) =>
					Exit.isFailure(exit)
						? Effect.gen({ self: this }, function* () {
								const failure = asError(Failure.squashCause(exit.cause));
								// A refused replacement still belongs to the live source query.
								if (
									(yield* pendingIntakes(this.stateRef, sessionId)).get(
										input.inputId,
									)?.deferred === intake
								) {
									if (
										failure instanceof ClaudeBoundaryError &&
										failure.operation === "awaitSetup" &&
										failure.cause instanceof ClaudeRuntimeError &&
										failure.cause.code === "interrupted"
									) {
										// The setup race has stopped launch work before persistence
										// can wait for the daemon to acknowledge this terminal.
										yield* input.eventSink.push(
											claudeRuntimeEvent(
												"turn.interrupted",
												sessionId,
												{ messageId: "" },
												input.runId,
											),
										);
										yield* cancelIntakeEffect(
											this.stateRef,
											sessionId,
											input.inputId,
										);
									} else
										yield* settlePendingIntakesEffect(
											this.stateRef,
											sessionId,
											failure.message,
										);
								}
								yield* Deferred.fail(setupLock, failure);
								if (promptQueue) yield* Effect.exit(promptQueue.close());
								if (activeQuery)
									yield* Effect.try(() => activeQuery?.close()).pipe(
										Effect.ignore,
									);
								const current = yield* getSession(this.stateRef, sessionId);
								if (activeQuery && current?.query === activeQuery)
									yield* this.removeSessionEffect(sessionId);
							})
						: Effect.void,
				),
				Effect.ensuring(
					Effect.gen({ self: this }, function* () {
						// The stream owns the intake acknowledgement after setup.
						yield* removeSetupLock(this.stateRef, sessionId);
					}),
				),
				Effect.catch((error) =>
					Effect.gen(function* () {
						// Preserve cancellation after setup cleanup instead of reporting
						// the error used to stop launch work.
						if (yield* Deferred.isDone(intake)) {
							const result = yield* Effect.result(Deferred.await(intake));
							if (
								result._tag === "Success" &&
								result.success.status === "cancelled"
							)
								return;
						}
						return yield* Effect.fail(error);
					}),
				),
			);

			return yield* this.awaitIntakeEffect(input, intake, streamFiber);
		});
	}

	/**
	 * Push the settings the user picked onto the live query. `setModel` and the
	 * flag layer are the only mid-session channels: `model` (with the context
	 * window folded into the API model id) goes through the former, `effort`
	 * through the latter because it is fixed at query creation.
	 *
	 * Leaves `ctx.settingsOutOfSync` latched on failure so the next turn
	 * re-issues whatever did not land; the caller clears it once the settings
	 * are known to have reached the query.
	 */
	private syncQuerySettingsEffect(
		ctx: ClaudeSessionContext,
		settings: {
			readonly modelId?: string | undefined;
			readonly contextWindow?: string | undefined;
			readonly variant?: string | undefined;
		},
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			const baseModelId = settings.modelId ?? ctx.currentModel;
			const apiModelId = claudeApiModelId(baseModelId, settings.contextWindow);
			const forceSettingsSync = ctx.settingsOutOfSync;
			const shouldSetModel =
				apiModelId !== undefined &&
				(forceSettingsSync || apiModelId !== ctx.currentApiModelId);
			const shouldApplyFlagSettings =
				forceSettingsSync || settings.variant !== ctx.currentVariant;

			if (shouldSetModel || shouldApplyFlagSettings) {
				ctx.settingsOutOfSync = true;
			}
			if (shouldSetModel) {
				yield* Effect.tryPromise({
					try: () => ctx.query.setModel(apiModelId),
					catch: (cause) =>
						new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
				});
				ctx.currentApiModelId = apiModelId;
			}
			if (settings.modelId) {
				ctx.currentModel = settings.modelId;
			}
			// `effort` is fixed at query creation, so a mid-session change only
			// lands via the flag-settings layer. Empty/absent clears it back to
			// the settings-file default.
			if (shouldApplyFlagSettings) {
				const effortLevel = (settings.variant || null) as EffortLevel | null;
				yield* Effect.tryPromise({
					try: () => ctx.query.applyFlagSettings({ effortLevel }),
					catch: (cause) =>
						new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
				});
				if (settings.variant !== undefined) {
					ctx.currentVariant = settings.variant;
				} else {
					delete ctx.currentVariant;
				}
			}
		});
	}

	/**
	 * Apply a picker change to the live query immediately, rather than letting
	 * it wait for the next turn's admission path. A session with no live query
	 * yet is a no-op: query creation reads these from its options.
	 */
	applyLiveSettingsEffect(
		sessionId: string,
		settings: {
			readonly modelId?: string | undefined;
			readonly contextWindow?: string | undefined;
			readonly variant?: string | undefined;
		},
	): Effect.Effect<void, ProviderInstanceFailure> {
		return this.mapProviderFailure(
			"apply live settings",
			Effect.gen({ self: this }, function* () {
				const pending = yield* getSetupLock(this.stateRef, sessionId);
				if (pending) {
					yield* Deferred.await(pending).pipe(
						Effect.mapError(
							(cause) =>
								new ClaudeBoundaryError({ operation: "awaitSetup", cause }),
						),
					);
				}
				const ctx = yield* getSession(this.stateRef, sessionId);
				if (!ctx) return;
				yield* this.syncQuerySettingsEffect(ctx, settings);
				// `init` arrives only at query creation, so for the rest of the
				// session the drift check reads this. Left at the pre-switch model,
				// a switch the user just made reads back as the SDK ignoring them
				// the moment an assistant message reports what actually served it.
				// The live query's own workspace and agent are the right frame: an
				// agent change restarts the session instead of reaching this path.
				setExpectedApiModelId(
					ctx,
					yield* expectedApiModelIdEffect(
						this.deps.capabilitiesService,
						settings.modelId ?? ctx.currentModel,
						settings.contextWindow,
						ctx.workspaceRoot,
						ctx.currentAgent,
					),
				);
				// Both calls landed, so the next turn has nothing to re-issue.
				ctx.settingsOutOfSync = false;
			}),
		);
	}

	setPermissionModeEffect(
		sessionId: string,
		mode: ClaudeSDKPermissionMode,
	): Effect.Effect<void, ProviderInstanceFailure> {
		return this.mapProviderFailure(
			"set permission mode",
			Effect.gen({ self: this }, function* () {
				const pending = yield* getSetupLock(this.stateRef, sessionId);
				if (pending) {
					yield* Deferred.await(pending).pipe(
						Effect.mapError(
							(cause) =>
								new ClaudeBoundaryError({ operation: "awaitSetup", cause }),
						),
					);
				}
				const ctx = yield* getSession(this.stateRef, sessionId);
				if (!ctx) return;
				yield* Effect.tryPromise({
					try: () => ctx.query.setPermissionMode(mode),
					catch: (cause) =>
						new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
				});
			}),
		);
	}

	private enqueueTurnEffect(
		ctx: ClaudeSessionContext,
		input: ClaudeSendTurnInput,
	): Effect.Effect<TurnResult, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			if (this.hasAgentChanged(ctx, input)) {
				if (yield* hasPendingTurn(this.stateRef, ctx.sessionId)) {
					return yield* Effect.fail(
						this.agentSwitchDuringActiveTurnError(ctx, input),
					);
				}
				return yield* this.restartSessionEffect(
					ctx,
					input,
					"Claude agent changed",
				);
			}

			const turnAdmissionSemaphore = ctx.turnAdmissionSemaphore;
			const streamFiber = getOrUndefined(
				FiberMap.getUnsafe(this.streamFibers, ctx.sessionId),
			);
			if (!turnAdmissionSemaphore) {
				return yield* Effect.fail(
					new ClaudeRuntimeError({
						message: `Claude runtime invariant violated: missing turn admission semaphore for ${ctx.sessionId}`,
					}),
				);
			}
			const waitForAdmission = makeSendAdmissionWait(
				ctx.sessionId,
				input.inputId,
			);
			const admit = () =>
				Effect.gen({ self: this }, function* () {
					// A send that needs no settings change joins the live query at
					// once: mid-turn it is a steer, which the SDK reads at its next
					// tool boundary. One that changes the model or effort waits for
					// the turns ahead to finish, so it never retunes them mid-flight,
					// and never inherits their failure: the liveness checks below
					// decide whether it may still proceed.
					const apiModelId = claudeApiModelId(
						input.model?.modelId ?? ctx.currentModel,
						input.contextWindow,
					);
					const retunes =
						ctx.settingsOutOfSync ||
						(apiModelId !== undefined &&
							apiModelId !== ctx.currentApiModelId) ||
						input.variant !== ctx.currentVariant;
					if (retunes)
						while (
							!ctx.stopped &&
							!input.abortSignal.aborted &&
							(yield* hasPendingTurn(this.stateRef, ctx.sessionId))
						)
							yield* waitForAdmission(
								"retunePending",
								Effect.sleep("10 millis"),
							);
					// A Stop that landed while this turn waited dropped it with the
					// rest of the queue and already sent done. Failing it instead
					// would send a second done that ends the user's next prompt.
					if (ctx.stopped || input.abortSignal.aborted) {
						const dropped = yield* Deferred.make<TurnResult, Error>();
						yield* Deferred.succeed(dropped, INTERRUPTED_TURN);
						return dropped;
					}
					if (
						!(yield* isCurrentSession(this.stateRef, ctx)) ||
						(yield* isStreamEnded(this.stateRef, ctx.sessionId))
					) {
						return yield* Effect.fail(
							new ClaudeRuntimeError({
								message: `Claude session is no longer active: ${ctx.sessionId}`,
							}),
						);
					}

					const baseModelId = input.model?.modelId ?? ctx.currentModel;
					const expectedApiModelId = yield* expectedApiModelIdEffect(
						this.deps.capabilitiesService,
						baseModelId,
						input.contextWindow,
						input.workspaceRoot,
						input.agent,
						input,
					);
					const userMessage = yield* Effect.try({
						try: () => validateUserMessage(this.buildUserMessage(input)),
						catch: (cause) =>
							new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
					});
					yield* this.syncQuerySettingsEffect(ctx, {
						modelId: input.model?.modelId,
						contextWindow: input.contextWindow,
						variant: input.variant,
					});
					setExpectedApiModelId(ctx, expectedApiModelId);

					const intakeReceipt = yield* Deferred.make<TurnResult, Error>();
					yield* (ctx.messageOwnershipPermit ??=
						Semaphore.makeUnsafe(1)).withPermits(1)(
						Effect.uninterruptible(
							Effect.gen({ self: this }, function* () {
								if (ctx.stopped || input.abortSignal.aborted) {
									yield* Deferred.succeed(intakeReceipt, INTERRUPTED_TURN);
									return;
								}
								if (
									claudeLoginChange(
										ctx.login ?? {
											configDir: ctx.configDir,
											root: ctx.workspaceRoot,
											instanceId: ctx.instanceId,
										},
										{ ...input, root: input.workspaceRoot },
									) === "Account" ||
									(yield* getSetupLock(this.stateRef, ctx.sessionId)) ||
									!(yield* isCurrentSession(this.stateRef, ctx))
								)
									return yield* new ClaudeBoundaryError({
										operation: "admit Claude prompt",
										cause: {
											code: "account_switch_busy",
											retryable: true,
											message:
												"Claude query changed before prompt admission. Resend the turn.",
										},
									});
								// A result can finish while admission waits for this permit.
								const joinsRunningTurn = yield* hasPendingTurn(
									this.stateRef,
									ctx.sessionId,
								);
								// The server can still count the prior send while it publishes
								// its result. Establish this input's own turn and busy status here.
								if (!joinsRunningTurn) {
									yield* this.placeUserMessageEffect(input);
									yield* input.eventSink
										.push(
											claudeRuntimeEvent("session.status", ctx.sessionId, {
												sessionId: ctx.sessionId,
												status: "busy",
											}),
										)
										.pipe(Effect.ignore);
								}
								this.invalidateSourceDelivery(ctx);
								// A held send is placed when the SDK starts it.
								this.sinks.retainSink(input.eventSink);
								yield* addPendingIntake(
									this.stateRef,
									ctx.sessionId,
									input.inputId,
									{
										deferred: intakeReceipt,
										unplaced: input,
										releaseSink: this.sinks.releaseSinkEffect(input.eventSink),
									},
								);
								// A steer becomes current when the SDK starts it.
								if (!joinsRunningTurn) {
									ctx.currentTurnId = input.inputId;
									ctx.currentTurnStartedAt = Date.now();
									ctx.currentUserMessageId =
										input.continuation?.cutOffMessageId ?? input.inputId;
									ctx.resumeFallbackAllowed =
										!!input.resumeSessionId && !!input.handoff;
									ctx.usageLimit = undefined;
									ctx.usageLimitReported = undefined;
									ctx.pendingSyntheticMessages = undefined;
									const priorSink = ctx.eventSink;
									this.sinks.retainSink(input.eventSink);
									ctx.eventSink = input.eventSink;
									ctx.cumulativeTokens =
										input.cumulativeTokens ?? ctx.cumulativeTokens ?? 0;
									yield* this.sinks.releaseSinkEffect(priorSink);
								}
								// Marks the turn as started so a system/init arriving before
								// the first assistant chunk cannot report the session idle.
								ctx.turnInFlight = true;
								// The queue closes when a Stop or stream end overtakes this
								// send during the settings sync above. The SDK will never
								// read the prompt, so end the turn here rather than wait.
								yield* ctx.promptQueue
									.enqueue(userMessage, input.abortSignal)
									.pipe(
										Effect.catchTag("EffectPromptQueueClosed", () =>
											Effect.gen({ self: this }, function* () {
												yield* removePendingIntake(
													this.stateRef,
													ctx.sessionId,
													input.inputId,
												);
												ctx.turnInFlight = false;
												// As above: a Stop already sent done for this turn.
												if (ctx.stopped)
													return yield* Deferred.succeed(
														intakeReceipt,
														INTERRUPTED_TURN,
													);
												return yield* Effect.fail(
													new ClaudeRuntimeError({
														message: `Claude session is no longer active: ${ctx.sessionId}`,
													}),
												);
											}),
										),
									);
								ctx.settingsOutOfSync = false;
							}),
						),
					);

					return intakeReceipt;
				});
			const intake = yield* Effect.acquireUseRelease(
				Effect.gen(function* () {
					// Keep permit acquisition atomic with bracket ownership; only the
					// unsuccessful wait may be interrupted by the admission deadline.
					while (!(yield* turnAdmissionSemaphore.takeIfAvailable(1)))
						yield* Effect.interruptible(
							waitForAdmission("retunePending", Effect.sleep("10 millis")),
						);
				}),
				admit,
				() => turnAdmissionSemaphore.release(1),
			);

			return yield* this.awaitIntakeEffect(input, intake, streamFiber);
		});
	}

	private awaitIntakeEffect(
		input: ClaudeSendTurnInput,
		intake: Deferred.Deferred<TurnResult, Error>,
		streamFiber: Fiber.Fiber<void, unknown> | undefined,
	): Effect.Effect<TurnResult, ClaudeAdapterError> {
		const aborted = Effect.callback<void>((resume) => {
			const onAbort = () => resume(Effect.void);
			if (input.abortSignal.aborted) onAbort();
			else input.abortSignal.addEventListener("abort", onAbort, { once: true });
			return Effect.sync(() =>
				input.abortSignal.removeEventListener("abort", onAbort),
			);
		});
		return Effect.raceFirst(
			Deferred.await(intake),
			aborted.pipe(
				Effect.andThen(
					Effect.gen({ self: this }, function* () {
						const ctx = yield* getSession(this.stateRef, input.sessionId);
						if (!ctx) return INTERRUPTED_TURN;
						return yield* (ctx.messageOwnershipPermit ??=
							Semaphore.makeUnsafe(1)).withPermits(1)(
							Effect.gen({ self: this }, function* () {
								if (
									!(yield* pendingIntakes(this.stateRef, input.sessionId)).has(
										input.inputId,
									)
								)
									return yield* Deferred.await(intake);
								// SDK handoff is not acceptance: retain this intake until
								// the real lifecycle frame names the input's native run.
								if (!(yield* ctx.promptQueue.recall(input.inputId)))
									return {
										...INTERRUPTED_TURN,
										status: "indeterminate" as const,
									};
								if (ctx.currentTurnId === input.inputId) {
									ctx.turnInFlight = false;
									this.deps.onTurnStateChanged?.(ctx.sessionId, false);
								}
								yield* cancelIntakeEffect(
									this.stateRef,
									input.sessionId,
									input.inputId,
								);
								return yield* Deferred.await(intake);
							}),
						);
					}),
				),
			),
		).pipe(
			// Fallback must follow this query's session-ended acknowledgement.
			// A hung finalizer fails the send rather than releasing fallback early.
			Effect.tap((result) =>
				result.nativeResumeRejected && streamFiber
					? Fiber.await(streamFiber).pipe(Effect.timeout(STOP_ABORT_WAIT_MS))
					: Effect.void,
			),
			Effect.mapError(
				(cause) => new ClaudeBoundaryError({ operation: "awaitIntake", cause }),
			),
		);
	}

	private hasAgentChanged(
		ctx: ClaudeSessionContext,
		input: ResolvedSendTurnInput,
	): boolean {
		return input.agent !== ctx.currentAgent;
	}

	private agentSwitchDuringActiveTurnError(
		ctx: ClaudeSessionContext,
		input: ResolvedSendTurnInput,
	): ClaudeRuntimeError {
		return new ClaudeRuntimeError({
			code: "provider_error",
			message: `Cannot switch Claude agent while a turn is active (current=${ctx.currentAgent ?? "default"}, requested=${input.agent ?? "default"}).`,
		});
	}

	private restartSessionEffect(
		ctx: ClaudeSessionContext,
		input: ClaudeSendTurnInput,
		reason: string,
	): Effect.Effect<TurnResult, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			yield* FiberMap.remove(this.shutdownFibers, ctx.sessionId);
			yield* this.disposeSessionEffect(ctx, reason);
			return yield* this.createSessionAndSendTurnEffect(
				input,
				ctx.workspaceStartReported,
			);
		});
	}

	private runStreamConsumerEffect(
		ctx: ClaudeSessionContext,
		translator: ClaudeEventTranslator,
	): Effect.Effect<void, ClaudeAdapterError> {
		const attributes = {
			providerId: this.providerId,
			sessionId: ctx.sessionId,
			turnId: ctx.currentTurnId ?? "unknown",
		};
		return this.consumeStreamEffect(ctx, translator).pipe(
			Effect.annotateLogs(attributes),
			Effect.withSpan("claude.stream.consume", { attributes }),
		);
	}

	private consumeStreamEffect(
		ctx: ClaudeSessionContext,
		translator: ClaudeEventTranslator,
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			yield* this.consumeStreamLoopEffect(ctx, translator).pipe(
				Effect.catch((err) =>
					isClaudeResumeRefused(err) ||
					(ctx.resumeFallbackAllowed &&
						!ctx.queryInitialized &&
						isClaudeResumeFailure(err))
						? this.handleStreamFailureEffect(ctx, translator, err)
						: this.finishStreamOutputEffect(ctx, translator).pipe(
								Effect.matchEffect({
									onFailure: (limitError) =>
										this.handleStreamFailureEffect(ctx, translator, limitError),
									onSuccess: () =>
										this.handleStreamFailureEffect(ctx, translator, err),
								}),
							),
				),
				Effect.ensuring(
					this.finalizeStreamConsumerEffect(ctx).pipe(Effect.ignore),
				),
			);
		});
	}

	private consumeStreamLoopEffect(
		ctx: ClaudeSessionContext,
		translator: ClaudeEventTranslator,
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			const iterator = (ctx.query as AsyncIterable<unknown>)[
				Symbol.asyncIterator
			]();
			while (true) {
				if (ctx.stopped || !(yield* isCurrentSession(this.stateRef, ctx)))
					break;
				const next = yield* Effect.tryPromise({
					try: () => iterator.next(),
					catch: (cause) =>
						new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
				});
				if (next.done) break;
				if (ctx.stopped || !(yield* isCurrentSession(this.stateRef, ctx)))
					break;
				captureClaudeSdkMessage(ctx.sessionId, next.value);

				// A single message failing decode (SDK vocabulary drift) must not
				// kill the long-lived stream consumer — that turned one unknown
				// keepalive into "SDK stream ended without result" for the whole
				// session. Skip it; decodeProviderMessage already logged payload.
				const decodedMessage = yield* Effect.try({
					try: () => decodeProviderMessage(next.value),
					catch: (cause) =>
						cause instanceof ClaudeSDKDecodeError
							? cause
							: new ClaudeBoundaryError({
									operation: "decodeProviderMessage",
									cause,
								}),
				}).pipe(
					Effect.catch((cause) =>
						cause instanceof ClaudeSDKDecodeError
							? Effect.succeed(undefined)
							: Effect.fail(cause),
					),
				);
				if (decodedMessage === undefined) continue;
				if (
					"session_id" in decodedMessage &&
					typeof decodedMessage.session_id === "string"
				) {
					ctx.resumeSessionId = decodedMessage.session_id;
					this.deps.onNativeSessionId?.(
						ctx.sessionId,
						decodedMessage.session_id,
					);
				}
				if (
					decodedMessage.type === "result" &&
					decodedMessage.subtype !== "success" &&
					decodedMessage.errors.some((error) =>
						error.includes("Resume rejected by --resume-drops-turn:"),
					)
				)
					return yield* Effect.fail(
						new ClaudeResumeRefused({
							reason: "resume_drops_turn",
							message: decodedMessage.errors.join("\n"),
						}),
					);
				recordMainToolCalls(ctx, decodedMessage);
				yield* this.reportMainThreadIdleEffect(ctx, decodedMessage);
				if (
					yield* this.nativeCommandMessageEffect(
						ctx,
						translator,
						decodedMessage,
					)
				)
					continue;
				if (decodedMessage.type === "command_lifecycle") {
					yield* this.handleCommandLifecycleEffect(ctx, decodedMessage);
				}
				if (
					decodedMessage.type === "system" &&
					decodedMessage.subtype === "init"
				)
					ctx.queryInitialized = true;
				if (
					decodedMessage.type === "result" &&
					ctx.resumeFallbackAllowed &&
					!ctx.queryInitialized &&
					isClaudeResumeFailure(
						sdkResultToTurnResult(ctx, decodedMessage).error,
					)
				) {
					ctx.resumeSessionId = undefined;
					ctx.pendingSyntheticMessages = undefined;
					ctx.rebinding = true;
					ctx.turnInFlight = false;
					this.deps.onTurnStateChanged?.(ctx.sessionId, false);
					yield* settleUnacceptedResultEffect(
						this.stateRef,
						ctx,
						decodedMessage,
					);
					break;
				}
				yield* this.reportTaskRunEffect(ctx, decodedMessage);
				yield* decideClaudeMessageOwnershipEffect(
					ctx,
					{
						kind: "sdk",
						message: decodedMessage,
					},
					(decisions) =>
						this.applyClaudeOwnershipDecisionsEffect(
							ctx,
							translator,
							decisions,
							ctx.resumeSessionId ?? decodedMessage.session_id,
						),
				);
			}
			yield* this.finishStreamOutputEffect(ctx, translator);
			if (!ctx.stopped && ctx.turnInFlight && ctx.currentRunId)
				yield* this.handleStreamFailureEffect(
					ctx,
					translator,
					new Error("SDK stream ended without result"),
				);
		});
	}

	private applyClaudeOwnershipDecisionsEffect(
		ctx: ClaudeSessionContext,
		translator: ClaudeEventTranslator,
		decisions: readonly ClaudeOwnershipDecision[],
		parentClaudeSessionId = ctx.resumeSessionId,
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			let parentChildLink: Effect.Effect<void> | undefined;
			for (const decision of decisions) {
				if (decision.kind === "start-feed") {
					yield* startClaudeSubagentFeedEffect(
						this.deps,
						this.scope,
						ctx,
						decision,
						(decisions) =>
							this.applyClaudeOwnershipDecisionsEffect(
								ctx,
								translator,
								decisions,
							),
						parentClaudeSessionId,
					);
					continue;
				}
				if (decision.kind === "final-read") {
					yield* this.runSubagentFinalizationEffect(
						ctx,
						finalReadClaudeSubagentFeedEffect(
							this.deps,
							ctx,
							decision,
							(decisions) =>
								this.applyClaudeOwnershipDecisionsEffect(
									ctx,
									translator,
									decisions,
								),
						),
					);
					continue;
				}
				if (decision.kind !== "route" || decision.owner.kind !== "parent") {
					const childLink = yield* applyClaudeOwnershipDecisionEffect(
						(input) => this.ensureSubagentSessionEffect(ctx, input),
						ctx,
						decision,
						parentClaudeSessionId,
						{
							readTranscript: (childSessionId) =>
								this.readSubagentTranscriptEffect(ctx, childSessionId),
						},
					);
					if (childLink) parentChildLink = childLink;
					continue;
				}
				const message = decision.message;
				if (startsParentTurn(message)) {
					// 2.1 row 215: a wake starts where turnInFlight sets with no send's run.
					if (!ctx.turnInFlight && !ctx.currentRunId && !ctx.wakeTurn) {
						ctx.wakeTurn = true;
						yield* this.pushEvidenceEffect(ctx, "evidence.turn_started", {
							label: "",
							...(message.type === "system" &&
							message.subtype === "task_notification"
								? { wakeTask: taskRunKey(message) }
								: {}),
						});
					}
					ctx.turnInFlight = true;
					this.deps.onTurnStateChanged?.(ctx.sessionId, true);
				}
				let unacceptedResultInputs: ResolvedSendTurnInput[] = [];
				let terminalRunIds: string[] = [];
				let resultInput:
					| (Pick<
							ResolvedSendTurnInput,
							"inputId" | "runId" | "continuation"
					  > & {
							readonly eventSink: ClaudeSessionContext["eventSink"];
					  })
					| undefined;
				let endsCurrentRun = true;
				let deliverySource:
					| { sessionId: string; inputId: string; runId: string }
					| undefined;
				if (message.type === "result") {
					const pending = yield* pendingIntakes(this.stateRef, ctx.sessionId);
					unacceptedResultInputs = unacceptedResultInputIds(
						ctx,
						message,
						pending,
					)
						.map((id) => pending.get(id)?.unplaced)
						.filter(
							(input): input is ResolvedSendTurnInput =>
								input?.runId !== undefined,
						);
					ctx.turnCount++;
					const inputIds = message.user_message_uuids ?? [
						message.user_message_uuid ??
							(ctx.currentRunId
								? ctx.currentTurnId
								: (ctx.acceptedOutputOwner?.inputId ?? ctx.currentTurnId)),
					];
					// J6 (AMENDMENT-2026-11-16): the open run's result settles every steer
					// placed inside it. A named steer joins it before its terminal, a run
					// Stop asked to end included (J6.3): a retired run's session is disposed,
					// so no result of it arrives. An omitted steer starts its own run below.
					const openRunId = ctx.currentRunId;
					for (const [inputId, steer] of ctx.placedSteers ?? []) {
						if (!openRunId || !steer.runId || !inputIds.includes(inputId))
							continue;
						ctx.placedSteers?.delete(inputId);
						(ctx.messageRunIds ??= new Map()).set(inputId, openRunId);
						yield* steer.eventSink
							.push(
								claudeRuntimeEvent(
									"run.started",
									ctx.sessionId,
									{
										inputId,
										requestedRunId: steer.runId,
										...(steer.continuation
											? { userMessageId: steer.continuation.cutOffMessageId }
											: {}),
									},
									openRunId,
								),
							)
							.pipe(
								Effect.mapError(
									(cause) =>
										new ClaudeBoundaryError({ operation: "joinRun", cause }),
								),
							);
						yield* this.sinks.releaseSinkEffect(steer.eventSink);
					}
					const acceptedOwner = inputIds.flatMap((inputId) => {
						const runId = inputId && ctx.messageRunIds?.get(inputId);
						return runId ? [{ inputId, runId, eventSink: ctx.eventSink }] : [];
					});
					terminalRunIds = [
						...new Set([
							...unacceptedResultInputs.flatMap((input) =>
								input.runId ? [input.runId] : [],
							),
							...acceptedOwner.map(({ runId }) => runId),
						]),
					];
					endsCurrentRun =
						!ctx.currentRunId ||
						(unacceptedResultInputs.length === 0 &&
							acceptedOwner.length === 0) ||
						inputIds.includes(ctx.currentTurnId) ||
						acceptedOwner.some(({ runId }) => runId === ctx.currentRunId);
					if (!ctx.currentRunId || !endsCurrentRun)
						resultInput = unacceptedResultInputs[0] ?? acceptedOwner[0];
					const owner = ctx.acceptedOutputOwner;
					if (
						endsCurrentRun &&
						owner &&
						owner.runId === ctx.currentRunId &&
						owner.inputId === ctx.currentTurnId &&
						terminalRunIds.includes(owner.runId)
					)
						deliverySource = {
							sessionId: ctx.sessionId,
							inputId: owner.inputId,
							runId: owner.runId,
						};
					ctx.interruptRequested =
						ctx.interruptInputId !== undefined &&
						inputIds.includes(ctx.interruptInputId);
				} else if (
					message.type === "rate_limit_event" &&
					message.rate_limit_info?.status === "rejected" &&
					!ctx.turnInFlight &&
					!ctx.currentRunId &&
					ctx.acceptedOutputOwner &&
					ctx.acceptedOutputOwner.inputId === ctx.currentTurnId &&
					ctx.acceptedOutputOwner.userMessageId === ctx.currentUserMessageId &&
					ctx.eventSink &&
					!ctx.stopped &&
					!ctx.closedRunIds?.has(ctx.acceptedOutputOwner.runId) &&
					(yield* isCurrentSession(this.stateRef, ctx)) &&
					!(yield* isStreamEnded(this.stateRef, ctx.sessionId))
				) {
					deliverySource = {
						sessionId: ctx.sessionId,
						inputId: ctx.acceptedOutputOwner.inputId,
						runId: ctx.acceptedOutputOwner.runId,
					};
				}
				const delivery = Effect.gen({ self: this }, function* () {
					if (message.type === "result") {
						if (
							endsCurrentRun &&
							isInterruptedResult(message, ctx.interruptRequested)
						) {
							// An open tool ends with its Run, not a completion (ADR-0017 4).
							ctx.inFlightTools.clear();
							yield* this.cancelInteractionsEffect(
								ctx,
								"Turn interrupted",
								false,
							);
						}
						if (endsCurrentRun) ctx.turnInFlight = false;
					}
					const detachedResult =
						resultInput !== undefined &&
						(unacceptedResultInputs.length > 0 ||
							resultInput.inputId !==
								(ctx.acceptedOutputOwner?.inputId ?? ctx.currentTurnId));
					const translationContext: ClaudeSessionContext = resultInput
						? {
								...ctx,
								currentRunId: resultInput.runId,
								currentTurnId: resultInput.inputId,
								currentUserMessageId:
									resultInput.continuation?.cutOffMessageId ??
									(ctx.acceptedOutputOwner?.inputId === resultInput.inputId
										? ctx.acceptedOutputOwner.userMessageId
										: undefined) ??
									resultInput.inputId,
								eventSink: resultInput.eventSink,
								...(detachedResult
									? {
											lastAssistantUuid: undefined,
											activeAssistantMessageId: "",
											goalTracker: new ClaudeGoalTracker(ctx.sessionId),
											usageLimit: undefined,
											usageLimitReported: undefined,
											pendingSyntheticMessages: undefined,
										}
									: {}),
							}
						: ctx;
					const translatedMessages = yield* interceptClaudeUsageLimit(
						translationContext,
						message,
					);
					for (const translatedMessage of translatedMessages)
						yield* translatedMessage.type === "result" && detachedResult
							? translator.translateDetachedResult(
									translationContext,
									translatedMessage,
									terminalRunIds,
								)
							: translator.translate(
									translationContext,
									translatedMessage,
									terminalRunIds,
								);
					if (parentChildLink) {
						yield* parentChildLink;
						parentChildLink = undefined;
					}
					if (message.type === "result") {
						const translatedResult = translatedMessages.find(
							(message) => message.type === "result",
						);
						if (endsCurrentRun)
							this.deps.onTurnStateChanged?.(ctx.sessionId, false);
						// 8.3: a wake ended by its result carries that result's outcome.
						yield* this.endWakeEffect(
							ctx,
							resultEnding(message, ctx.interruptRequested),
						);
						yield* settleUnacceptedResultEffect(
							this.stateRef,
							ctx,
							translatedResult ?? message,
						);
						if (ctx.interruptRequested) {
							ctx.interruptInputId = undefined;
							ctx.stillQueued = undefined;
						}
						ctx.interruptRequested = false;
					}
				});
				if (deliverySource)
					yield* Effect.acquireUseRelease(
						Effect.sync(() => {
							if (!deliverySource) return;
							this.invalidateSourceDelivery(ctx);
							const finish = this.deps.onSourceDelivery?.(deliverySource);
							if (finish) this.sourceDeliveries.set(ctx, finish);
							return finish;
						}),
						() => delivery,
						(finish) =>
							Effect.sync(() => {
								if (finish && this.sourceDeliveries.get(ctx) === finish)
									this.sourceDeliveries.delete(ctx);
								finish?.();
							}),
					);
				else yield* delivery;
				// J6 (AMENDMENT-2026-11-16): the first steer the ended run's result
				// omitted is now the open run. Any others join it at its result.
				const [omitted] = ctx.placedSteers ?? [];
				if (
					message.type === "result" &&
					omitted &&
					!ctx.currentRunId &&
					!ctx.stopped
				) {
					const [inputId, steer] = omitted;
					ctx.placedSteers?.delete(inputId);
					yield* this.startInputRunEffect(ctx, inputId, steer);
					yield* this.sinks.releaseSinkEffect(steer.eventSink);
				}
			}
		});
	}

	private finishStreamOutputEffect(
		ctx: ClaudeSessionContext,
		translator: ClaudeEventTranslator,
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen(function* () {
			yield* emitClaudeUsageLimit(ctx);
			const pending = ctx.pendingSyntheticMessages;
			ctx.pendingSyntheticMessages = undefined;
			// Ordinary SDK command output is still history if its stream ends
			// without a result; only classified limit replies are discarded.
			if (pending && !ctx.usageLimit)
				for (const message of pending)
					yield* translator.translate(ctx, message);
		});
	}

	/**
	 * `started` places a held input's message before any of its output;
	 * `cancelled` before `started` resolves the input cancelled. After `started`
	 * it finds no intake (`started` took it) and ends nothing: the input's own
	 * result ends its Run (CONTRACT.md 3101-3102). `queued` and `completed`
	 * carry nothing a result does not.
	 */
	private handleCommandLifecycleEffect(
		ctx: ClaudeSessionContext,
		message: ClaudeSDKCommandLifecycleMessage,
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			const pending = (yield* pendingIntakes(this.stateRef, ctx.sessionId)).get(
				message.command_uuid,
			);
			if (message.state === "cancelled") {
				yield* ctx.promptQueue.recall(message.command_uuid);
				if (pending?.unplaced?.runId)
					yield* pending.unplaced.eventSink
						.push(
							claudeRuntimeEvent(
								"turn.interrupted",
								ctx.sessionId,
								{ messageId: "" },
								pending.unplaced.runId,
							),
						)
						.pipe(
							Effect.mapError(
								(cause) =>
									new ClaudeBoundaryError({ operation: "cancelIntake", cause }),
							),
						);
				if (pending && ctx.currentTurnId === message.command_uuid) {
					ctx.turnInFlight = false;
					this.deps.onTurnStateChanged?.(ctx.sessionId, false);
				}
				yield* cancelIntakeEffect(
					this.stateRef,
					ctx.sessionId,
					message.command_uuid,
				);
				return;
			}
			if (message.state !== "started") return;
			const unplaced = pending?.unplaced;
			if (!unplaced || ctx.stopped) return;
			yield* ctx.promptQueue.recall(message.command_uuid);
			// Stop keeps this query alive for tasks/steers, but closes its run to
			// new members, including when the daemon has retired it at the bound.
			if (ctx.currentRunId && ctx.closedRunIds?.has(ctx.currentRunId))
				ctx.currentRunId = undefined;
			if (ctx.currentRunId && unplaced.runId) {
				// J6 (AMENDMENT-2026-11-16): a start inside the open run only places
				// the steer. It joins that run when the run's result names it.
				this.sinks.retainSink(unplaced.eventSink);
				(ctx.placedSteers ??= new Map()).set(message.command_uuid, unplaced);
				yield* this.placeUserMessageEffect(unplaced);
			} else
				yield* this.startInputRunEffect(ctx, message.command_uuid, unplaced);
			if (ctx.stopped) return;
			yield* acceptIntakeEffect(
				this.stateRef,
				ctx.sessionId,
				message.command_uuid,
			);
			// Stop reached this input while it waited in the CLI's queue behind another
			// turn, so that interrupt ended the other turn. Interrupt it now that it runs
			// (CONTRACT.md 1758); its interrupted result clears the mark.
			if (ctx.interruptInputId === message.command_uuid)
				yield* this.interruptQueryEffect(ctx);
		}).pipe(
			Effect.uninterruptible,
			(ctx.messageOwnershipPermit ??= Semaphore.makeUnsafe(1)).withPermits(1),
		);
	}

	/**
	 * Makes a started input the current turn, on its own sink and run, in flight
	 * even when the turn before it already ended.
	 */
	private startInputRunEffect(
		ctx: ClaudeSessionContext,
		inputId: string,
		input: ResolvedSendTurnInput,
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			if (ctx.currentTurnId !== inputId) ctx.currentTurnStartedAt = Date.now();
			ctx.currentTurnId = inputId;
			ctx.currentUserMessageId = input.continuation?.cutOffMessageId ?? inputId;
			ctx.currentRunId ??= input.runId;
			if (ctx.currentRunId) {
				(ctx.messageRunIds ??= new Map()).set(inputId, ctx.currentRunId);
				ctx.acceptedOutputOwner = {
					inputId,
					runId: ctx.currentRunId,
					userMessageId: ctx.currentUserMessageId,
				};
			}
			ctx.turnInFlight = true;
			this.deps.onTurnStateChanged?.(ctx.sessionId, true);
			if (input.eventSink !== ctx.eventSink) {
				const priorSink = ctx.eventSink;
				this.sinks.retainSink(input.eventSink);
				ctx.eventSink = input.eventSink;
				yield* this.sinks.releaseSinkEffect(priorSink);
			}
			yield* this.placeUserMessageEffect(input);
			if (ctx.stopped) return;
			if (ctx.currentRunId && input.runId) {
				yield* ctx.eventSink
					.push(
						claudeRuntimeEvent(
							"run.started",
							ctx.sessionId,
							{
								inputId,
								requestedRunId: input.runId,
								...(input.continuation
									? { userMessageId: input.continuation.cutOffMessageId }
									: {}),
							},
							ctx.currentRunId,
						),
					)
					.pipe(
						Effect.mapError(
							(cause) =>
								new ClaudeBoundaryError({ operation: "startRun", cause }),
						),
					);
				if (ctx.pendingRunModel?.inputId === inputId) {
					yield* ctx.eventSink
						.push(
							claudeRuntimeEvent(
								"turn.model_resolved",
								ctx.sessionId,
								ctx.pendingRunModel.model,
								ctx.currentRunId,
							),
						)
						.pipe(
							Effect.mapError(
								(cause) =>
									new ClaudeBoundaryError({
										operation: "reportRunModel",
										cause,
									}),
							),
						);
				}
				ctx.pendingRunModel = undefined;
			}
			// Admission may have joined the prior turn before its result wrote idle.
			// The SDK start places this input and makes its local work busy too.
			yield* ctx.eventSink
				.push(
					claudeRuntimeEvent(
						"session.status",
						ctx.sessionId,
						{
							sessionId: ctx.sessionId,
							status: "busy",
						},
						ctx.currentRunId,
					),
				)
				.pipe(
					Effect.mapError(
						(cause) =>
							new ClaudeBoundaryError({ operation: "startTurn", cause }),
					),
				);
		});
	}

	private runSubagentFinalizationEffect(
		ctx: ClaudeSessionContext,
		finalization: Effect.Effect<void, ClaudeAdapterError>,
	): Effect.Effect<void> {
		const key: ClaudeSubagentFinalizationFiberKey = {
			id: randomUUID(),
			sessionId: ctx.sessionId,
			turnId: ctx.currentTurnId ?? "unknown",
		};
		const sink = ctx.eventSink;
		this.sinks.retainSink(sink);
		return FiberMap.run(
			this.subagentFinalizationFibers,
			key,
			finalization.pipe(
				Effect.interruptible,
				Effect.catch((err) =>
					Effect.sync(() =>
						log.warn(
							`Claude subagent finalization failed for ${ctx.sessionId}: ${err instanceof Error ? err.message : err}`,
						),
					),
				),
				Effect.ensuring(this.sinks.releaseSinkEffect(sink)),
			),
		).pipe(
			Effect.tap((fiber) =>
				Effect.sync(() => {
					// Effect observers run in reverse registration order. Report after
					// FiberMap's observer has removed the completed finalizer.
					const complete = this.deps.onSubagentFinalizationComplete;
					if (complete) fiber.addObserver(() => queueMicrotask(complete));
				}),
			),
			Effect.asVoid,
		);
	}

	private endMessageOwnershipEffect(
		ctx: ClaudeSessionContext,
	): Effect.Effect<void> {
		return Effect.suspend(() => {
			// Stop and the stream finalizer can both end the same query.
			if (ctx.rebinding || this.endingOwnership.has(ctx)) return Effect.void;
			this.endingOwnership.add(ctx);
			if (this.controllers.get(ctx.sessionId) === ctx.controller)
				this.controllers.delete(ctx.sessionId);
			return this.runSubagentFinalizationEffect(
				ctx,
				endClaudeMessageOwnershipEffect(this.deps, ctx),
			);
		});
	}

	private handleStreamFailureEffect(
		ctx: ClaudeSessionContext,
		translator: ClaudeEventTranslator,
		err: unknown,
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			if (ctx.stopped || !(yield* isCurrentSession(this.stateRef, ctx))) return;
			// Clear stale resume cursor so next turn starts a fresh SDK session
			const errMsg = err instanceof Error ? err.message : String(err);
			if (
				ctx.resumeSessionId &&
				(!ctx.queryInitialized || isClaudeResumeRefused(err)) &&
				isClaudeResumeFailure(err)
			) {
				ctx.resumeSessionId = undefined;
				log.warn(
					`Session ${ctx.sessionId}: stale resume cursor cleared after: ${errMsg}`,
				);
				if (ctx.resumeFallbackAllowed || isClaudeResumeRefused(err)) {
					// Native resume fallback replaces an unopened query, not its
					// session controller or already observed goal/message facts.
					ctx.rebinding = true;
					ctx.turnInFlight = false;
					this.deps.onTurnStateChanged?.(ctx.sessionId, false);
					return yield* resolveIntakeErrorEffect(this.stateRef, ctx, err);
				}
			}

			const pending = (yield* pendingIntakes(this.stateRef, ctx.sessionId)).get(
				ctx.currentTurnId ?? "",
			);
			yield* translator
				.translateError(ctx, err, ctx.currentRunId ?? pending?.unplaced?.runId)
				.pipe(
					Effect.catch((translateErr) =>
						Effect.sync(() => {
							if (ctx.currentTurnId)
								this.deps.onAbandonedRun?.(ctx.currentTurnId);
							log.warn(
								`translateError failed for session ${ctx.sessionId}: ${translateErr instanceof Error ? translateErr.message : translateErr}`,
							);
						}),
					),
				);
			yield* resolveIntakeErrorEffect(this.stateRef, ctx, err);
			yield* settlePendingIntakesEffect(this.stateRef, ctx.sessionId, errMsg);
		});
	}

	private finalizeStreamConsumerEffect(
		ctx: ClaudeSessionContext,
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			if (!ctx.stopped && (yield* isCurrentSession(this.stateRef, ctx))) {
				const current = yield* getSession(this.stateRef, ctx.sessionId);
				if (current === ctx) {
					yield* markStreamEnded(this.stateRef, ctx.sessionId);
					yield* settlePendingIntakesEffect(
						this.stateRef,
						ctx.sessionId,
						"SDK stream ended without result",
					);
				}
			}
		}).pipe(
			// Once this stream ends, its background tasks can never report
			// completion, even after an interrupt: the next turn starts a new
			// query. A newer query that already replaced this one went through
			// removeSession, which cleared it; don't wipe the newer query's tasks.
			Effect.ensuring(
				Effect.gen({ self: this }, function* () {
					const current = yield* getSession(this.stateRef, ctx.sessionId);
					if (current === undefined || current === ctx) {
						ctx.turnInFlight = false;
						yield* this.reportStreamEndIdleEffect(ctx);
						yield* this.recordBackgroundTaskEffect(
							{ sessionId: ctx.sessionId, kind: "session-ended" },
							ctx,
						);
					}
					yield* this.endMessageOwnershipEffect(ctx);
					const active = yield* getSession(this.stateRef, ctx.sessionId);
					if (active === undefined || active === ctx)
						this.deps.onTurnStateChanged?.(ctx.sessionId, false);
					// A failed wake stream's endTurn clears the flag first; its end reports here.
					yield* this.endWakeEffect(ctx);
				}),
			),
		);
	}

	/**
	 * 8.5, D61: a native command's receipts, synthetic reply and zero-turn result belong to
	 * the command, not to a Run. True when the message was the command's and is consumed.
	 */
	private nativeCommandMessageEffect(
		ctx: ClaudeSessionContext,
		translator: ClaudeEventTranslator,
		message: SDKMessage,
	): Effect.Effect<boolean, EventSinkError> {
		return Effect.gen({ self: this }, function* () {
			const ids = ctx.nativeCommandIds;
			if (!ids?.size) return false;
			if (message.type === "command_lifecycle") {
				if (!ids.has(message.command_uuid)) return false;
				if (message.state === "cancelled") ids.delete(message.command_uuid);
				if (message.state === "started")
					ctx.nativeStarted = message.command_uuid;
				yield* this.pushCommandReceiptEffect(
					ctx,
					message.command_uuid,
					message.state,
				);
				return true;
			}
			// A local command's synthetic reply, held until its result names the input it answers.
			if (isNativeReply(ctx, message)) {
				const goalSet = goalSetInput(ctx, message);
				if (goalSet) yield* translator.observeGoal(ctx, message, goalSet);
				else ctx.nativeReply = message;
				return true;
			}
			if (message.type !== "result") return false;
			const reply = ctx.nativeReply;
			ctx.nativeReply = undefined;
			ctx.nativeStarted = undefined;
			const answered = (
				message.user_message_uuids ?? [message.user_message_uuid]
			).filter((id) => id !== undefined);
			if (answered.length === 0 || !answered.every((id) => ids.has(id))) {
				// A /goal typed in chat: its reply still moves the goal, but answers no action.
				if (reply) yield* translator.observeGoal(ctx, reply);
				return false;
			}
			// 8.6: the reply confirms the action whose input UUID its result names.
			if (reply) yield* translator.observeGoal(ctx, reply, answered.at(-1));
			for (const id of answered) {
				ids.delete(id);
				this.answeredNativeCommands.add(id);
				yield* this.pushCommandReceiptEffect(ctx, id, "completed");
			}
			// A command whose turn ran as a wake (a goal set) ends that wake as usual.
			return !ctx.wakeTurn;
		});
	}

	private pushCommandReceiptEffect(
		ctx: ClaudeSessionContext,
		commandId: string,
		state: ProviderRuntimeEventPayloadMap["evidence.command_receipt"]["state"],
	): Effect.Effect<void> {
		return ctx.eventSink
			? ctx.eventSink
					.push(
						claudeRuntimeEvent("evidence.command_receipt", ctx.sessionId, {
							label: "",
							commandId,
							state,
						}),
					)
					.pipe(Effect.ignore)
			: Effect.void;
	}

	private pushEvidenceEffect<
		K extends
			| "evidence.turn_started"
			| "evidence.turn_ended"
			| "evidence.main_thread_idle"
			| "evidence.task_event",
	>(
		ctx: ClaudeSessionContext,
		type: K,
		data: ProviderRuntimeEventPayloadMap[K],
	): Effect.Effect<void> {
		return ctx.eventSink
			? ctx.eventSink
					.push(claudeRuntimeEvent(type, ctx.sessionId, data))
					.pipe(Effect.ignore)
			: Effect.void;
	}

	/** 8.3: a task frame is its Task Run's evidence, so it skips the ownership hold. */
	private reportTaskRunEffect(
		ctx: ClaudeSessionContext,
		message: SDKMessage,
	): Effect.Effect<void> {
		const taskRun = claudeTaskRunEvidence(message, ctx.mainToolCalls);
		return taskRun
			? this.pushEvidenceEffect(ctx, "evidence.task_event", taskRun)
			: Effect.void;
	}

	/**
	 * 8.3 (hyx7k.15): the result of a turn is the main thread idle, whichever input or wake it ran
	 * for, and says alone whether a Stop ended it. A local command's result ran no turn.
	 */
	private reportMainThreadIdleEffect(
		ctx: ClaudeSessionContext,
		message: SDKMessage,
	): Effect.Effect<void> {
		return message.type === "result" && message.num_turns > 0
			? this.pushEvidenceEffect(ctx, "evidence.main_thread_idle", {
					label: "",
					interrupted: isInterruptedResult(message),
				})
			: Effect.void;
	}

	/** Until a query's end is its own fact (hyx7k.8), nothing waits in one that ended. */
	private reportStreamEndIdleEffect(
		ctx: ClaudeSessionContext,
	): Effect.Effect<void> {
		return this.pushEvidenceEffect(ctx, "evidence.main_thread_idle", {
			label: "",
			interrupted: ctx.stopped || ctx.interruptInputId !== undefined,
		});
	}

	/** 2.1 row 215: a wake's turn_ended, at the first clear of the turnInFlight its turn_started set. */
	private endWakeEffect(
		ctx: ClaudeSessionContext,
		result?: ProviderRuntimeEventPayloadMap["evidence.turn_ended"]["result"],
	): Effect.Effect<void> {
		if (!ctx.wakeTurn || ctx.turnInFlight) return Effect.void;
		ctx.wakeTurn = false;
		return this.pushEvidenceEffect(ctx, "evidence.turn_ended", {
			label: "",
			...(result ? { result } : {}),
		});
	}

	interruptTurnEffect(
		sessionId: string,
		runIds?: readonly string[],
		requestedAt?: number,
	): Effect.Effect<void, ProviderInstanceFailure> {
		const attributes = { providerId: this.providerId, sessionId };
		return this.mapProviderFailure(
			"interruptTurn",
			this.interruptSessionEffect(sessionId, runIds, requestedAt).pipe(
				Effect.annotateLogs(attributes),
				Effect.withSpan("claude.interrupt", { attributes }),
			),
		);
	}

	/**
	 * With `runIds` (a Stop's cohort, 4.6), a send's turn or unplaced input is
	 * interrupted only when its run is named, never by a reusable input id.
	 */
	private interruptSessionEffect(
		sessionId: string,
		runIds?: readonly string[],
		requestedAt?: number,
	): Effect.Effect<void, ClaudeAdapterError> {
		const bound = runIds !== undefined;
		const named = (runId: string | undefined) =>
			runId !== undefined && runIds?.includes(runId) === true;
		return Effect.gen({ self: this }, function* () {
			if (!bound) {
				yield* FiberMap.remove(this.shutdownFibers, sessionId);
				yield* this.warmedQueries.discardEffect(sessionId);
				const setup = yield* getSetupLock(this.stateRef, sessionId);
				if (setup) yield* Deferred.await(setup).pipe(Effect.ignore);
			}
			const ctx = yield* getSession(this.stateRef, sessionId);
			const interrupt = Effect.gen({ self: this }, function* () {
				const awaitingUser =
					(ctx?.approvalResolvers.size ?? 0) > 0 ||
					(ctx?.questionResolvers.size ?? 0) > 0;
				// Recover lost input identity only for interactions present at Stop.
				// A delayed idle Stop must leave a later turn's questions alone.
				const recoverBlocked =
					ctx &&
					requestedAt !== undefined &&
					[
						...ctx.approvalResolvers.values(),
						...ctx.questionResolvers.values(),
					].some((pending) => pending.registeredAt <= requestedAt);
				if (ctx && bound && runIds.length === 0 && !recoverBlocked) {
					const foreground =
						(ctx.turnInFlight && ctx.currentRunId !== undefined) ||
						(yield* pendingIntakes(this.stateRef, sessionId)).size > 0;
					if (foreground || !(yield* isCurrentSession(this.stateRef, ctx)))
						return Effect.void;
					if (!ctx.turnInFlight && (ctx.liveBackgroundTaskCount ?? 0) > 0)
						return Effect.void;
					// Stop captured no foreground run. Notification activity can still
					// hold the query, but cannot reopen its completed durable owner.
					const runId = ctx.acceptedOutputOwner?.runId;
					const sink = ctx.eventSink;
					this.sinks.retainSink(sink);
					yield* this.disposeSessionEffect(ctx, "Stopped by the user").pipe(
						Effect.andThen(() =>
							sink
								? sink
										.push(
											claudeRuntimeEvent(
												"session.status",
												ctx.sessionId,
												{ sessionId: ctx.sessionId, status: "idle" },
												runId,
											),
										)
										.pipe(
											Effect.mapError(
												(cause) =>
													new ClaudeBoundaryError({
														operation: "stop notification turn",
														cause,
													}),
											),
										)
								: Effect.void,
						),
						Effect.ensuring(this.sinks.releaseSinkEffect(sink)),
					);
					return Effect.void;
				}
				// A queued lifecycle start can change the active admission while Stop
				// waits for message ownership. Select its candidate under that permit.
				const boundTurnId = bound ? ctx?.currentTurnId : undefined;
				// Before the SDK starts it, a send's run is its waiter's.
				const boundRunNamed = named(
					ctx?.currentRunId ??
						(boundTurnId
							? (ctx?.messageRunIds?.get(boundTurnId) ??
								(yield* pendingIntakes(this.stateRef, sessionId)).get(
									boundTurnId,
								)?.unplaced?.runId)
							: undefined),
				);
				if (bound && !ctx) {
					// Stop setup too: it may still be placing the user message and
					// otherwise create a cold query after the warm query is discarded.
					const waiters = yield* pendingIntakes(this.stateRef, sessionId);
					if (![...waiters.values()].some((w) => named(w.unplaced?.runId)))
						return Effect.void;
					const setupLock = yield* getSetupLock(this.stateRef, sessionId);
					if (
						!setupLock ||
						!(yield* Deferred.fail(
							setupLock,
							new ClaudeRuntimeError({
								code: "interrupted",
								message: "Turn interrupted",
							}),
						))
					) {
						if (yield* getSession(this.stateRef, sessionId))
							yield* this.interruptSessionEffect(
								sessionId,
								runIds,
								requestedAt,
							);
						return Effect.void;
					}
				} else if (
					ctx &&
					bound &&
					((!recoverBlocked && !boundRunNamed) ||
						!(yield* isCurrentSession(this.stateRef, ctx)))
				)
					return Effect.void;
				if (
					ctx &&
					bound &&
					recoverBlocked &&
					!boundRunNamed &&
					ctx.turnInFlight &&
					requestedAt !== undefined &&
					ctx.currentTurnStartedAt !== undefined &&
					ctx.currentTurnStartedAt > requestedAt
				) {
					// Recover the old waits without interrupting a later admission.
					// Each callback's request cleanup also settles its daemon-side card.
					for (const [id, pending] of ctx.approvalResolvers) {
						if (pending.registeredAt <= requestedAt) {
							ctx.approvalResolvers.delete(id);
							yield* pending.resolve("reject").pipe(Effect.ignore);
						}
					}
					for (const [id, pending] of ctx.questionResolvers) {
						if (pending.registeredAt <= requestedAt) {
							ctx.questionResolvers.delete(id);
							yield* pending
								.reject(new Error("Turn interrupted"))
								.pipe(Effect.ignore);
						}
					}
					return Effect.void;
				}
				if (bound) {
					yield* FiberMap.remove(this.shutdownFibers, sessionId);
					yield* this.warmedQueries.discardEffect(sessionId);
				}
				if (!ctx) return Effect.void;
				// Revalidate the captured input after asynchronous owner cleanup. Never
				// resolve a replacement query from the session id for a delayed Stop.
				if (
					bound &&
					(!(yield* isCurrentSession(this.stateRef, ctx)) ||
						ctx.currentTurnId !== boundTurnId)
				)
					return Effect.void;

				// The SDK terminal owns settlement, even when interrupt() acknowledges
				// without ending the turn. Keep its stream and prompt queue alive.
				const waiters = yield* pendingIntakes(this.stateRef, sessionId);
				if (!ctx.stopped) {
					// A delayed Cancel can arrive after the result while tasks or a steer
					// keep the query alive. It must not interrupt an idle query or the next input.
					const inputId = ctx.currentTurnId;
					if (!ctx.turnInFlight) {
						if (
							bound &&
							[...waiters.values()].some((w) => !named(w.unplaced?.runId))
						)
							return Effect.void;
						if ((ctx.liveBackgroundTaskCount ?? 0) > 0) return Effect.void;
						// Notification activity may remain after the foreground terminal.
						// Dispose it without emitting another terminal for that turn.
						yield* this.disposeSessionEffect(ctx, "Stopped by the user");
						return Effect.void;
					}
					if (!inputId || ctx.interruptInputId === inputId) return Effect.void;
					const unplaced = waiters.get(inputId)?.unplaced;
					if (unplaced && (yield* ctx.promptQueue.recall(inputId))) {
						// This input never reached the SDK, so local cancellation is final.
						yield* unplaced.eventSink.push(
							claudeRuntimeEvent(
								"turn.interrupted",
								sessionId,
								{ messageId: "" },
								unplaced.runId,
							),
						);
						ctx.turnInFlight = false;
						this.deps.onTurnStateChanged?.(sessionId, false);
						yield* cancelIntakeEffect(this.stateRef, sessionId, inputId);
						return Effect.void;
					}
					log.info(`Interrupting running turn for session ${sessionId}`);
					ctx.interruptInputId = inputId;
					const closed = (ctx.closedRunIds ??= new Set());
					// A late rejection can follow durable bound retirement. Membership
					// stays closed; rejection still leaves the durable run untouched.
					for (const id of [
						ctx.currentRunId,
						...(runIds ?? [
							ctx.messageRunIds?.get(inputId) ??
								waiters.get(inputId)?.unplaced?.runId,
						]),
					])
						if (id) closed.add(id);
					const acknowledged = yield* this.interruptQueryEffect(ctx).pipe(
						Effect.tapError(() =>
							Effect.sync(() => {
								if (ctx.interruptInputId === inputId)
									ctx.interruptInputId = undefined;
							}),
						),
					);
					// canUseTool may prevent the SDK from acknowledging interrupt. Release
					// its wait under this ownership permit before awaiting that acknowledgement.
					if (awaitingUser)
						yield* this.cancelInteractionsEffect(
							ctx,
							"Turn interrupted",
							false,
						);
					// Otherwise only an accepted interrupt may reject interactions. Keep this
					// on the stream's permit so a pending steer cannot lose its approvals.
					// A bound Stop awaits acceptance after releasing that permit, so the
					// acknowledgement holds no admission and a rejection still fails the Stop.
					// Native completion also releases the runner's command ownership.
					// Dropping only the daemon waiter would leave this command active
					// forever when the SDK never acknowledges an obsolete interrupt.
					return Effect.raceFirst(
						acknowledged.pipe(Effect.as(true)),
						Effect.repeat(
							Effect.sync(
								() => ctx.interruptInputId === inputId && !ctx.stopped,
							),
							{
								while: (running) => running,
								schedule: Schedule.spaced("100 millis"),
							},
						).pipe(Effect.as(false)),
					).pipe(
						Effect.flatMap((accepted) =>
							accepted && !awaitingUser
								? (ctx.messageOwnershipPermit ??=
										Semaphore.makeUnsafe(1)).withPermits(1)(
										Effect.gen({ self: this }, function* () {
											if (
												ctx.currentTurnId === inputId &&
												ctx.turnInFlight &&
												ctx.interruptInputId === inputId
											)
												yield* this.cancelInteractionsEffect(
													ctx,
													"Turn interrupted",
													false,
												);
										}),
									)
								: Effect.void,
						),
					);
				}

				return Effect.void;
			});
			// Lifecycle starts and send admission change currentTurnId on this permit.
			// Keep a bound Stop's identity check and query command in the same turn.
			const acknowledged = yield* ctx && bound
				? (ctx.messageOwnershipPermit ??= Semaphore.makeUnsafe(1)).withPermits(
						1,
					)(interrupt)
				: interrupt;
			yield* acknowledged;
		});
	}

	/**
	 * Issues the interrupt to this query; the result awaits its acknowledgement.
	 * J6 (AMENDMENT-2026-11-16): the receipt's `still_queued` inputs will still
	 * run, so the interrupted result does not end them. The SDK writes the receipt
	 * before that result, and its callback records it before the stream reads on.
	 */
	private interruptQueryEffect(
		ctx: ClaudeSessionContext,
	): Effect.Effect<
		Effect.Effect<void, ClaudeAdapterError>,
		ClaudeAdapterError
	> {
		return Effect.gen({ self: this }, function* () {
			const inputId = ctx.currentTurnId;
			const acknowledgement = yield* Effect.try({
				try: () => {
					const pending = ctx.query.interrupt();
					// close() rejects an unanswered interrupt, and callers may fork or drop
					// the acknowledgement. Unobserved, that rejection kills the runner.
					pending.then(
						(receipt) => {
							if (ctx.interruptInputId === inputId)
								ctx.stillQueued = new Set(receipt?.still_queued);
						},
						() => {},
					);
					return pending;
				},
				catch: (cause) =>
					new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
			});
			return Effect.tryPromise({
				try: () => acknowledgement,
				catch: (cause) =>
					new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
			}).pipe(
				Effect.tapError(() =>
					Effect.sync(() => {
						if (ctx.interruptInputId === inputId)
							ctx.interruptInputId = undefined;
					}),
				),
			);
		});
	}

	/** Denies open approvals and rejects open questions. */
	private cancelInteractionsEffect(
		ctx: ClaudeSessionContext,
		reason: string,
		recoverQuestions: boolean,
	): Effect.Effect<void> {
		return Effect.gen(function* () {
			for (const pending of ctx.approvalResolvers.values()) {
				yield* pending.resolve("reject").pipe(Effect.ignore);
			}
			ctx.approvalResolvers.clear();

			// Rejecting would record a denial in the transcript; recoverable
			// questions must stay open for the next runner to answer.
			if (!recoverQuestions) {
				for (const pending of ctx.questionResolvers.values()) {
					yield* pending.reject(new Error(reason)).pipe(Effect.ignore);
				}
			}
			ctx.questionResolvers.clear();

			if (ctx.eventSink?.cancelSessionInteractions) {
				yield* Effect.try({
					try: () =>
						ctx.eventSink?.cancelSessionInteractions?.(reason, {
							recoverQuestions,
						}),
					catch: (cause) =>
						new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
				}).pipe(
					Effect.flatMap((cancelEffect) => cancelEffect ?? Effect.void),
					Effect.ignore,
				);
			}
		});
	}

	/**
	 * Session disposal forgets open tools, which end with their Run, denies
	 * pending approvals, closes the prompt queue and interrupts the SDK query.
	 * Terminal state
	 * belongs to the SDK stream or the confirmed process-exit path.
	 */
	private cleanupSessionEffect(
		ctx: ClaudeSessionContext,
		reason: string,
		recoverQuestions: boolean,
		interruptQuery = true,
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			if (ctx.stopped) return;
			ctx.stopped = true;

			ctx.inFlightTools.clear();

			yield* this.cancelInteractionsEffect(ctx, reason, recoverQuestions);

			ctx.turnInFlight = false;
			ctx.currentRunId = undefined;
			this.deps.onTurnStateChanged?.(ctx.sessionId, false);
			yield* this.endWakeEffect(ctx);

			yield* ctx.promptQueue.close().pipe(Effect.ignore);

			// Disposal closes this query next. Do not let an unanswered interrupt
			// prevent that close; interruptQueryEffect already observes rejection.
			if (interruptQuery)
				yield* this.interruptQueryEffect(ctx).pipe(Effect.ignore);
			yield* this.endMessageOwnershipEffect(ctx);
		});
	}

	resolvePermissionEffect(
		sessionId: string,
		requestId: string,
		decision: PermissionDecision,
	): Effect.Effect<void, ProviderInstanceFailure> {
		return this.mapProviderFailure(
			"resolvePermission",
			Effect.gen({ self: this }, function* () {
				const ctx = yield* getSession(this.stateRef, sessionId);
				if (!ctx) return;

				yield* this.permissionBridge.resolvePermission(
					ctx,
					requestId,
					decision,
				);
			}),
		);
	}

	resolveQuestionEffect(
		sessionId: string,
		requestId: string,
		answers: Record<string, unknown>,
	): Effect.Effect<void, ProviderInstanceFailure> {
		return this.mapProviderFailure(
			"resolveQuestion",
			Effect.gen({ self: this }, function* () {
				const ctx = yield* getSession(this.stateRef, sessionId);
				if (!ctx) return;

				const pending = ctx.questionResolvers.get(requestId);
				if (pending) {
					yield* pending.resolve(answers);
					ctx.questionResolvers.delete(requestId);
				}
			}),
		);
	}

	/**
	 * Terminal disposal of a single session: cleanup + reject pending turn
	 * deferreds + close the SDK query + remove from the session map. Shared
	 * by endSessionEffect() and shutdown(); interruptTurnEffect() still uses cleanupSession
	 * alone because interrupt is resumable.
	 */
	private disposeSessionEffect(
		ctx: ClaudeSessionContext,
		reason: string,
		interruptQuery = true,
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			// Explicit disposal ends the controller even after a resumable query
			// failure left its context waiting for the next send.
			ctx.rebinding = false;
			yield* this.cleanupSessionEffect(ctx, reason, true, interruptQuery);

			// Terminal close of the SDK query (vs interrupt(), which is resumable).
			yield* Effect.try({
				try: () => ctx.query.close(),
				catch: (cause) =>
					new ClaudeBoundaryError({ operation: "Claude SDK", cause }),
			}).pipe(Effect.ignore);

			yield* settlePendingIntakesEffect(this.stateRef, ctx.sessionId, reason);
			yield* FiberMap.remove(this.streamFibers, ctx.sessionId);
			yield* this.removeSessionEffect(ctx.sessionId);
		});
	}

	endSessionEffect(
		sessionId: string,
		retireRunIds?: readonly string[],
	): Effect.Effect<void, ProviderInstanceFailure> {
		return this.mapProviderFailure(
			"endSession",
			this.endSessionLocalEffect(sessionId, retireRunIds),
		);
	}

	private endSessionLocalEffect(
		sessionId: string,
		retireRunIds?: readonly string[],
	): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			yield* FiberMap.remove(this.shutdownFibers, sessionId);
			yield* this.warmedQueries.discardEffect(sessionId);
			const ctx = yield* getSession(this.stateRef, sessionId);
			if (!ctx) {
				// Query creation can fail after a rebind has detached the old one.
				this.controllers.delete(sessionId);
				return;
			}
			log.info(`Ending Claude session: ${sessionId}`);
			const dispose = Effect.gen({ self: this }, function* () {
				// A retained steer can start while End crosses the runner socket.
				// Check on the same permit as SDK terminals and lifecycle starts.
				if (
					retireRunIds &&
					(!ctx.turnInFlight ||
						(ctx.currentRunId && !retireRunIds.includes(ctx.currentRunId)))
				)
					return yield* new ClaudeBoundaryError({
						operation: "end-session",
						cause: {
							code: "stop_cohort_ended",
							message: "The captured Stop cohort has ended",
						},
					});
				yield* this.disposeSessionEffect(ctx, "Session ended (reload)");
			});
			yield* retireRunIds
				? (ctx.messageOwnershipPermit ??= Semaphore.makeUnsafe(1)).withPermits(
						1,
					)(dispose)
				: dispose;
		});
	}

	shutdownEffect(): Effect.Effect<void, ProviderInstanceFailure> {
		const attributes = { providerId: this.providerId };
		return this.mapProviderFailure(
			"shutdown",
			this.shutdownLocalEffect().pipe(
				Effect.annotateLogs(attributes),
				Effect.withSpan("claude.shutdown", { attributes }),
			),
		);
	}

	shutdownLocalEffect(): Effect.Effect<void, ClaudeAdapterError> {
		return Effect.gen({ self: this }, function* () {
			yield* this.warmedQueries.clearEffect();
			yield* FiberMap.clear(this.shutdownFibers);
			log.info("ClaudeProviderRuntime shutting down");
			const interruptedQueries = new Set<ClaudeSessionContext>();
			// Give native terminals one bounded drain before disposal stops their
			// streams. An interrupt acknowledgement alone never settles a run.
			yield* Effect.gen({ self: this }, function* () {
				const starting = yield* getState(this.stateRef);
				for (const setup of HashMap.values(starting.setupLocks))
					yield* Deferred.await(setup).pipe(Effect.ignore);
				const state = yield* getState(this.stateRef);
				for (const ctx of HashMap.values(state.sessions)) {
					// Result translation holds this permit until its terminal is
					// persisted, beyond the early turnInFlight=false update.
					const inputId = yield* (ctx.messageOwnershipPermit ??=
						Semaphore.makeUnsafe(1)).withPermits(1)(
						Effect.gen({ self: this }, function* () {
							const inputId = ctx.turnInFlight ? ctx.currentTurnId : undefined;
							if (!inputId) return;
							const pending = yield* pendingIntakes(
								this.stateRef,
								ctx.sessionId,
							);
							// Shutdown still rejects inputs that never reached the SDK.
							if (
								pending.get(inputId)?.unplaced &&
								(yield* ctx.promptQueue.recall(inputId))
							)
								return;
							interruptedQueries.add(ctx);
							if (ctx.interruptInputId !== inputId) {
								ctx.interruptInputId = inputId;
								const runId =
									ctx.currentRunId ?? pending.get(inputId)?.unplaced?.runId;
								if (runId) (ctx.closedRunIds ??= new Set()).add(runId);
								yield* this.interruptQueryEffect(ctx);
							}
							return inputId;
						}).pipe(Effect.uninterruptible),
					);
					if (!inputId) continue;
					yield* Effect.repeat(
						Effect.sync(() => ctx.interruptInputId === inputId && !ctx.stopped),
						{
							while: (waiting) => waiting,
							schedule: Schedule.spaced("10 millis"),
						},
					);
				}
			}).pipe(
				Effect.interruptible,
				Effect.timeoutOption("1 second"),
				Effect.ignore,
			);
			const state = yield* getState(this.stateRef);
			for (const ctx of HashMap.values(state.sessions)) {
				yield* this.disposeSessionEffect(
					ctx,
					"Provider instance shutting down",
					!interruptedQueries.has(ctx),
				);
			}
			yield* Ref.set(this.stateRef, emptyClaudeProviderRuntimeState());
			yield* FiberMap.clear(this.streamFibers);
			yield* FiberMap.clear(this.subagentFinalizationFibers);
			this.controllers.clear();
		});
	}

	/**
	 * Set the permission bridge. Called during session setup (sendTurn).
	 * Exposed for testing.
	 */
	protected setPermissionBridge(bridge: ClaudePermissionBridge): void {
		this.permissionBridge = bridge;
	}

	/**
	 * Get the permission bridge, creating one if needed.
	 */
	protected getPermissionBridge(): ClaudePermissionBridge {
		return this.permissionBridge;
	}
}

/** A result's outcome, as the translator reads it: interrupted, error, else completed. */
function resultEnding(
	result: SDKResultMessage,
	interruptRequested: boolean | undefined,
): NonNullable<
	ProviderRuntimeEventPayloadMap["evidence.turn_ended"]["result"]
> {
	if (isInterruptedResult(result, interruptRequested))
		return { outcome: "interrupted" };
	return result.subtype !== "success" || result.is_error
		? { outcome: "error", code: "provider_error" }
		: { outcome: "completed" };
}
