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
import type { TaskFact } from "../runner/runner-task-table.js";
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
	isFinishedReply,
	sessionMessageText,
	stageSessionMessagesToEvents,
} from "./claude-subagent-materializer.js";
import type {
	ClaudeSessionContext,
	ClaudeSubagentLivePoller,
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
				Effect.suspend(() =>
					applyDecisions(ctx.messageOwnership?.decide(timedInput) ?? []),
				),
			),
		);
	});
}

/** Sample at SDK ingress, before ownership can hold this start or wait for
 *  another delivery. Duplicate starts keep the earliest receipt; a resumed
 *  task's start names its new run. A background task is marked here, so a receipt staged ahead of its held start stays open. */
function recordTaskStartReceipt(
	ctx: ClaudeSessionContext,
	message: SDKMessage,
	receivedAt: number,
): void {
	if (message.type !== "system" || message.subtype !== "task_started") return;
	const known = ctx.tasks?.facts.get(message.task_id);
	const toolUseId = message.tool_use_id ?? known?.toolUseId;
	if (toolUseId === undefined) return;
	ctx.tasks?.facts.set(message.task_id, {
		...earliestTaskStart(known, toolUseId, receivedAt, message.workflow_name),
		...startedRuns(known, message),
		...(message.is_backgrounded ? { background: true } : {}),
	});
}

/** The task's runs with this start's. One that goes on with an interrupted turn has the task's
 *  description for its prompt, which its transcript never shows. */
function startedRuns(
	known: TaskFact | undefined,
	{
		run_id: runId,
		prompt,
		description,
	}: Extract<SDKMessage, { readonly subtype: "task_started" }>,
): Pick<TaskFact, "runs"> {
	const runs = known?.runs ?? [];
	if (runId === undefined || runs.some((run) => run.runId === runId)) return {};
	return {
		runs: [
			...runs,
			{ runId, ...(prompt && prompt !== description ? { prompt } : {}) },
		],
	};
}

function earliestTaskStart(
	known: TaskFact | undefined,
	toolUseId: string,
	receivedAt: number,
	workflowName: string | undefined,
): TaskFact {
	return {
		...known,
		toolUseId,
		startedAt: Math.min(known?.startedAt ?? receivedAt, receivedAt),
		...(workflowName ? { workflowName } : {}),
	};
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
	TaskFact,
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
		const early = promptsReadEarly(ctx, childSessionId, messages, cursor);
		// Ownership holds its permit through reservation and every event push.
		commitClaudeSubagentTranscriptCursor(cursor, stage.cursor);
		for (const { prompt, followsReply } of early) {
			const unopened = unopenedTaskRuns(ctx, childSessionId);
			const next = unopened[0];
			const run =
				runNamedBy(unopened, sessionMessageText(prompt)) ??
				(followsReply && next?.prompt === undefined ? next : undefined);
			if (run)
				yield* openChildRunEffect(ctx, sink, childSessionId, prompt.uuid, run);
		}
		for (const event of stage.events)
			yield* pushChildEventEffect(ctx, sink, childSessionId, event, messages);
	});
}

/** The user messages delivered since the open Run's own prompt. A read can beat the start of the run
 *  one of them began, which left it on the Run before: that run opens with it once its start arrives.
 *  A start that names no prompt takes the first that follows a finished reply, since the notices an
 *  agent receives mid-run follow a tool call. A compaction can drop the Run's own prompt from the
 *  read; every message then left came after it. */
function promptsReadEarly(
	ctx: ClaudeSessionContext,
	childSessionId: string,
	messages: readonly SessionMessage[],
	delivered: ClaudeSubagentTranscriptCursor,
): readonly {
	readonly prompt: SessionMessage;
	readonly followsReply: boolean;
}[] {
	const open = ctx.subagentRunIds?.get(childSessionId);
	if (!open) return [];
	const own = messages.findIndex(({ uuid }) => uuid === open.promptId);
	return messages.flatMap((prompt, index) => {
		if (index <= own || delivered.messageRoles.get(prompt.uuid) !== "user")
			return [];
		const before = messages[index - 1];
		return [{ prompt, followsReply: !!before && isFinishedReply(before) }];
	});
}

/** The child's prompt opens the Run that owns its turn, naming the Task Run that launched it: the
 *  Run Ledger ends the one with the other. A resumed task runs under a new id, so its next prompt
 *  opens the child's next Run. A task whose CLI names no run opens none, and its messages still land. */
function pushChildEventEffect(
	ctx: ClaudeSessionContext,
	sink: EventSink,
	childSessionId: string,
	event: RuntimeEvent,
	messages: readonly SessionMessage[],
): Effect.Effect<void, ClaudeAdapterError> {
	const open = ctx.subagentRunIds?.get(childSessionId);
	const promptId = childPromptId(event);
	const prompt = messages.find(({ uuid }) => uuid === promptId);
	const taskRun =
		prompt &&
		promptedTaskRun(
			unopenedTaskRuns(ctx, childSessionId),
			open !== undefined,
			sessionMessageText(prompt),
		);
	if (!promptId || !taskRun)
		return sink.push(open ? { ...event, runId: open.runId } : event);
	return openChildRunEffect(
		ctx,
		sink,
		childSessionId,
		promptId,
		taskRun,
		event,
	);
}

