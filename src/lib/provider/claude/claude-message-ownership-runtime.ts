import { Clock, Duration, Effect, Fiber, type Scope, Semaphore } from "effect";
import { createLogger } from "../../logger.js";
import { ClaudeEventPersistEffectTag } from "../../persistence/effect/claude-event-persist-effect.js";
import { createEventId } from "../../persistence/events.js";
import { isRecord } from "../../utils.js";
import {
	type ClaudeAdapterError,
	ClaudeBoundaryError,
	ClaudeRuntimeError,
} from "../event-sink-errors.js";
import type { EventSink } from "../types.js";
import {
	claimBackgroundEnd,
	claudeTaskNotificationMetadata,
	claudeTaskOutcome,
	claudeTaskProgressMetadata,
	claudeTaskStartedMetadata,
	claudeTaskUpdatedMetadata,
	claudeToolProgressMetadata,
	isBackgroundLaunch,
	taskAncestors,
} from "./claude-event-translator.js";
import type {
	ClaudeOwnershipDecision,
	ClaudeOwnershipInput,
} from "./claude-message-ownership.js";
import type {
	ClaudeProviderInstanceDeps,
	ClaudeSessionRunnerDeps,
} from "./claude-provider-runtime.js";
import { claudeRuntimeEvent } from "./claude-runtime-event.js";
import {
	type ClaudeSubagentSdk,
	type ClaudeSubagentTranscriptCursor,
	commitClaudeSubagentTranscriptCursor,
	stageSessionMessagesToEvents,
} from "./claude-subagent-materializer.js";
import type {
	ClaudeSessionContext,
	ClaudeSubagentLivePoller,
	ClaudeSubagentTaskContext,
	ClaudeSubagentTranscriptSnapshot,
	SDKMessage,
	SessionMessage,
} from "./types.js";

const log = createLogger("claude-provider-runtime");
const SUBAGENT_POLL_TIMEOUT_MS = 2000;

type SubagentDeps = Pick<
	ClaudeSessionRunnerDeps,
	"subagentSdk" | "subagentPollTimeoutMs" | "subagentPollIntervalMs"
>;

type EnsureSubagentSession = (
	input: Parameters<
		NonNullable<ClaudeProviderInstanceDeps["ensureClaudeSubagentSession"]>
	>[0],
) => Effect.Effect<void, ClaudeAdapterError>;

type ReadSubagentTranscript = (
	childSessionId: string,
) => Effect.Effect<ClaudeSubagentTranscriptSnapshot, ClaudeAdapterError>;

function subagentTranscript(
	ctx: ClaudeSessionContext,
	childSessionId: string,
	readTranscript: ReadSubagentTranscript | undefined,
): Effect.Effect<ClaudeSubagentTranscriptCursor, ClaudeAdapterError> {
	return Effect.gen(function* () {
		const transcripts = (ctx.subagentTranscripts ??= new Map());
		const existing = transcripts.get(childSessionId);
		if (existing) return existing;
		const cursor: ClaudeSubagentTranscriptCursor = {
			messageRoles: new Map(),
			textOffsets: new Map(),
			thinkingOffsets: new Map(),
			toolStarts: new Set(),
			toolCompletions: new Set(),
			toolMessageIds: new Map(),
		};
		const read =
			yield* resolveReadClaudeSubagentTranscriptEffect(readTranscript);
		if (read) seedTranscriptCursor(cursor, yield* read(childSessionId));
		transcripts.set(childSessionId, cursor);
		return cursor;
	});
}

/** Mark a stored transcript as already sent, so routing resumes after it. */
function seedTranscriptCursor(
	cursor: ClaudeSubagentTranscriptCursor,
	snapshot: ClaudeSubagentTranscriptSnapshot,
): void {
	for (const message of snapshot.messages)
		cursor.messageRoles.set(message.id, message.role);
	for (const part of snapshot.parts) {
		if (part.type === "tool") seedToolPart(cursor, part);
		else if (part.type === "text" || part.type === "thinking")
			seedTextOffset(cursor, part);
	}
}

type TranscriptPart = ClaudeSubagentTranscriptSnapshot["parts"][number];

function seedToolPart(
	cursor: ClaudeSubagentTranscriptCursor,
	part: TranscriptPart,
): void {
	cursor.toolStarts.add(part.id);
	// A tool's status is its outcome, which only its completion brings.
	if (part.status != null) cursor.toolCompletions.add(part.id);
	cursor.toolMessageIds?.set(part.id, part.messageId);
}

/** Text part ids are `<messageId>-<index>`; others are not offsets. */
function seedTextOffset(
	cursor: ClaudeSubagentTranscriptCursor,
	part: TranscriptPart,
): void {
	const separator = part.id.lastIndexOf("-");
	if (separator < 0 || part.id.slice(0, separator) !== part.messageId) return;
	const offsets =
		part.type === "text" ? cursor.textOffsets : cursor.thinkingOffsets;
	offsets?.set(
		`${part.messageId}:${part.id.slice(separator + 1)}`,
		part.text?.length ?? 0,
	);
}

