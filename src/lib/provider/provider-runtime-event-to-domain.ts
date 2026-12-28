import { randomUUID } from "node:crypto";
import { Option, Result, Schema } from "effect";
import { AttachmentSourceSchema } from "../contracts/attachment-ref.js";
import { ToolRefs } from "../contracts/browser.js";
import { getProviderDriver } from "../contracts/provider-instance.js";
import type { ProviderRuntimeEvent } from "../contracts/providers/provider-runtime-event.js";
import {
	type CanonicalEvent,
	type CanonicalToolInput,
	canonicalEvent,
	type EventId,
	type EventMetadata,
	type LiveEventType,
	MainThreadIdlePayloadSchema,
	type MessageRole,
	type MessageSnapshotPayload,
	PermissionAskedDetailsSchema,
	type PermissionDecision,
	QuestionAskedDetailsSchema,
	RunnerWriteOrigin,
	RunStartedPayloadSchema,
	SESSION_PERMISSION_MODES,
	SETTLED_TOOL_OUTCOME_VERSION,
	type SessionCreatedPayload,
	SessionGoalChangedPayloadSchema,
	type SessionPermissionModeValue,
	type SessionStatusValue,
	SessionUsageLimitedPayloadSchema,
	TaskEventPayloadSchema,
	TasksConfirmedPayloadSchema,
	TasksSnapshotPayloadSchema,
	ToolFileChangeSchema,
	ToolOutcomeSchema,
	type TurnCompletedPayload,
	type TurnEndedPayloadSchema,
	type TurnErrorPayload,
	type TurnModelResolvedPayload,
	TurnStartedPayloadSchema,
} from "../persistence/events.js";
import { isRecord } from "../utils.js";

export type ProviderRuntimeDomainMapperState = {
	readonly currentAssistantMessageIds: ReadonlyMap<string, string>;
	readonly itemMessageIds: ReadonlyMap<string, string>;
	readonly startedToolPartIds: ReadonlySet<string>;
	readonly promptIds?: ReadonlyMap<string, string>;
};

export const emptyProviderRuntimeDomainMapperState: ProviderRuntimeDomainMapperState =
	{
		currentAssistantMessageIds: new Map(),
		itemMessageIds: new Map(),
		startedToolPartIds: new Set(),
	};