/** Opens a child's Run with its prompt, which `placing` delivers unless an earlier read did. */
function openChildRunEffect(
	ctx: ClaudeSessionContext,
	sink: EventSink,
	childSessionId: string,
	promptId: string,
	{ taskId, runId: taskRunId }: UnopenedTaskRun,
	placing?: RuntimeEvent,
): Effect.Effect<void, ClaudeAdapterError> {
	const runId = createEventId();
	return Effect.gen(function* () {
		if (placing) yield* sink.push({ ...placing, runId });
		yield* sink.push(
			claudeRuntimeEvent(
				"run.started",
				childSessionId,
				{
					inputId: promptId,
					requestedRunId: runId,
					taskRun: { taskId, runId: taskRunId },
				},
				runId,
			),
		);
		(ctx.subagentRunIds ??= new Map()).set(childSessionId, {
			runId,
			promptId,
			taskRunId,
		});
	});
}

function childPromptId(event: RuntimeEvent): string | undefined {
	return event.type === "message.created" &&
		isRecord(event.data) &&
		event.data["role"] === "user"
		? String(event.data["messageId"])
		: undefined;
}

type UnopenedTaskRun = NonNullable<TaskFact["runs"]>[number] & {
	readonly taskId: string;
};

/** The runs of a child's task after its open one, in the order they started. */
function unopenedTaskRuns(
	ctx: ClaudeSessionContext,
	childSessionId: string,
): readonly UnopenedTaskRun[] {
	const openTaskRunId = ctx.subagentRunIds?.get(childSessionId)?.taskRunId;
	const [taskId, task] =
		[...(ctx.tasks?.facts ?? [])].find(
			([, fact]) => fact.childSessionId === childSessionId,
		) ?? [];
	const runs = task?.runs ?? [];
	return runs
		.slice(runs.findIndex(({ runId }) => runId === openTaskRunId) + 1)
		.flatMap((run) => (taskId ? [{ ...run, taskId }] : []));
}

/** The run whose start named the longest prompt a message holds, since one prompt can hold another. */
const runNamedBy = (runs: readonly UnopenedTaskRun[], text: string) =>
	runs
		.flatMap((run) =>
			run.prompt && text.includes(run.prompt)
				? [{ run, length: run.prompt.length }]
				: [],
		)
		.sort((a, b) => b.length - a.length)[0]?.run;

/**
 * The Task Run a child's user message began, or undefined when it joins the one already open. A read
 * can return after the task resumed, and an agent also receives messages and notices mid-run, so the
 * prompt each start named says which message is its run's. The next run takes the next message when
 * its start named none, or when the child has no Run yet.
 */
function promptedTaskRun(
	unopened: readonly UnopenedTaskRun[],
	hasRun: boolean,
	text: string,
): UnopenedTaskRun | undefined {
	const next = unopened[0];
	return (
		runNamedBy(unopened, text) ??
		(!hasRun || next?.prompt === undefined ? next : undefined)
	);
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
		const partId = decision.tool.toolUseId;
		const messageId =
			childLaunchingMessageId(ctx, target.childSessionId, partId) ??
			decision.tool.issuingMessageId ??
			"";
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
			return taskUpdatedMetadataEffect(ctx, message, decision.tool.toolUseId);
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
		const known = ctx.tasks?.facts.get(message.task_id);
		const startedAt = known?.startedAt ?? (yield* Clock.currentTimeMillis);
		ctx.tasks?.facts.set(message.task_id, {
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
): Effect.Effect<Record<string, unknown>> {
	return Effect.sync(() => {
		ctx.tasks?.facts.set(message.task_id, {
			...ctx.tasks.facts.get(message.task_id),
			toolUseId,
			...(message.patch.is_backgrounded ? { background: true } : {}),
		});
		return claudeTaskUpdatedMetadata(message);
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
		ctx.tasks?.facts.set(taskId, {
			...ctx.tasks.facts.get(taskId),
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

/** The message a child's call was launched in, as its transcript was read. */
function childLaunchingMessageId(
	ctx: ClaudeSessionContext,
	childSessionId: string,
	toolUseId: string,
): string | undefined {
	return ctx.subagentTranscripts
		?.get(childSessionId)
		?.toolMessageIds?.get(toolUseId);
}

function childLinkMessageId(
	ctx: ClaudeSessionContext,
	{ issuer, issuingMessageId, toolUseId }: OpenChild,
): string {
	return issuer.kind === "parent"
		? (ctx.toolMessageIds?.get(toolUseId) ??
				issuingMessageId ??
				ctx.lastAssistantUuid ??
				"")
		: (childLaunchingMessageId(ctx, issuer.childSessionId, toolUseId) ??
				issuingMessageId ??
				"");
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

export function finalReadClaudeSubagentFeedEffect(
	deps: SubagentDeps,
	ctx: ClaudeSessionContext,
	decision: Extract<ClaudeOwnershipDecision, { kind: "final-read" }>,
	applyDecisions: (
		decisions: readonly ClaudeOwnershipDecision[],
	) => Effect.Effect<void, ClaudeAdapterError>,
): Effect.Effect<void> {
	return Effect.gen(function* () {
		// Taken before anything waits: a resume may start the task's next feed meanwhile.
		const poller = ctx.subagentPollers?.get(decision.taskId);
		if (poller) poller.active = false;
		ctx.subagentPollers?.delete(decision.taskId);
		// A finish or ownership teardown ends the child's work, even if the
		// final transcript is unavailable or the task never got a poller.
		yield* pushChildStatusEffect(ctx, decision.childSessionId, "idle");
		if (!poller) return;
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
		Effect.raceFirst(finalizationTimeoutEffect(deps, ctx)),
		Effect.catch((err) =>
			Effect.sync(() =>
				log.warn(
					`Claude subagent finalization failed for ${ctx.sessionId}: ${errorText(err)}`,
				),
			),
		),
		Effect.ensuring(stopRemainingSubagentFeedsEffect(ctx)),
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