/** Prefer the Task's human description ("Audit auth flow") — the raw
 *  subagent type is an internal identifier (e.g. "local_agent") and reads
 *  as noise in the session sidebar. */
function claudeSubagentTitle(task?: {
	readonly description?: string;
	readonly subagentType?: string;
}): string {
	if (task?.description) return task.description;
	const subagentType = task?.subagentType;
	if (!subagentType) return "Claude Subagent";
	const first = subagentType[0]?.toUpperCase() ?? "";
	return `${first}${subagentType.slice(1)} Agent`;
}

export function decideClaudeMessageOwnershipEffect(
	ctx: ClaudeSessionContext,
	input: ClaudeOwnershipInput,
	applyDecisions: (
		decisions: readonly ClaudeOwnershipDecision[],
	) => Effect.Effect<void, ClaudeAdapterError>,
): Effect.Effect<void, ClaudeAdapterError> {
	const permit = (ctx.messageOwnershipPermit ??= Semaphore.makeUnsafe(1));
	return Effect.gen(function* () {
		const timedInput =
			input.kind === "sdk"
				? {
						...input,
						receivedAt: input.receivedAt ?? (yield* Clock.currentTimeMillis),
					}
				: input;
		if (timedInput.kind === "sdk")
			recordTaskStartReceipt(ctx, timedInput.message, timedInput.receivedAt);
		yield* permit.withPermits(1)(
			// Once an issuer is registered, deliver its tool before another input can
			// use it. Finish reserved deliveries before a final read interrupts a poll.
			Effect.uninterruptible(
				Effect.suspend(() => {
					const decisions = ctx.messageOwnership?.decide(timedInput) ?? [];
					// Record terminal reports before delivery can fork a final read.
					// Replayed held reports take this path as well as live SDK input.
					for (const decision of decisions)
						recordTerminalTaskReport(ctx, decision);
					return applyDecisions(decisions);
				}),
			),
		);
	});
}

/** Sample at SDK ingress, before ownership can hold this start or wait for
 *  another delivery. Duplicate starts keep the earliest receipt. A background
 *  task is marked here, so a receipt staged ahead of its held start stays open. */
function recordTaskStartReceipt(
	ctx: ClaudeSessionContext,
	message: SDKMessage,
	receivedAt: number,
): void {
	if (message.type !== "system" || message.subtype !== "task_started") return;
	const known = ctx.subagentTasks?.get(message.task_id);
	const toolUseId = message.tool_use_id ?? known?.toolUseId;
	if (toolUseId === undefined) return;
	ctx.subagentTasks?.set(message.task_id, {
		...earliestTaskStart(known, toolUseId, receivedAt, message.workflow_name),
		...(message.is_backgrounded ? { background: true } : {}),
	});
}

function earliestTaskStart(
	known: ClaudeSubagentTaskContext | undefined,
	toolUseId: string,
	receivedAt: number,
	workflowName: string | undefined,
): ClaudeSubagentTaskContext {
	return {
		...known,
		toolUseId,
		startedAt: Math.min(known?.startedAt ?? receivedAt, receivedAt),
		...(workflowName ? { workflowName } : {}),
	};
}

function recordTerminalTaskReport(
	ctx: ClaudeSessionContext,
	decision: ClaudeOwnershipDecision,
): void {
	if (decision.kind !== "route" || !decision.tool) return;
	const report = terminalTaskReport(decision.message);
	if (!report) return;
	ctx.subagentTasks?.set(report.taskId, {
		...ctx.subagentTasks.get(report.taskId),
		toolUseId: decision.tool.toolUseId,
		...report.outcome,
	});
}

function terminalTaskReport(message: SDKMessage) {
	if (message.type !== "system" || !("task_id" in message)) return undefined;
	if (message.subtype === "task_notification")
		return taskReport(message.task_id, message.status, {
			failureMessage: message.summary,
		});
	if (message.subtype === "task_updated")
		return taskReport(
			message.task_id,
			message.patch.status,
			message.patch.error ? { failureMessage: message.patch.error } : {},
		);
	return undefined;
}

function taskReport(
	taskId: string,
	status: string | undefined,
	failure: Pick<ClaudeSubagentTaskContext, "failureMessage">,
) {
	switch (status) {
		case "completed":
			return { taskId, outcome: { outcome: "completed" as const } };
		case "failed":
			return { taskId, outcome: { outcome: "error" as const, ...failure } };
		case "stopped":
		case "killed":
			return { taskId, outcome: { outcome: "interrupted" as const } };
		default:
			return undefined;
	}
}

export function applyClaudeOwnershipDecisionEffect(
	ensureSession: EnsureSubagentSession | undefined,
	ctx: ClaudeSessionContext,
	decision: ClaudeOwnershipDecision,
	parentClaudeSessionId?: string,
	options: RouteOptions = {},
): Effect.Effect<Effect.Effect<void> | undefined, ClaudeAdapterError> {
	return Effect.gen(function* () {
		switch (decision.kind) {
			case "hold":
			case "drop":
				logClaudeOwnershipDecision(ctx, decision);
				return undefined;
			case "route":
			case "route-transcript":
				yield* routeChildMessagesEffect(
					ctx,
					decision,
					parentClaudeSessionId,
					options,
				);
				return undefined;
			case "open-child":
				return yield* openClaudeChildSessionEffect(
					ensureSession,
					ctx,
					decision,
				);
			default:
				return undefined;
		}
	});
}