export function translateProviderRuntimeEventToDomain(
	event: ProviderRuntimeEvent,
	state: ProviderRuntimeDomainMapperState = emptyProviderRuntimeDomainMapperState,
): {
	readonly events: readonly CanonicalEvent[];
	readonly state: ProviderRuntimeDomainMapperState;
} {
	const data = dataRecord(event);

	switch (event.type) {
		case "run.started": {
			const invalid = "A run acceptance requires its input and run ids";
			const started = decodeEvidence(
				RunStartedPayloadSchema,
				event.data,
				invalid,
			);
			if (!started.inputId || !started.requestedRunId || !event.runId)
				throw new TypeError(invalid);
			return singleEvent(event, state, "run.started", started);
		}
		case "workspace.changed":
			// Session Workspace validates moves and remains their only canonical writer.
			return {
				events:
					event.data.source === "start"
						? [
								canonicalEvent(
									"session.workspace_started",
									event.sessionId,
									{ sessionId: event.sessionId, path: event.data.path },
									eventOptions(event),
								),
							]
						: [],
				state,
			};

		case "message.removed": {
			return {
				events: [
					canonicalEvent(
						"message.removed",
						event.sessionId,
						{ messageId: messageIdFromData(event, data) },
						eventOptions(event),
					),
				],
				state,
			};
		}

		case "message.part.removed": {
			return {
				events: [
					canonicalEvent(
						"message.part.removed",
						event.sessionId,
						{
							messageId: messageIdFromData(event, data),
							partId: partIdFromData(event, data),
						},
						eventOptions(event),
					),
				],
				state,
			};
		}

		case "message.snapshot": {
			if (!isSnapshotPayload(event.data)) {
				throw new TypeError("Invalid OpenCode message snapshot");
			}
			return {
				events: [
					canonicalEvent(
						"message.snapshot",
						event.sessionId,
						event.data,
						eventOptions(event, SETTLED_TOOL_OUTCOME),
					),
				],
				state,
			};
		}

		case "message.created": {
			const messageId = messageIdFromData(event, data);
			const role = messageRole(data["role"]);
			const parentID =
				event.runId ||
				getProviderDriver(event.providerId)?.emitsMessageParentIds
					? stringField(data["parentID"])
					: undefined;
			const inputId = stringField(data["inputId"]);
			const nextState =
				role === "assistant"
					? withCurrentAssistantMessageId(event, state, messageId)
					: state;
			return {
				events: [
					canonicalEvent(
						"message.created",
						event.sessionId,
						{
							messageId,
							role,
							sessionId: stringField(data["sessionId"]) ?? event.sessionId,
							...(parentID ? { parentID } : {}),
							...(event.turnId ? { turnId: event.turnId } : {}),
							...(inputId ? { inputId } : {}),
							...(data["backfilled"] === true ? { backfilled: true } : {}),
						},
						eventOptions(event),
					),
				],
				state: nextState,
			};
		}

		case "text.delta": {
			const text = stringField(data["text"]) ?? "";
			const messageId = messageIdFromData(event, data);
			const partId = stringField(data["partId"]) ?? `${messageId}:text`;
			const partExists =
				state.itemMessageIds.get(partKey(event, partId)) === messageId;
			if (text === "" && partExists) return { events: [], state };
			return {
				events: [
					canonicalEvent(
						"text.delta",
						event.sessionId,
						{
							messageId,
							partId,
							text,
						},
						eventOptions(event),
					),
				],
				state: partExists
					? state
					: withItemMessageId(event, state, partId, messageId),
			};
		}

		case "thinking.start": {
			const partId = partIdFromData(event, data);
			const messageId = messageIdFromDataOrState(event, data, state);
			return {
				events: [
					canonicalEvent(
						"thinking.start",
						event.sessionId,
						{ messageId, partId },
						eventOptions(event),
					),
				],
				state: withItemMessageId(event, state, partId, messageId),
			};
		}

		case "thinking.delta": {
			const text = stringField(data["text"]) ?? "";
			const partId = partIdFromData(event, data);
			const messageId = messageIdForPart(event, data, state, partId);
			const partExists =
				state.itemMessageIds.get(partKey(event, partId)) === messageId;
			if (text === "" && partExists) return { events: [], state };
			return {
				events: [
					canonicalEvent(
						"thinking.delta",
						event.sessionId,
						{
							messageId,
							partId,
							text,
						},
						eventOptions(event),
					),
				],
				state: partExists
					? state
					: withItemMessageId(event, state, partId, messageId),
			};
		}

		case "thinking.end": {
			const partId = partIdFromData(event, data);
			return {
				events: [
					canonicalEvent(
						"thinking.end",
						event.sessionId,
						{
							messageId: messageIdForPart(event, data, state, partId),
							partId,
						},
						eventOptions(event),
					),
				],
				state,
			};
		}

		case "tool.started": {
			const partId = partIdFromData(event, data);
			const messageId = messageIdFromDataOrState(event, data, state);
			return {
				events: [
					toolStartedEvent(event, data, messageId, partId, event.eventId),
				],
				state: withStartedToolPartId(
					event,
					withItemMessageId(event, state, partId, messageId),
					partId,
				),
			};
		}

		case "tool.running": {
			const partId = partIdFromData(event, data);
			return {
				events: [
					canonicalEvent(
						"tool.running",
						event.sessionId,
						{
							messageId: messageIdForPart(event, data, state, partId),
							partId,
							...(isRecord(data["metadata"])
								? { metadata: data["metadata"] }
								: {}),
							// Refreshed input for tools whose args stream after tool.started
							...(isRecord(data["input"])
								? {
										input: normalizeToolInput(
											stringField(data["toolName"]) ?? "Unknown",
											data["input"],
										),
									}
								: {}),
							...(typeof data["callId"] === "string"
								? { callId: data["callId"] }
								: {}),
							...(typeof data["toolName"] === "string"
								? { toolName: data["toolName"] }
								: {}),
							...(data["result"] !== undefined
								? { result: data["result"] }
								: {}),
							...backgroundField(data),
						},
						eventOptions(event, SETTLED_TOOL_OUTCOME),
					),
				],
				state,
			};
		}

		case "tool.completed": {
			const partId = partIdFromData(event, data);
			const messageId = messageIdForPart(event, data, state, partId);
			const events: CanonicalEvent[] = [];
			const toolWasStarted = state.startedToolPartIds.has(
				partKey(event, partId),
			);
			if (!toolWasStarted) {
				events.push(
					toolStartedEvent(
						event,
						data,
						messageId,
						partId,
						`${event.eventId}:tool.started`,
					),
				);
			}
			events.push(
				canonicalEvent(
					"tool.completed",
					event.sessionId,
					{
						messageId,
						partId,
						result: data["result"] ?? "",
						...(Schema.is(ToolOutcomeSchema)(data["outcome"])
							? { outcome: data["outcome"] }
							: {}),
						...(data["fileChanges"] !== undefined
							? {
									fileChanges: Schema.decodeUnknownSync(
										Schema.Array(ToolFileChangeSchema),
									)(data["fileChanges"]),
								}
							: {}),
						...(Schema.is(ToolRefs)(data["refs"])
							? { refs: data["refs"] }
							: {}),
						...(isRecord(data["metadata"])
							? { metadata: data["metadata"] }
							: {}),
						// Refreshed input for tools whose args stream after tool.started.
						// On an orphan completion the input belongs to the synthesized
						// tool.started above instead.
						...(toolWasStarted && isRecord(data["input"])
							? {
									input: normalizeToolInput(
										stringField(data["toolName"]) ?? "Unknown",
										data["input"],
									),
								}
							: {}),
					},
					eventOptions(event, SETTLED_TOOL_OUTCOME),
				),
			);
			return {
				events,
				state: withStartedToolPartId(
					event,
					withItemMessageId(event, state, partId, messageId),
					partId,
				),
			};
		}

		case "file.attached": {
			const partId = partIdFromData(event, data);
			const filename = stringField(data["filename"]);
			return singleEvent(event, state, "file.attached", {
				messageId: messageIdForPart(event, data, state, partId),
				partId,
				mime: stringField(data["mime"]) ?? "",
				...(filename != null ? { filename } : {}),
				source: Schema.decodeUnknownSync(AttachmentSourceSchema)(
					data["source"],
				),
			});
		}

		case "turn.completed": {
			const continuationKind = data["continuationKind"];
			const updates = data["providerStateUpdates"];
			const providerStateUpdates = Array.isArray(updates)
				? updates.filter(
						(update): update is { key: string; value: string } =>
							isRecord(update) &&
							typeof update["key"] === "string" &&
							typeof update["value"] === "string",
					)
				: undefined;
			const cost = numberFieldValue(data["cost"]);
			const providerCostTotalUsd = numberFieldValue(
				data["providerCostTotalUsd"],
			);
			const providerSessionId = stringField(data["providerSessionId"]);
			const contextTokens = numberFieldValue(data["contextTokens"]);
			const tokens = tokensValue(data["tokens"]);
			const duration =
				numberFieldValue(data["duration"]) ??
				numberFieldValue(data["durationMs"]);
			const userMessageId = stringField(data["userMessageId"]);
			const payload = {
				messageId: messageIdFromDataOrState(event, data, state),
				...(continuationKind === "native-thread" ||
				continuationKind === "transcript-digest"
					? { continuationKind }
					: {}),
				...(providerStateUpdates ? { providerStateUpdates } : {}),
				...(userMessageId ? { userMessageId } : {}),
				...(cost != null ? { cost } : {}),
				...(providerCostTotalUsd != null ? { providerCostTotalUsd } : {}),
				...(providerSessionId != null ? { providerSessionId } : {}),
				...(contextTokens != null ? { contextTokens } : {}),
				...(tokens != null ? { tokens } : {}),
				...(duration != null ? { duration } : {}),
			} satisfies TurnCompletedPayload;
			return singleEvent(event, state, "turn.completed", payload);
		}

		case "turn.notice":
			return singleEvent(event, state, "turn.notice", {
				text: stringField(data["text"]) ?? "",
			});

		case "turn.error": {
			const code = stringField(data["code"]);
			const retryable = data["retryable"];
			const retryHandled = data["retryHandled"];
			const payload = {
				messageId: messageIdFromDataOrState(event, data, state),
				error:
					stringField(data["error"]) ??
					stringField(data["message"]) ??
					"Provider runtime error",
				...(code != null ? { code } : {}),
				...(typeof retryable === "boolean" ? { retryable } : {}),
				...(typeof retryHandled === "boolean" ? { retryHandled } : {}),
				...(typeof data["retryAt"] === "number"
					? { retryAt: data["retryAt"] }
					: {}),
			} satisfies TurnErrorPayload;
			return singleEvent(event, state, "turn.error", payload);
		}

		case "turn.interrupted": {
			// An empty ID targets a running turn that has no assistant message yet.
			return singleEvent(event, state, "turn.interrupted", {
				messageId:
					typeof data["messageId"] === "string"
						? data["messageId"]
						: messageIdFromDataOrState(event, data, state),
				...(typeof data["code"] === "string" ? { code: data["code"] } : {}),
				...(typeof data["reason"] === "string"
					? { reason: data["reason"] }
					: {}),
			});
		}

		case "turn.model_resolved": {
			const messageId = stringField(data["messageId"]);
			const requestedModel = stringField(data["requestedModel"]);
			const expectedModel = stringField(data["expectedModel"]);
			const payload = {
				...(messageId ? { messageId } : {}),
				...(requestedModel !== undefined ? { requestedModel } : {}),
				...(expectedModel !== undefined ? { expectedModel } : {}),
				actualModel: stringField(data["actualModel"]) ?? "",
			} satisfies TurnModelResolvedPayload;
			return singleEvent(event, state, "turn.model_resolved", payload);
		}

		case "session.usage_limited": {
			const decoded = Schema.decodeUnknownResult(
				SessionUsageLimitedPayloadSchema,
			)(event.data);
			if (Result.isFailure(decoded))
				throw new TypeError("Invalid usage limit signal");
			return singleEvent(
				event,
				state,
				"session.usage_limited",
				decoded.success,
			);
		}
		case "session.goal_changed": {
			const decoded = Schema.decodeUnknownResult(
				SessionGoalChangedPayloadSchema,
			)({
				...data,
				sessionId: event.sessionId,
			});
			if (Result.isFailure(decoded)) return { events: [], state };
			return singleEvent(event, state, "session.goal_changed", decoded.success);
		}

		case "session.permission_mode_changed": {
			const mode = stringField(data["mode"]);
			// Drop rather than coerce: the append would fail schema decode anyway,
			// and a coerced mode would misreport what the session is actually in.
			if (!isSessionPermissionMode(mode)) return { events: [], state };
			return singleEvent(event, state, "session.permission_mode_changed", {
				sessionId: stringField(data["sessionId"]) ?? event.sessionId,
				mode,
			});
		}

		case "session.created": {
			const sessionId = stringField(data["sessionId"]) ?? event.sessionId;
			// Creation must project into the stream whose death ingestion checks.
			if (sessionId !== event.sessionId) return { events: [], state };
			const parentId = stringField(data["parentId"]);
			const forkedFrom = stringField(data["forkedFrom"]);
			const driver = stringField(data["driver"]);
			const providerSessionId =
				stringField(data["providerSessionId"]) ??
				event.providerRefs.providerSessionId;
			const payload = {
				sessionId,
				title: stringField(data["title"]) ?? "Untitled",
				provider: stringField(data["provider"]) ?? event.providerId,
				...(driver != null ? { driver } : {}),
				...(parentId != null ? { parentId } : {}),
				...(forkedFrom != null ? { forkedFrom } : {}),
				...(providerSessionId != null ? { providerSessionId } : {}),
			} satisfies SessionCreatedPayload;
			return singleEvent(event, state, "session.created", payload);
		}

		case "session.deleted": {
			return singleEvent(event, state, "session.deleted", {
				sessionId: event.sessionId,
			});
		}

		case "session.renamed": {
			const title = stringField(data["title"]);
			if (title == null || title.length === 0) return { events: [], state };
			return singleEvent(event, state, "session.renamed", {
				sessionId: event.sessionId,
				title,
			});
		}

		case "session.status": {
			const status = sessionStatus(data["status"]);
			const message = data["message"];
			return singleEvent(event, state, "session.status", {
				sessionId: event.sessionId,
				status,
				...(event.turnId ? { turnId: event.turnId } : {}),
				...(typeof message === "string" ? { message } : {}),
			});
		}

		case "session.compaction": {
			const preTokens = numberFieldValue(data["preTokens"]);
			const postTokens = numberFieldValue(data["postTokens"]);
			return singleEvent(event, state, "session.compaction", {
				sessionId: event.sessionId,
				state: sessionCompactionState(data["state"]),
				detail: stringField(data["detail"]) ?? "Compaction update",
				...(preTokens != null ? { preTokens } : {}),
				...(postTokens != null ? { postTokens } : {}),
			});
		}

		case "session.provider_changed": {
			const oldProvider = stringField(data["oldProvider"]);
			const newProvider = stringField(data["newProvider"]);
			if (oldProvider == null || newProvider == null)
				return { events: [], state };
			return singleEvent(event, state, "session.provider_changed", {
				sessionId: event.sessionId,
				oldProvider,
				newProvider,
			});
		}

		case "permission.asked": {
			const prompt = promptIdentity(event, state, true);
			return singleEvent(event, prompt.state, "permission.asked", {
				...prompt.reference,
				sessionId: event.sessionId,
				toolName: stringField(data["toolName"]) ?? "Unknown",
				input: data["input"],
				...cardDetails(PermissionAskedDetailsSchema, data),
			});
		}

		case "permission.resolved": {
			return singleEvent(event, state, "permission.resolved", {
				...promptIdentity(event, state, false).reference,
				decision: permissionDecision(stringField(data["decision"]) ?? ""),
				...(data["resolvedBy"] === "auto"
					? { resolvedBy: "auto" as const }
					: {}),
			});
		}

		case "question.asked": {
			const prompt = promptIdentity(event, state, true);
			return singleEvent(event, prompt.state, "question.asked", {
				...prompt.reference,
				sessionId: event.sessionId,
				questions: data["questions"],
				...cardDetails(QuestionAskedDetailsSchema, data),
			});
		}

		case "question.resolved": {
			return singleEvent(event, state, "question.resolved", {
				...promptIdentity(event, state, false).reference,
				answers: isRecord(data["answers"]) ? data["answers"] : {},
			});
		}

		case "evidence.turn_started":
			return singleEvent(
				event,
				state,
				"evidence.turn_started",
				decodeEvidence(
					TurnStartedPayloadSchema,
					event.data,
					"Invalid turn start",
				),
			);

		case "evidence.turn_ended":
			return singleEvent(
				event,
				state,
				"evidence.turn_ended",
				turnEndedPayload(data),
			);

		case "evidence.main_thread_idle":
			return singleEvent(
				event,
				state,
				"evidence.main_thread_idle",
				decodeEvidence(
					MainThreadIdlePayloadSchema,
					event.data,
					"Invalid main thread idle",
				),
			);

		case "evidence.command_receipt": {
			const commandId = stringField(data["commandId"]);
			const receipt = data["state"];
			if (
				!commandId ||
				(receipt !== "queued" &&
					receipt !== "started" &&
					receipt !== "completed" &&
					receipt !== "cancelled")
			)
				throw new TypeError("Invalid native command receipt");
			return singleEvent(event, state, "evidence.command_receipt", {
				label: stringField(data["label"]) ?? "",
				commandId,
				state: receipt,
			});
		}

		case "evidence.tasks_snapshot":
			return singleEvent(
				event,
				state,
				"evidence.tasks_snapshot",
				decodeEvidence(
					TasksSnapshotPayloadSchema,
					event.data,
					"Invalid background task snapshot",
				),
			);

		case "evidence.tasks_confirmed":
			return singleEvent(
				event,
				state,
				"evidence.tasks_confirmed",
				decodeEvidence(
					TasksConfirmedPayloadSchema,
					event.data,
					"Invalid task confirmation",
				),
			);

		case "evidence.task_event":
			return singleEvent(
				event,
				state,
				"evidence.task_event",
				decodeEvidence(
					TaskEventPayloadSchema,
					event.data,
					"Invalid Task Run evidence",
				),
			);

		case "provider.alive":
			return singleEvent(event, state, "provider.alive", {});

		default: {
			const _exhaustive: never = event;
			return { events: [], state };
		}
	}
}

function turnEndedPayload(
	data: Record<string, unknown>,
): typeof TurnEndedPayloadSchema.Type {
	const result = isRecord(data["result"]) ? data["result"] : undefined;
	const outcome = result?.["outcome"];
	const code = stringField(result?.["code"]);
	return {
		label: stringField(data["label"]) ?? "",
		...(outcome === "completed" ||
		outcome === "error" ||
		outcome === "interrupted"
			? { result: { outcome, ...(code ? { code } : {}) } }
			: {}),
	};
}

function isSnapshotPayload(value: unknown): value is MessageSnapshotPayload {
	if (typeof value !== "object" || value === null) return false;
	if (!("messageId" in value) || typeof value.messageId !== "string")
		return false;
	if (!("digest" in value) || typeof value.digest !== "string") return false;
	if (
		!("message" in value) ||
		typeof value.message !== "object" ||
		value.message === null
	)
		return false;
	const message = value.message;
	return (
		"id" in message &&
		typeof message.id === "string" &&
		"parts" in message &&
		Array.isArray(message.parts)
	);
}

const sessionPermissionModes = new Set<string>(SESSION_PERMISSION_MODES);

function isSessionPermissionMode(
	value: string | undefined,
): value is SessionPermissionModeValue {
	return value != null && sessionPermissionModes.has(value);
}