type RouteOptions = {
	readonly allowStopped?: boolean;
	readonly readTranscript?: ReadSubagentTranscript;
};

type RouteDecision = Extract<
	ClaudeOwnershipDecision,
	{ kind: "route" | "route-transcript" }
>;

type ToolRoute = Extract<ClaudeOwnershipDecision, { kind: "route" }> & {
	readonly tool: NonNullable<
		Extract<ClaudeOwnershipDecision, { kind: "route" }>["tool"]
	>;
};

type OpenChild = Extract<ClaudeOwnershipDecision, { kind: "open-child" }>;

type ChildTask = Pick<
	ClaudeSubagentTaskContext,
	"toolUseId" | "parentMessageId" | "description" | "subagentType"
>;

type RuntimeEvent = Parameters<EventSink["push"]>[0];

function routeChildMessagesEffect(
	ctx: ClaudeSessionContext,
	decision: RouteDecision,
	parentClaudeSessionId: string | undefined,
	options: RouteOptions,
): Effect.Effect<void, ClaudeAdapterError> {
	return Effect.gen(function* () {
		const failed = (ctx.failedSubagentSessions ??= new Set());
		const target = routeTarget(decision);
		if (!target) return;
		if (failed.has(target.childSessionId)) {
			log.warn(
				`Dropping Claude messages for failed child ${target.childSessionId}`,
			);
			return;
		}
		const sink =
			ctx.stopped && !options.allowStopped ? undefined : ctx.eventSink;
		if (!sink) return;
		const messages = routedSessionMessages(decision, parentClaudeSessionId);
		if (messages)
			return yield* deliverChildMessagesEffect(
				ctx,
				sink,
				target.childSessionId,
				messages,
				options.readTranscript,
			);
		if (decision.kind === "route" && decision.tool)
			yield* reportChildToolProgressEffect(
				ctx,
				sink,
				{ ...decision, tool: decision.tool },
				target,
			);
	});
}

/** The child session a route delivers to, and the agent task owning it when
 *  known from a route. The parent's own messages have no target. */
function routeTarget(
	decision: RouteDecision,
):
	| { readonly childSessionId: string; readonly ownerTaskId?: string }
	| undefined {
	if (decision.kind === "route-transcript")
		return { childSessionId: decision.childSessionId };
	if (decision.owner.kind === "parent") return undefined;
	return {
		childSessionId: decision.owner.childSessionId,
		ownerTaskId: decision.owner.taskId,
	};
}

function routedSessionMessages(
	decision: RouteDecision,
	parentClaudeSessionId: string | undefined,
): readonly SessionMessage[] | undefined {
	if (decision.kind === "route-transcript") return decision.messages;
	const message = decision.message;
	if (message.type !== "assistant" && message.type !== "user") return undefined;
	return [
		{
			type: message.type,
			uuid: message.uuid ?? "",
			session_id: message.session_id ?? parentClaudeSessionId ?? "",
			message: message.message,
			parent_tool_use_id: message.parent_tool_use_id ?? null,
			parent_agent_id: null,
		},
	];
}

function deliverChildMessagesEffect(
	ctx: ClaudeSessionContext,
	sink: EventSink,
	childSessionId: string,
	messages: readonly SessionMessage[],
	readTranscript: ReadSubagentTranscript | undefined,
): Effect.Effect<void, ClaudeAdapterError> {
	return Effect.gen(function* () {
		const cursor = yield* subagentTranscript(
			ctx,
			childSessionId,
			readTranscript,
		);
		const stage = stageSessionMessagesToEvents({
			childSessionId,
			messages,
			cursor,
			isBackgroundLaunch: (toolUseId) => isBackgroundLaunch(ctx, toolUseId),
		});
		// Ownership holds its permit through reservation and every event push.
		commitClaudeSubagentTranscriptCursor(cursor, stage.cursor);
		const runs = (ctx.subagentRunIds ??= new Map());
		for (const event of stage.events)
			yield* pushChildEventEffect(ctx, sink, runs, childSessionId, event);
	});
}

/** As for Codex children, the child's prompt opens an observed run that owns
 *  its turn until child or ownership-end settlement. After ownership ends,
 *  late history still persists but opens no run. */
function pushChildEventEffect(
	ctx: ClaudeSessionContext,
	sink: EventSink,
	runs: Map<string, string>,
	childSessionId: string,
	event: RuntimeEvent,
): Effect.Effect<void, ClaudeAdapterError> {
	const promptId = childRunPromptId(ctx, runs, childSessionId, event);
	if (!promptId) {
		const runId = runs.get(childSessionId);
		return sink.push(runId ? { ...event, runId } : event);
	}
	const runId = createEventId();
	return Effect.gen(function* () {
		yield* sink.push({ ...event, runId });
		yield* sink.push(
			claudeRuntimeEvent(
				"run.started",
				childSessionId,
				{ inputId: promptId, requestedRunId: runId },
				runId,
			),
		);
		// A sweep can only claim runs whose start has committed. If it
		// closed ownership during delivery, settle this late start here.
		if (ctx.subagentRunsClosed)
			yield* settleClaudeSubagentRunEffect(
				ctx,
				childSessionId,
				runId,
				SUBAGENT_POLL_TIMEOUT_MS,
			);
		else runs.set(childSessionId, runId);
	});
}