/** Evidence the store keeps whole: a payload its schema rejects is a runner bug, so it throws. */
function decodeEvidence<A>(
	schema: Schema.Decoder<A>,
	data: unknown,
	invalid: string,
): A {
	const decoded = Schema.decodeUnknownResult(schema)(data);
	if (Result.isFailure(decoded)) throw new TypeError(invalid);
	return decoded.success;
}

/** What an approval card shows beyond the ask itself; none of it if malformed. */
function cardDetails<A>(
	schema: Schema.Decoder<A>,
	data: Record<string, unknown>,
): A | Record<never, never> {
	return Option.getOrElse(Schema.decodeUnknownOption(schema)(data), () => ({}));
}

function singleEvent<K extends LiveEventType>(
	event: ProviderRuntimeEvent,
	state: ProviderRuntimeDomainMapperState,
	type: K,
	data: Parameters<typeof canonicalEvent<K>>[2],
): {
	readonly events: readonly CanonicalEvent[];
	readonly state: ProviderRuntimeDomainMapperState;
} {
	return {
		events: [canonicalEvent(type, event.sessionId, data, eventOptions(event))],
		state,
	};
}

/** The set-only background mark a tool.started or tool.running carries (ADR-0017 3). */
const backgroundField = (data: Record<string, unknown>) =>
	data["background"] === true ? { background: true as const } : {};

function toolStartedEvent(
	event: ProviderRuntimeEvent,
	data: Record<string, unknown>,
	messageId: string,
	partId: string,
	eventId: string,
): CanonicalEvent {
	const toolName = stringField(data["toolName"]) ?? "Unknown";
	return canonicalEvent(
		"tool.started",
		event.sessionId,
		{
			messageId,
			partId,
			toolName,
			callId:
				stringField(data["callId"]) ??
				event.providerRefs.providerToolUseId ??
				partId,
			input: normalizeToolInput(toolName, data["input"]),
			...backgroundField(data),
		},
		eventOptions(event, SETTLED_TOOL_OUTCOME, eventId),
	);
}

/** Every adapter hands over a closed Tool Outcome (ADR-0017). */
const SETTLED_TOOL_OUTCOME: EventMetadata = {
	schemaVersion: SETTLED_TOOL_OUTCOME_VERSION,
};

function withCurrentAssistantMessageId(
	event: ProviderRuntimeEvent,
	state: ProviderRuntimeDomainMapperState,
	messageId: string,
): ProviderRuntimeDomainMapperState {
	const currentAssistantMessageIds = new Map(state.currentAssistantMessageIds);
	currentAssistantMessageIds.set(messageKey(event), messageId);
	return { ...state, currentAssistantMessageIds };
}