function childRunPromptId(
	ctx: ClaudeSessionContext,
	runs: ReadonlyMap<string, string>,
	childSessionId: string,
	event: RuntimeEvent,
): string | undefined {
	return !ctx.subagentRunsClosed &&
		event.type === "message.created" &&
		isRecord(event.data) &&
		event.data["role"] === "user" &&
		!runs.has(childSessionId)
		? String(event.data["messageId"])
		: undefined;
}

function reportChildToolProgressEffect(
	ctx: ClaudeSessionContext,
	sink: EventSink,
	decision: ToolRoute,
	target: { readonly childSessionId: string; readonly ownerTaskId?: string },
): Effect.Effect<void, ClaudeAdapterError> {
	return Effect.gen(function* () {
		const metadata = yield* childToolMetadataEffect(
			ctx,
			decision,
			target.ownerTaskId,
		);
		if (!metadata) return;
		const messageId = decision.tool.issuingMessageId ?? "";
		const partId = decision.tool.toolUseId;
		yield* sink.push(
			claudeRuntimeEvent("tool.running", target.childSessionId, {
				messageId,
				partId,
				metadata,
				...(marksTaskBackground(decision.message) && { background: true }),
			}),
		);
		// A foreground tool ends with its own result; a launched one already holds its receipt.
		const outcome = terminalTaskOutcome(decision.message);
		if (outcome && claimBackgroundEnd(ctx, partId))
			yield* sink.push(
				claudeRuntimeEvent("tool.completed", target.childSessionId, {
					messageId,
					partId,
					result: null,
					outcome,
				}),
			);
	});
}

/** A task message that marks its task backgrounded (ADR-0017). */
function marksTaskBackground(message: SDKMessage): boolean {
	if (message.type !== "system") return false;
	if (message.subtype === "task_started")
		return message.is_backgrounded === true;
	if (message.subtype === "task_updated")
		return message.patch.is_backgrounded === true;
	return false;
}

function terminalTaskOutcome(message: SDKMessage) {
	if (message.type !== "system") return undefined;
	if (message.subtype === "task_notification")
		return claudeTaskOutcome(message.status);
	if (message.subtype === "task_updated")
		return claudeTaskOutcome(message.patch.status);
	return undefined;
}

function childToolMetadataEffect(
	ctx: ClaudeSessionContext,
	decision: ToolRoute,
	ownerTaskId: string | undefined,
): Effect.Effect<Record<string, unknown> | undefined> {
	const message = decision.message;
	if (message.type === "tool_progress")
		return Effect.succeed(claudeToolProgressMetadata(message));
	if (message.type !== "system") return Effect.succeed(undefined);
	switch (message.subtype) {
		case "task_started":
			return taskStartedMetadataEffect(
				ctx,
				message,
				decision.tool.toolUseId,
				ownerTaskId,
			);
		case "task_progress":
			return Effect.succeed(claudeTaskProgressMetadata(message));
		case "task_notification":
			return Effect.succeed(claudeTaskNotificationMetadata(message));
		case "task_updated":
			return taskUpdatedMetadataEffect(
				ctx,
				message,
				decision.tool.toolUseId,
				decision.receivedAt,
			);
		default:
			return Effect.succeed(undefined);
	}
}

/** A task started inside an agent: remember which task started it. */
function taskStartedMetadataEffect(
	ctx: ClaudeSessionContext,
	message: Parameters<typeof claudeTaskStartedMetadata>[0],
	toolUseId: string,
	ownerTaskId: string | undefined,
): Effect.Effect<Record<string, unknown>> {
	return Effect.gen(function* () {
		const known = ctx.subagentTasks?.get(message.task_id);
		const startedAt = known?.startedAt ?? (yield* Clock.currentTimeMillis);
		ctx.subagentTasks?.set(message.task_id, {
			...known,
			toolUseId,
			...(ownerTaskId ? { parentTaskId: ownerTaskId } : {}),
			startedAt,
		});
		return claudeTaskStartedMetadata(message, startedAt);
	});
}

function taskUpdatedMetadataEffect(
	ctx: ClaudeSessionContext,
	message: Parameters<typeof claudeTaskUpdatedMetadata>[0],
	toolUseId: string,
	receivedAt: number | undefined,
): Effect.Effect<Record<string, unknown>> {
	return Effect.gen(function* () {
		const task = ctx.subagentTasks?.get(message.task_id);
		const update = claudeTaskUpdatedMetadata(
			message,
			receivedAt ?? (yield* Clock.currentTimeMillis),
			task,
		);
		ctx.subagentTasks?.set(message.task_id, {
			...task,
			toolUseId,
			...(message.patch.is_backgrounded ? { background: true } : {}),
			pausedAt: update.pausedAt,
			pausedMs: update.pausedMs,
		});
		return update;
	});
}