function withItemMessageId(
	event: ProviderRuntimeEvent,
	state: ProviderRuntimeDomainMapperState,
	partId: string,
	messageId: string,
): ProviderRuntimeDomainMapperState {
	const itemMessageIds = new Map(state.itemMessageIds);
	itemMessageIds.set(partKey(event, partId), messageId);
	return { ...state, itemMessageIds };
}

function withStartedToolPartId(
	event: ProviderRuntimeEvent,
	state: ProviderRuntimeDomainMapperState,
	partId: string,
): ProviderRuntimeDomainMapperState {
	const startedToolPartIds = new Set(state.startedToolPartIds);
	startedToolPartIds.add(partKey(event, partId));
	return { ...state, startedToolPartIds };
}

function currentMessageId(
	event: ProviderRuntimeEvent,
	state: ProviderRuntimeDomainMapperState,
): string {
	return (
		state.currentAssistantMessageIds.get(messageKey(event)) ??
		state.currentAssistantMessageIds.get(event.sessionId) ??
		event.providerRefs.providerMessageId ??
		event.eventId
	);
}

function messageIdForPart(
	event: ProviderRuntimeEvent,
	data: Record<string, unknown>,
	state: ProviderRuntimeDomainMapperState,
	partId: string,
): string {
	return (
		stringField(data["messageId"]) ??
		state.itemMessageIds.get(partKey(event, partId)) ??
		currentMessageId(event, state)
	);
}

function messageIdFromData(
	event: ProviderRuntimeEvent,
	data: Record<string, unknown>,
): string {
	return (
		stringField(data["messageId"]) ??
		event.providerRefs.providerMessageId ??
		event.eventId
	);
}

function messageIdFromDataOrState(
	event: ProviderRuntimeEvent,
	data: Record<string, unknown>,
	state: ProviderRuntimeDomainMapperState,
): string {
	return stringField(data["messageId"]) ?? currentMessageId(event, state);
}

function messageKey(event: ProviderRuntimeEvent): string {
	return event.turnId ? `${event.sessionId}:${event.turnId}` : event.sessionId;
}

export function partKey(event: ProviderRuntimeEvent, partId: string): string {
	return `${event.sessionId}:${event.turnId ?? ""}:${partId}`;
}

export function restoreRuntimeToolStart(
	event: ProviderRuntimeEvent,
	state: ProviderRuntimeDomainMapperState,
	partId: string,
	messageId: string,
): ProviderRuntimeDomainMapperState {
	return withStartedToolPartId(
		event,
		withItemMessageId(event, state, partId, messageId),
		partId,
	);
}

function partIdFromData(
	event: ProviderRuntimeEvent,
	data: Record<string, unknown>,
): string {
	return (
		stringField(data["partId"]) ??
		event.providerRefs.providerToolUseId ??
		event.providerRefs.providerMessageId ??
		event.eventId
	);
}

function eventOptions(
	event: ProviderRuntimeEvent,
	metadata?: EventMetadata,
	eventId: string = event.eventId,
): {
	eventId: EventId;
	metadata: EventMetadata;
	provider: string;
	createdAt: number;
} {
	return {
		eventId: eventId as EventId,
		metadata: { ...eventMetadata(event), ...metadata },
		provider: event.providerId,
		createdAt: parseCreatedAt(event.createdAt),
	};
}

function eventMetadata(event: ProviderRuntimeEvent): EventMetadata {
	// OpenCode compaction has no message id in its payload. Replay uses this
	// reference to attach the divider to the summary message.
	const providerMessageId =
		event.type === "session.compaction" && event.providerId === "opencode"
			? event.providerRefs.providerMessageId
			: undefined;
	return {
		...runtimeMetadata(event.metadata),
		...(event[RunnerWriteOrigin]
			? { [RunnerWriteOrigin]: event[RunnerWriteOrigin] }
			: {}),
		...(event.providerId === "codex"
			? {
					providerRefs: Object.fromEntries(
						Object.entries(event.providerRefs).filter(
							(entry): entry is [string, string] =>
								typeof entry[1] === "string",
						),
					),
					...(event.turnId ? { correlationId: event.turnId } : {}),
				}
			: {}),
		...(event.runId ? { runId: event.runId } : {}),
		// Only these two kinds have readers: projectors branch on opencode.rest,
		// and subagent persistence and its verify script on the transcript kind.
		...(event.rawSource.kind === "opencode.rest" ||
		event.rawSource.kind === "claude.subagent.transcript"
			? { rawSource: event.rawSource.kind }
			: {}),
		...(providerMessageId ? { providerRefs: { providerMessageId } } : {}),
	};
}

function runtimeMetadata(
	metadata: ProviderRuntimeEvent["metadata"],
): EventMetadata {
	if (!isRecord(metadata)) return {};
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(metadata)) {
		if (value !== undefined) result[key] = value;
	}
	return result;
}

function parseCreatedAt(createdAt: ProviderRuntimeEvent["createdAt"]): number {
	if (typeof createdAt === "number") return createdAt;
	const parsed = Date.parse(createdAt);
	return Number.isNaN(parsed) ? 0 : parsed;
}

function normalizeToolInput(
	toolName: string,
	input: unknown,
): CanonicalToolInput {
	if (!isRecord(input)) return { tool: "Unknown", name: toolName, raw: {} };
	const canonical = canonicalToolInput(input);
	if (canonical) return canonical;

	if (
		input["tool"] === "Task" &&
		typeof input["description"] === "string" &&
		typeof input["prompt"] === "string"
	) {
		return {
			tool: "Task",
			description: input["description"],
			prompt: input["prompt"],
			...(typeof input["subagentType"] === "string"
				? { subagentType: input["subagentType"] }
				: {}),
		};
	}

	if (input["tool"] === "Bash" && typeof input["command"] === "string") {
		return {
			tool: "Bash",
			command: input["command"],
			...(typeof input["workingDirectory"] === "string"
				? { workingDirectory: input["workingDirectory"] }
				: {}),
			...(typeof input["description"] === "string"
				? { description: input["description"] }
				: {}),
			...(typeof input["timeoutMs"] === "number"
				? { timeoutMs: input["timeoutMs"] }
				: {}),
		};
	}

	if (toolName === "Bash" && typeof input["command"] === "string") {
		return {
			tool: "Bash",
			command: input["command"],
			...(typeof input["description"] === "string"
				? { description: input["description"] }
				: {}),
			...(typeof input["timeoutMs"] === "number"
				? { timeoutMs: input["timeoutMs"] }
				: {}),
			...(typeof input["timeout_ms"] === "number"
				? { timeoutMs: input["timeout_ms"] }
				: {}),
		};
	}

	return { tool: "Unknown", name: toolName, raw: input };
}

function canonicalToolInput(
	input: Record<string, unknown>,
): CanonicalToolInput | undefined {
	if (
		input["tool"] === "Patch" &&
		typeof input["patch"] === "string" &&
		Array.isArray(input["filePaths"]) &&
		input["filePaths"].every((path): path is string => typeof path === "string")
	) {
		return {
			tool: "Patch",
			patch: input["patch"],
			filePaths: input["filePaths"],
		};
	}
	if (input["tool"] === "Read" && typeof input["filePath"] === "string") {
		return {
			tool: "Read",
			filePath: input["filePath"],
			...(typeof input["offset"] === "number"
				? { offset: input["offset"] }
				: {}),
			...(typeof input["limit"] === "number" ? { limit: input["limit"] } : {}),
		};
	}
	if (input["tool"] === "Edit" && typeof input["filePath"] === "string") {
		return {
			tool: "Edit",
			filePath: input["filePath"],
			oldString:
				typeof input["oldString"] === "string" ? input["oldString"] : "",
			newString:
				typeof input["newString"] === "string" ? input["newString"] : "",
			...(typeof input["replaceAll"] === "boolean"
				? { replaceAll: input["replaceAll"] }
				: {}),
		};
	}
	if (input["tool"] === "Write" && typeof input["filePath"] === "string") {
		return {
			tool: "Write",
			filePath: input["filePath"],
			content: typeof input["content"] === "string" ? input["content"] : "",
		};
	}
	if (input["tool"] === "Grep" && typeof input["pattern"] === "string") {
		return {
			tool: "Grep",
			pattern: input["pattern"],
			...(typeof input["path"] === "string" ? { path: input["path"] } : {}),
			...(typeof input["include"] === "string"
				? { include: input["include"] }
				: {}),
			...(typeof input["fileType"] === "string"
				? { fileType: input["fileType"] }
				: {}),
		};
	}
	if (input["tool"] === "Glob" && typeof input["pattern"] === "string") {
		return {
			tool: "Glob",
			pattern: input["pattern"],
			...(typeof input["path"] === "string" ? { path: input["path"] } : {}),
		};
	}
	if (input["tool"] === "WebFetch" && typeof input["url"] === "string") {
		return {
			tool: "WebFetch",
			url: input["url"],
			...(typeof input["prompt"] === "string"
				? { prompt: input["prompt"] }
				: {}),
		};
	}
	if (input["tool"] === "WebSearch" && typeof input["query"] === "string") {
		return { tool: "WebSearch", query: input["query"] };
	}
	if (
		input["tool"] === "Task" &&
		typeof input["description"] === "string" &&
		typeof input["prompt"] === "string"
	) {
		return {
			tool: "Task",
			description: input["description"],
			prompt: input["prompt"],
			...(typeof input["subagentType"] === "string"
				? { subagentType: input["subagentType"] }
				: {}),
		};
	}
	if (input["tool"] === "LSP" && typeof input["operation"] === "string") {
		return {
			tool: "LSP",
			operation: input["operation"],
			...(typeof input["filePath"] === "string"
				? { filePath: input["filePath"] }
				: {}),
		};
	}
	if (input["tool"] === "Skill" && typeof input["name"] === "string") {
		return { tool: "Skill", name: input["name"] };
	}
	if (input["tool"] === "AskUserQuestion") {
		return {
			tool: "AskUserQuestion",
			questions: input["questions"],
			...(input["delivery"] === "async" ? { delivery: "async" as const } : {}),
		};
	}
	if (
		input["tool"] === "Unknown" &&
		typeof input["name"] === "string" &&
		isRecord(input["raw"])
	) {
		return { tool: "Unknown", name: input["name"], raw: input["raw"] };
	}
	return undefined;
}