function openClaudeChildSessionEffect(
	ensureSession: EnsureSubagentSession | undefined,
	ctx: ClaudeSessionContext,
	decision: OpenChild,
): Effect.Effect<Effect.Effect<void> | undefined, ClaudeAdapterError> {
	return Effect.gen(function* () {
		const failed = (ctx.failedSubagentSessions ??= new Set());
		const { childSessionId, taskId, issuer } = decision;
		if (issuer.kind === "child" && failed.has(issuer.childSessionId)) {
			failed.add(childSessionId);
			log.warn(
				`Dropping Claude child ${childSessionId}: issuer ${issuer.childSessionId} failed`,
			);
			return undefined;
		}
		const task = childTask(decision);
		if (
			!(yield* ensureChildSessionEffect(ensureSession, ctx, decision, task))
		) {
			failed.add(childSessionId);
			return undefined;
		}
		// Ownership can discover a live child after its launching tool returned.
		// Its status starts here regardless of that tool part's completion state.
		yield* pushChildStatusEffect(ctx, childSessionId, "busy");
		ctx.subagentTasks?.set(taskId, {
			...ctx.subagentTasks.get(taskId),
			...task,
			childSessionId,
			...(issuer.kind === "child" ? { parentTaskId: issuer.taskId } : {}),
		});
		const childLink = childLinkEffect(ctx, decision, task);
		if (issuer.kind === "child" && childLink) yield* childLink;
		// A parent task_started may create its tool part during translation.
		// Publish its link after that route so the projector can merge it.
		return issuer.kind === "parent" ? childLink : undefined;
	});
}

function childTask(decision: OpenChild): ChildTask {
	return {
		toolUseId: decision.toolUseId,
		...(decision.issuingMessageId
			? { parentMessageId: decision.issuingMessageId }
			: {}),
		...(decision.description ? { description: decision.description } : {}),
		...(decision.taskType ? { subagentType: decision.taskType } : {}),
	};
}

function ensureChildSessionEffect(
	ensureSession: EnsureSubagentSession | undefined,
	ctx: ClaudeSessionContext,
	decision: OpenChild,
	task: ChildTask,
): Effect.Effect<boolean> {
	return Effect.gen(function* () {
		const ensureClaudeSubagentSession =
			yield* resolveEnsureClaudeSubagentSessionEffect(ensureSession);
		if (!ensureClaudeSubagentSession) return true;
		return yield* ensureClaudeSubagentSession({
			childSessionId: decision.childSessionId,
			parentSessionId: ctx.sessionId,
			providerSessionId: decision.taskId,
			title: claudeSubagentTitle(task),
		}).pipe(
			Effect.as(true),
			Effect.catch((err) =>
				Effect.sync(() => {
					log.warn(
						`Failed to ensure Claude subagent session for ${ctx.sessionId}/${decision.taskId}: ${errorText(err)}`,
					);
					return false;
				}),
			),
		);
	});
}

/** Set the child's id on the tool call that started its task, in the issuer's session. */
function childLinkEffect(
	ctx: ClaudeSessionContext,
	decision: OpenChild,
	task: ChildTask,
): Effect.Effect<void> | undefined {
	const { childSessionId, taskId, toolUseId, issuer } = decision;
	return ctx.eventSink
		?.push(
			claudeRuntimeEvent(
				"tool.running",
				issuer.kind === "parent" ? ctx.sessionId : issuer.childSessionId,
				{
					messageId: childLinkMessageId(ctx, decision),
					partId: toolUseId,
					metadata: {
						...(task.description ? { description: task.description } : {}),
						...(task.subagentType ? { subagentType: task.subagentType } : {}),
						childSessionId,
						sdkSubagentId: taskId,
						providerTaskId: taskId,
					},
				},
				childLinkRunId(ctx, decision),
			),
		)
		.pipe(
			Effect.catch((err) =>
				Effect.sync(() => {
					log.warn(
						`Failed to push Claude subagent metadata for ${ctx.sessionId}/${taskId}: ${errorText(err)}`,
					);
				}),
			),
		);
}

function childLinkMessageId(
	ctx: ClaudeSessionContext,
	decision: OpenChild,
): string {
	return (
		decision.issuingMessageId ??
		(decision.issuer.kind === "parent" ? ctx.lastAssistantUuid : undefined) ??
		""
	);
}

function childLinkRunId(
	ctx: ClaudeSessionContext,
	decision: OpenChild,
): string | undefined {
	if (decision.issuer.kind !== "parent") return undefined;
	return (
		ctx.toolRunIds?.get(decision.toolUseId) ??
		(decision.issuingMessageId
			? ctx.messageRunIds?.get(decision.issuingMessageId)
			: undefined)
	);
}

/** Session status is advisory: a failed push never fails its caller. */
function pushChildStatusEffect(
	ctx: ClaudeSessionContext,
	childSessionId: string,
	status: "busy" | "idle",
): Effect.Effect<void> {
	return (
		ctx.eventSink
			?.push(
				claudeRuntimeEvent("session.status", childSessionId, {
					sessionId: childSessionId,
					status,
				}),
			)
			.pipe(Effect.ignore) ?? Effect.void
	);
}

function errorText(err: unknown): unknown {
	return err instanceof Error ? err.message : err;
}

function logClaudeOwnershipDecision(
	ctx: ClaudeSessionContext,
	decision: Extract<ClaudeOwnershipDecision, { kind: "hold" | "drop" }>,
): void {
	if (decision.kind === "hold") {
		log.debug(
			`Holding Claude message ${decision.message.uuid} for ${ctx.sessionId}, awaiting ${decision.awaiting}`,
		);
	} else {
		log.warn(
			`Dropping Claude message ${decision.message.uuid} for ${ctx.sessionId}: ${decision.reason}`,
		);
	}
}

function getSubagentPollers(
	ctx: ClaudeSessionContext,
): Map<string, ClaudeSubagentLivePoller> {
	if (ctx.subagentPollers) return ctx.subagentPollers;
	const pollers = new Map<string, ClaudeSubagentLivePoller>();
	(
		ctx as { subagentPollers: Map<string, ClaudeSubagentLivePoller> }
	).subagentPollers = pollers;
	return pollers;
}

function resolveEnsureClaudeSubagentSessionEffect(
	ensureClaudeSubagentSession: EnsureSubagentSession | undefined,
): Effect.Effect<EnsureSubagentSession | undefined> {
	return Effect.gen(function* () {
		if (ensureClaudeSubagentSession) {
			return ensureClaudeSubagentSession;
		}
		// Claude provider turn callbacks run outside the project persistence context.
		const persist = yield* Effect.serviceOption(ClaudeEventPersistEffectTag);
		return persist._tag === "Some"
			? persist.value.ensureClaudeSubagentSession
			: undefined;
	});
}

function resolveReadClaudeSubagentTranscriptEffect(
	readTranscript: ReadSubagentTranscript | undefined,
): Effect.Effect<ReadSubagentTranscript | undefined> {
	return Effect.gen(function* () {
		if (readTranscript) return readTranscript;
		const persist = yield* Effect.serviceOption(ClaudeEventPersistEffectTag);
		return persist._tag === "Some"
			? (childSessionId: string) =>
					persist.value.readClaudeSubagentTranscript(childSessionId).pipe(
						Effect.mapError(
							(cause) =>
								new ClaudeBoundaryError({
									operation: "readClaudeSubagentTranscript",
									cause,
								}),
						),
					)
			: undefined;
	});
}

export function startClaudeSubagentFeedEffect(
	deps: SubagentDeps,
	scope: Scope.Scope,
	ctx: ClaudeSessionContext,
	decision: Extract<ClaudeOwnershipDecision, { kind: "start-feed" }>,
	applyDecisions: (
		decisions: readonly ClaudeOwnershipDecision[],
	) => Effect.Effect<void, ClaudeAdapterError>,
	parentClaudeSessionId?: string,
): Effect.Effect<void> {
	return Effect.gen(function* () {
		const sdk = deps.subagentSdk;
		if (
			!sdk ||
			!parentClaudeSessionId ||
			ctx.stopped ||
			ctx.failedSubagentSessions?.has(decision.childSessionId)
		)
			return;
		const poller: ClaudeSubagentLivePoller = {
			sdkSubagentId: decision.taskId,
			childSessionId: decision.childSessionId,
			parentClaudeSessionId,
			active: true,
		};
		getSubagentPollers(ctx).set(decision.taskId, poller);
		// A nested feed must outlive the poll that discovered its issuer.
		poller.fiber = yield* Effect.forkIn(
			Effect.gen(function* () {
				while (canPollSubagent(ctx, poller, {})) {
					yield* Effect.sleep(deps.subagentPollIntervalMs ?? 500);
					yield* pollClaudeSubagentOnceEffect(
						deps,
						ctx,
						poller,
						sdk,
						applyDecisions,
					).pipe(
						Effect.catch((err) =>
							Effect.sync(() =>
								log.warn(
									`Claude subagent poll failed for ${ctx.sessionId}/${poller.sdkSubagentId}: ${errorText(err)}`,
								),
							),
						),
					);
				}
			}).pipe(Effect.interruptible),
			scope,
		);
	});
}

function settleClaudeSubagentRunEffect(
	ctx: ClaudeSessionContext,
	sessionId: string,
	runId: string,
	timeoutMs: number,
): Effect.Effect<void> {
	const event = childRunSettlement(ctx, sessionId, runId);
	return (ctx.eventSink?.push(event) ?? Effect.void).pipe(
		Effect.interruptible,
		Effect.timeoutOrElse({
			duration: Duration.millis(timeoutMs),
			orElse: () =>
				Effect.sync(() =>
					log.warn(
						`Claude child run settlement ${sessionId}/${runId} timed out; runner-exit recovery will interrupt the open run`,
					),
				),
		}),
		Effect.catch((err) =>
			Effect.sync(() =>
				log.warn(
					`Claude child run settlement ${sessionId}/${runId} failed; runner-exit recovery will interrupt the open run: ${err}`,
				),
			),
		),
	);
}