function dataRecord(event: ProviderRuntimeEvent): Record<string, unknown> {
	return isRecord(event.data) ? event.data : {};
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberFieldValue(value: unknown): number | undefined {
	return typeof value === "number" ? value : undefined;
}

export function requestId(
	event: ProviderRuntimeEvent,
	data: Record<string, unknown>,
): string {
	return (
		stringField(data["id"]) ??
		event.providerRefs.providerRequestId ??
		event.providerRefs.providerToolUseId ??
		event.eventId
	);
}

/** Provider ids are meaningful only within the process that issued them. */
export function promptKey(event: ProviderRuntimeEvent): string {
	return JSON.stringify([
		event.sessionId,
		event.providerRefs.providerProcessId ?? event.providerId,
		requestId(event, dataRecord(event)),
	]);
}

function promptIdentity(
	event: ProviderRuntimeEvent,
	state: ProviderRuntimeDomainMapperState,
	asked: boolean,
) {
	const providerRequestId = requestId(event, dataRecord(event));
	const providerProcessId = event.providerRefs.providerProcessId;
	const key = promptKey(event);
	const existing = state.promptIds?.get(key);
	const id = existing ?? (asked ? randomUUID() : providerRequestId);
	return {
		reference: {
			id,
			providerRequestId,
			...(providerProcessId ? { providerProcessId } : {}),
		},
		state:
			asked && !existing
				? { ...state, promptIds: new Map(state.promptIds).set(key, id) }
				: state,
	};
}

function permissionDecision(decision: string): PermissionDecision {
	const normalized = decision.trim().toLowerCase();
	if (normalized === "always") return "always";
	if (
		normalized === "once" ||
		normalized === "allow" ||
		normalized === "allowed"
	) {
		return "once";
	}
	return "reject";
}

function messageRole(value: unknown): MessageRole {
	return value === "user" ? "user" : "assistant";
}

function sessionStatus(value: unknown): SessionStatusValue {
	if (value === "busy" || value === "retry" || value === "error") return value;
	return "idle";
}

function sessionCompactionState(
	value: unknown,
): "started" | "completed" | "failed" {
	if (value === "completed" || value === "failed") return value;
	return "started";
}

function tokensValue(value: unknown):
	| {
			input?: number;
			output?: number;
			cacheRead?: number;
			cacheWrite?: number;
			contextWindow?: number;
	  }
	| undefined {
	if (!isRecord(value)) return undefined;
	const tokens: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		contextWindow?: number;
	} = {};
	if (typeof value["input"] === "number") tokens.input = value["input"];
	if (typeof value["output"] === "number") tokens.output = value["output"];
	if (typeof value["cacheRead"] === "number")
		tokens.cacheRead = value["cacheRead"];
	if (typeof value["cacheWrite"] === "number")
		tokens.cacheWrite = value["cacheWrite"];
	if (typeof value["contextWindow"] === "number")
		tokens.contextWindow = value["contextWindow"];
	return Object.keys(tokens).length > 0 ? tokens : undefined;
}