/** The run's end, from its task's terminal report: no report interrupts it. */
function childRunSettlement(
	ctx: ClaudeSessionContext,
	sessionId: string,
	runId: string,
) {
	const task = [...(ctx.subagentTasks?.values() ?? [])].find(
		(task) => task.childSessionId === sessionId,
	);
	const outcome = task?.outcome ?? "interrupted";
	if (outcome === "error")
		return claudeRuntimeEvent(
			"turn.error",
			sessionId,
			{
				messageId: "",
				error: task?.failureMessage || "Claude subagent failed",
			},
			runId,
		);
	return claudeRuntimeEvent(
		outcome === "interrupted" ? "turn.interrupted" : "turn.completed",
		sessionId,
		{ messageId: "" },
		runId,
	);
}

/** Claim delivery attempts synchronously; open store rows remain recoverable on exit. */
function settleClaudeSubagentRunsEffect(
	deps: SubagentDeps,
	ctx: ClaudeSessionContext,
	childSessionId?: string,
): Effect.Effect<void> {
	return Effect.suspend(() => {
		if (childSessionId === undefined) ctx.subagentRunsClosed = true;
		const runs = [...(ctx.subagentRunIds ?? [])].filter(
			([sessionId]) =>
				childSessionId === undefined || sessionId === childSessionId,
		);
		for (const [sessionId] of runs) ctx.subagentRunIds?.delete(sessionId);
		return Effect.forEach(
			runs,
			([sessionId, runId]) =>
				settleClaudeSubagentRunEffect(
					ctx,
					sessionId,
					runId,
					subagentPollTimeoutMs(deps),
				),
			{ concurrency: 2, discard: true },
		);
	}).pipe(Effect.uninterruptible);
}

/** A parent turn that ends interrupted or failed ends its foreground Tasks, so their children's
 *  runs end with it. A background task, and any task it started, runs on to its own report. */
export function settleForegroundSubagentRunsEffect(
	deps: SubagentDeps,
	ctx: ClaudeSessionContext,
): Effect.Effect<void> {
	const tasks = ctx.subagentTasks;
	const children = [...(tasks ?? [])].flatMap(([taskId, task]) =>
		task.childSessionId &&
		![taskId, ...taskAncestors(ctx, taskId, task.parentTaskId)].some(
			(id) => tasks?.get(id)?.background,
		)
			? [task.childSessionId]
			: [],
	);
	return Effect.forEach(
		children,
		(childSessionId) =>
			settleClaudeSubagentRunsEffect(deps, ctx, childSessionId),
		{ discard: true },
	);
}

export function finalReadClaudeSubagentFeedEffect(
	deps: SubagentDeps,
	ctx: ClaudeSessionContext,
	decision: Extract<ClaudeOwnershipDecision, { kind: "final-read" }>,
	applyDecisions: (
		decisions: readonly ClaudeOwnershipDecision[],
	) => Effect.Effect<void, ClaudeAdapterError>,
): Effect.Effect<void> {
	return Effect.gen(function* () {
		// A finish or ownership teardown ends the child's work, even if the
		// final transcript is unavailable or the task never got a poller.
		yield* pushChildStatusEffect(ctx, decision.childSessionId, "idle");
		const poller = ctx.subagentPollers?.get(decision.taskId);
		if (!poller) return;
		poller.active = false;
		ctx.subagentPollers?.delete(decision.taskId);
		if (poller.fiber) yield* Fiber.interrupt(poller.fiber);
		const sdk = deps.subagentSdk;
		if (!sdk) return;
		yield* pollClaudeSubagentOnceEffect(
			deps,
			ctx,
			poller,
			sdk,
			applyDecisions,
			{ allowInactive: true },
		);
	}).pipe(
		Effect.ensuring(
			settleClaudeSubagentRunsEffect(deps, ctx, decision.childSessionId),
		),
		Effect.catch((err) =>
			Effect.sync(() =>
				log.warn(
					`Final Claude subagent poll failed for ${ctx.sessionId}/${decision.taskId}: ${errorText(err)}`,
				),
			),
		),
	);
}

export function endClaudeMessageOwnershipEffect(
	deps: SubagentDeps,
	ctx: ClaudeSessionContext,
): Effect.Effect<void, ClaudeAdapterError> {
	return Effect.gen(function* () {
		for (const poller of ctx.subagentPollers?.values() ?? [])
			poller.active = false;
		const permit = (ctx.messageOwnershipPermit ??= Semaphore.makeUnsafe(1));
		const decisions = yield* permit.withPermits(1)(
			Effect.sync(() => ctx.messageOwnership?.decide({ kind: "end" }) ?? []),
		);
		// Publish idle before a slow final read can consume the shared budget.
		yield* Effect.forEach(
			decisions,
			(decision) =>
				decision.kind === "final-read"
					? pushChildStatusEffect(ctx, decision.childSessionId, "idle")
					: Effect.void,
			{ concurrency: 2, discard: true },
		);
		// Final reads re-enter ownership with transcript inputs after end releases
		// the permit; no SDK input can open another feed once the core has ended.
		yield* Effect.forEach(
			decisions,
			(decision) => finishOwnershipDecisionEffect(deps, ctx, decision),
			{ concurrency: 2, discard: true },
		);
	}).pipe(
		Effect.interruptible,
		// Sweep before cancelling reads: interruption may wait for an already
		// reserved, uninterruptible transcript delivery to finish.
		Effect.raceFirst(finalizationTimeoutEffect(deps, ctx)),
		Effect.catch((err) =>
			Effect.sync(() =>
				log.warn(
					`Claude subagent finalization failed for ${ctx.sessionId}: ${errorText(err)}`,
				),
			),
		),
		Effect.ensuring(stopRemainingSubagentFeedsEffect(deps, ctx)),
	);
}

function finishOwnershipDecisionEffect(
	deps: SubagentDeps,
	ctx: ClaudeSessionContext,
	decision: ClaudeOwnershipDecision,
): Effect.Effect<void, ClaudeAdapterError> {
	if (decision.kind !== "final-read")
		return applyClaudeOwnershipDecisionEffect(undefined, ctx, decision).pipe(
			Effect.asVoid,
		);
	return finalReadClaudeSubagentFeedEffect(deps, ctx, decision, (decisions) =>
		Effect.forEach(
			decisions,
			(route) =>
				applyClaudeOwnershipDecisionEffect(
					undefined,
					ctx,
					route,
					ctx.resumeSessionId,
					{ allowStopped: true },
				),
			{ discard: true },
		),
	);
}

function finalizationTimeoutEffect(
	deps: SubagentDeps,
	ctx: ClaudeSessionContext,
): Effect.Effect<never, ClaudeRuntimeError> {
	return Effect.sleep(Duration.millis(subagentPollTimeoutMs(deps))).pipe(
		// A completed read or caller cancellation also sweeps before the
		// race waits for its other fiber's uninterruptible delivery.
		Effect.ensuring(settleClaudeSubagentRunsEffect(deps, ctx)),
		Effect.andThen(
			Effect.fail(
				new ClaudeRuntimeError({
					message: `Claude subagent finalization ${ctx.sessionId} timed out after ${subagentPollTimeoutMs(deps)}ms`,
				}),
			),
		),
	);
}

function stopRemainingSubagentFeedsEffect(
	deps: SubagentDeps,
	ctx: ClaudeSessionContext,
): Effect.Effect<void> {
	return Effect.gen(function* () {
		// Timeout can leave decisions queued behind the concurrency limit.
		const remaining = Array.from(ctx.subagentPollers?.values() ?? []);
		for (const poller of remaining) poller.active = false;
		ctx.subagentPollers?.clear();
		for (const poller of remaining) {
			if (poller.fiber)
				yield* Effect.sync(() => poller.fiber?.interruptUnsafe());
		}
		// Final reads queued behind the shared budget never enter their own
		// finalizers. Claim every remaining run here, including those children.
		yield* settleClaudeSubagentRunsEffect(deps, ctx);
	});
}

function pollClaudeSubagentOnceEffect(
	deps: SubagentDeps,
	ctx: ClaudeSessionContext,
	poller: ClaudeSubagentLivePoller,
	subagentSdk: ClaudeSubagentSdk,
	applyDecisions: (
		decisions: readonly ClaudeOwnershipDecision[],
	) => Effect.Effect<void, ClaudeAdapterError>,
	options: { readonly allowInactive?: boolean } = {},
): Effect.Effect<void, ClaudeAdapterError> {
	if (!canPollSubagent(ctx, poller, options)) return Effect.void;
	return Effect.gen(function* () {
		if (!canPollSubagent(ctx, poller, options)) return;
		const messages = yield* Effect.tryPromise({
			try: () =>
				subagentSdk.getSubagentMessages(
					poller.parentClaudeSessionId,
					poller.sdkSubagentId,
					{
						dir: ctx.workspaceRoot,
						configDir: ctx.configDir,
					},
				),
			catch: (cause) =>
				new ClaudeBoundaryError({ operation: "getSubagentMessages", cause }),
		}).pipe(
			Effect.interruptible,
			Effect.timeoutOrElse({
				duration: Duration.millis(subagentPollTimeoutMs(deps)),
				orElse: () =>
					Effect.fail(
						new ClaudeRuntimeError({
							message: `Claude subagent poll ${ctx.sessionId}/${poller.sdkSubagentId} timed out after ${subagentPollTimeoutMs(deps)}ms`,
						}),
					),
			}),
		);
		if (!canPollSubagent(ctx, poller, options)) return;
		yield* decideClaudeMessageOwnershipEffect(
			ctx,
			{
				kind: "transcript",
				taskId: poller.sdkSubagentId,
				messages,
			},
			applyDecisions,
		);
	});
}

function canPollSubagent(
	ctx: ClaudeSessionContext,
	poller: ClaudeSubagentLivePoller,
	options: { readonly allowInactive?: boolean },
): boolean {
	return options.allowInactive === true || (!ctx.stopped && poller.active);
}

function subagentPollTimeoutMs(deps: SubagentDeps): number {
	return deps.subagentPollTimeoutMs ?? SUBAGENT_POLL_TIMEOUT_MS;
}
