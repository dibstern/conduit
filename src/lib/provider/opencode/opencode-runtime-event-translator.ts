import { Schema } from "effect";
import { AttachmentSourceSchema } from "../../contracts/attachment-ref.js";
import type { ProviderRuntimeEvent } from "../../contracts/providers/provider-runtime-event.js";
import { createLogger, type Logger } from "../../logger.js";
import {
	createEventId,
	type SessionStatusValue,
} from "../../persistence/events.js";
import { isRecord } from "../../utils.js";
import { conduitToolRefs } from "../conduit-tools.js";
import { MonotoneText } from "../monotone-text.js";
import { formatRetryMessage, mapToolName } from "./event-translator.js";
import { normalizeToolInput } from "./normalize-tool-input.js";
import type { SSEEvent } from "./opencode-events.js";
import {
	isMessageCreatedEvent,
	isMessageRemovedEvent,
	isMessageUpdatedEvent,
	isPartDeltaEvent,
	isPartRemovedEvent,
	isPartUpdatedEvent,
	isPermissionAskedEvent,
	isPermissionRepliedEvent,
	isQuestionAskedEvent,
	isSessionErrorEvent,
	isSessionStatusEvent,
	sessionErrorText,
} from "./opencode-events.js";
import {
	completedCompactionEvent,
	type FileReadEcho,
	fileReadEcho,
} from "./opencode-history-backfill.js";
import { isOpenCodeForkSeed } from "./opencode-input-message-id.js";
import { openCodeToolFileChanges } from "./opencode-tool-file-changes.js";

interface TrackedPart {
	readonly messageId: string;
	readonly type: string;
	readonly status?: string;
	readonly thinkingStarted?: boolean;
	/** Tool parts only: the input delivered downstream so far was empty (args stream late, e.g. skill). */
	readonly toolInputEmpty?: boolean;
	/** Hidden on every update: the file part that follows carries the file. */
	readonly fileReadEcho?: FileReadEcho;
}

const defaultLog = createLogger("opencode-runtime-event-translator");

/** One session's translation state: the messages already announced, what is
 *  known about each part, and the text already emitted for it. It is a value so
 *  a caller can translate into a fork and keep the fork only once the events it
 *  produced are durable — a batch that rolled back must translate again. */
export interface SessionTranslation {
	droppedRewrite: boolean;
	status: string | undefined;
	/** Why OpenCode is retrying the current turn, until the model produces
	 *  output. A retry is never persisted, so a turn that ends while this is
	 *  set would otherwise leave no trace of why it produced nothing. */
	retryReason: string | undefined;
	compaction:
		| {
				messageId: string | undefined;
				state: "started" | "failed";
		  }
		| undefined;
	/** The reconnect generation this copy was forked from. A fork translated
	 *  before a reconnect may not restore the announcements that reconnect
	 *  deliberately discarded. */
	readonly epoch: number;
	readonly parts: Map<string, TrackedPart>;
	readonly seenMessages: Set<string>;
	/** Text already emitted per part. Owns what used to be an emitted-character
	 *  count: a count can only answer "is there more?", and answering it by
	 *  length is what let a rewritten part splice. */
	readonly emitted: MonotoneText;
}

export class OpenCodeRuntimeEventTranslator {
	private readonly committed = new Map<string, SessionTranslation>();
	/** Bumped by every reconnect. A number rather than a lock: it is written and
	 *  read synchronously, so no fiber can observe it half-applied and a reset
	 *  cannot interleave with a translation that is already in flight. */
	private epoch = 0;

	constructor(
		private readonly log: Logger = defaultLog,
		/** The send a new user message echo belongs to, if the adapter knows. */
		private readonly inputIdForUserEcho?: (
			sessionId: string,
			messageId: string,
			compaction?: boolean,
		) => string | undefined,
	) {}

	private userEchoInputId(
		sessionId: string,
		messageId: string,
	): { inputId?: string } {
		const inputId = this.inputIdForUserEcho?.(sessionId, messageId);
		return inputId ? { inputId } : {};
	}

	/** Translate and keep what was learned. Callers that persist the events must
	 *  use `forkSession`/`translateInto`/`commitSession` instead, so translation
	 *  state advances only when the events it produced do. */
	translate(
		event: SSEEvent,
		sessionId: string | undefined,
	): ProviderRuntimeEvent[] | null {
		if (!sessionId) return null;
		const working = this.forkSession(sessionId);
		const events = this.translateInto(event, sessionId, working);
		this.commitSession(sessionId, working);
		return events;
	}

	/** A working copy of a session's committed translation state. */
	forkSession(sessionId: string): SessionTranslation {
		const committed = this.committed.get(sessionId);
		return {
			droppedRewrite: false,
			status: committed?.status,
			retryReason: committed?.retryReason,
			compaction: committed?.compaction,
			epoch: this.epoch,
			parts: new Map(committed?.parts),
			seenMessages: new Set(committed?.seenMessages),
			emitted: committed?.emitted.clone() ?? new MonotoneText(),
		};
	}

	/** Make a working copy the session's state. A copy forked before a reconnect
	 *  keeps its text and compaction state: emitted outcomes are durable, but
	 *  the announcements the reconnect dropped must stay dropped. */
	commitSession(sessionId: string, state: SessionTranslation): void {
		this.committed.set(
			sessionId,
			state.epoch === this.epoch
				? state
				: {
						droppedRewrite: false,
						status: state.status,
						retryReason: state.retryReason,
						compaction: state.compaction,
						epoch: this.epoch,
						parts: new Map(),
						seenMessages: new Set(),
						emitted: state.emitted,
					},
		);
	}

	translateInto(
		event: SSEEvent,
		sessionId: string,
		state: SessionTranslation,
	): ProviderRuntimeEvent[] | null {
		const props = event.properties as {
			messageID?: unknown;
			part?: { messageID?: unknown } | null;
			info?: { id?: unknown } | null;
			message?: { id?: unknown } | null;
		};
		if (
			isOpenCodeForkSeed(
				props.messageID ??
					props.part?.messageID ??
					props.info?.id ??
					props.message?.id,
			)
		)
			return null;
		if (isMessageCreatedEvent(event)) {
			return this.translateMessageCreated(event, sessionId, state);
		}
		if (isMessageRemovedEvent(event)) {
			state.seenMessages.delete(event.properties.messageID);
			for (const [partId, part] of state.parts) {
				if (part.messageId !== event.properties.messageID) continue;
				state.parts.delete(partId);
				state.emitted.forget(partId);
			}
			return [
				opencodeRuntimeEvent("message.removed", sessionId, event, {
					messageId: event.properties.messageID,
				}),
			];
		}
		if (isPartRemovedEvent(event)) {
			state.parts.delete(event.properties.partID);
			state.emitted.forget(event.properties.partID);
			return [
				opencodeRuntimeEvent("message.part.removed", sessionId, event, {
					messageId: event.properties.messageID,
					partId: event.properties.partID,
				}),
			];
		}
		if (isPartDeltaEvent(event)) {
			state.retryReason = undefined;
			return this.translatePartDelta(event, sessionId, state);
		}
		if (isPartUpdatedEvent(event)) {
			// An aborted turn still writes a snapshot patch; only model output
			// means the retry recovered.
			const partType = event.properties.part?.type;
			if (
				partType === "text" ||
				partType === "reasoning" ||
				partType === "tool"
			)
				state.retryReason = undefined;
			return this.translatePartUpdated(event, sessionId, state);
		}
		if (isMessageUpdatedEvent(event)) {
			return this.translateMessageUpdated(event, sessionId, state);
		}
		if (isSessionStatusEvent(event)) {
			const status = event.properties.status?.type;
			if (
				status === "busy" &&
				state.status !== "busy" &&
				state.compaction?.state !== "started"
			) {
				state.compaction = undefined;
			}
			state.status = status;
			if (event.properties.status?.type === "retry")
				state.retryReason = event.properties.status.message;
			return this.translateSessionStatus(event, sessionId);
		}
		if (isSessionErrorEvent(event)) {
			state.retryReason = undefined;
			const events = this.translateSessionError(event, sessionId) ?? [];
			if (state.compaction?.state === "started") {
				state.compaction = { ...state.compaction, state: "failed" };
				events.unshift(
					opencodeRuntimeEvent("session.compaction", sessionId, event, {
						sessionId,
						state: "failed",
						detail: `Compaction failed: ${sessionErrorText(event.properties.error)}`,
					}),
				);
			}
			return events;
		}
		if (
			event.type === "session.compacted" ||
			event.type === "session.next.compaction.started" ||
			event.type === "session.next.compaction.delta" ||
			event.type === "session.next.compaction.ended"
		) {
			return this.translateCompaction(event, sessionId, state);
		}
		if (isPermissionAskedEvent(event)) {
			return this.translatePermissionAsked(event, sessionId);
		}
		if (isPermissionRepliedEvent(event)) {
			return this.translatePermissionReplied(event, sessionId);
		}
		if (isQuestionAskedEvent(event)) {
			return this.translateQuestionAsked(event, sessionId);
		}
		if (
			event.type === "question.replied" ||
			event.type === "question.rejected"
		) {
			const requestId = event.properties["requestID"];
			if (typeof requestId !== "string") return null;
			const answers = event.properties["answers"];
			return [
				opencodeRuntimeEvent("question.resolved", sessionId, event, {
					id: requestId,
					answers: Array.isArray(answers)
						? Object.fromEntries(
								answers.map((answer, index) => [String(index), answer]),
							)
						: {},
				}),
			];
		}
		if (event.type === "session.updated") {
			return this.translateSessionUpdated(event, sessionId);
		}
		if (event.type === "session.deleted") {
			return [
				opencodeRuntimeEvent("session.deleted", sessionId, event, {
					sessionId,
				}),
			];
		}

		return null;
	}

	/** Announce every message and part again, because a reconnected stream may
	 *  have dropped the events that explain them. Preserve the text and
	 *  compaction state so reconnect does not lose work in progress.
	 *  Announcements are idempotent upserts. */
	resetAnnouncements(): void {
		this.epoch++;
		for (const [sessionId, state] of this.committed) {
			this.committed.set(sessionId, {
				droppedRewrite: false,
				status: state.status,
				retryReason: state.retryReason,
				compaction: state.compaction,
				epoch: this.epoch,
				parts: new Map(),
				seenMessages: new Set(),
				emitted: state.emitted,
			});
		}
	}

	private translateCompaction(
		event: SSEEvent,
		sessionId: string,
		state: SessionTranslation,
		partMessageId?: string,
	): ProviderRuntimeEvent[] | null {
		// Lifecycle endings do not prove that the summary succeeded. Only its
		// completed assistant message produces the durable outcome.
		if (
			event.type === "session.compacted" ||
			event.type === "session.next.compaction.ended"
		)
			return null;
		const messageId =
			partMessageId ??
			("messageID" in event.properties
				? stringField(event.properties.messageID)
				: undefined);
		if (!messageId) return null;
		const inputId = partMessageId
			? this.inputIdForUserEcho?.(sessionId, messageId, true)
			: undefined;
		const events = inputId
			? [
					opencodeRuntimeEvent("message.created", sessionId, event, {
						messageId,
						role: "user",
						sessionId,
						inputId,
					}),
				]
			: [];
		if (
			state.compaction?.messageId === messageId &&
			state.compaction.state === "started"
		)
			return events.length ? events : null;
		state.compaction = { messageId, state: "started" };
		return [
			...events,
			opencodeRuntimeEvent("session.compaction", sessionId, event, {
				sessionId,
				state: "started",
				detail: "Compacting conversation…",
			}),
		];
	}

	/** What a refreshed part may still emit, or null when it may emit nothing.
	 *  A part whose text no longer extends what was already sent was rewritten
	 *  upstream: report it and send nothing, because slicing it at the old
	 *  length is what splices the tail of one text onto another. */
	private emittableSuffix(
		state: SessionTranslation,
		sessionId: string,
		partId: string,
		partText: string,
		kind: "text" | "reasoning",
	): string | null {
		const offer = state.emitted.offer(partId, partText);
		if (offer.kind === "emit") return offer.suffix;
		if (offer.kind === "diverged") {
			state.droppedRewrite = true;
			this.log.warn(
				`opencode ${kind} part no longer extends the text already sent; dropping it`,
				{
					sessionId,
					partId,
					emittedCharacters: offer.accepted.length,
					receivedCharacters: partText.length,
				},
			);
		}
		return null;
	}

	private markMessageSeen(
		state: SessionTranslation,
		messageId: string,
	): boolean {
		if (state.seenMessages.has(messageId)) return false;
		state.seenMessages.add(messageId);
		return true;
	}

	private translateMessageCreated(
		event: SSEEvent,
		sessionId: string,
		state: SessionTranslation,
	): ProviderRuntimeEvent[] | null {
		if (!isMessageCreatedEvent(event)) return null;
		const props = event.properties;
		const msg = props.info ?? props.message;
		const role = msg?.role;
		if (role !== "user" && role !== "assistant") return null;
		const parentID = role === "assistant" ? msg?.parentID : undefined;

		const messageId = props.messageID ?? "";
		if (!this.markMessageSeen(state, messageId)) return null;
		return [
			opencodeRuntimeEvent("message.created", sessionId, event, {
				messageId,
				role,
				sessionId,
				...(parentID ? { parentID } : {}),
				...(role === "user" ? this.userEchoInputId(sessionId, messageId) : {}),
			}),
		];
	}

	private translatePartDelta(
		event: SSEEvent,
		sessionId: string,
		state: SessionTranslation,
	): ProviderRuntimeEvent[] | null {
		if (!isPartDeltaEvent(event)) return null;
		const props = event.properties;
		const messageId = props.messageID ?? "";
		const partId = props.partID;
		const parts = state.parts;
		const tracked = parts.get(partId);

		if (tracked?.type === "reasoning") {
			parts.set(
				partId,
				trackedPart(
					tracked.type,
					tracked.status,
					tracked.thinkingStarted,
					undefined,
					messageId,
				),
			);
			if (props.delta === "") return null;
			return [
				opencodeRuntimeEvent("thinking.delta", sessionId, event, {
					messageId,
					partId,
					text: state.emitted.append(partId, props.delta),
				}),
			];
		}

		if (props.field === "text" || props.field === "reasoning") {
			parts.set(
				partId,
				trackedPart(
					tracked?.type ?? props.field,
					tracked?.status,
					tracked?.thinkingStarted,
					undefined,
					messageId,
				),
			);
			if (props.delta === "" && tracked !== undefined) return null;
			return [
				opencodeRuntimeEvent("text.delta", sessionId, event, {
					messageId,
					partId,
					text: state.emitted.append(partId, props.delta),
				}),
			];
		}

		return null;
	}

	private translatePartUpdated(
		event: SSEEvent,
		sessionId: string,
		state: SessionTranslation,
	): ProviderRuntimeEvent[] | null {
		if (!isPartUpdatedEvent(event)) return null;
		const props = event.properties;
		const rawPart = props.part;
		if (!rawPart?.type) return null;

		const partId = props.partID ?? rawPart.id ?? "";
		// SDK 1.17.18 EventMessagePartUpdated.properties = { part, delta? }; the
		// message id lives on the part, not at the top level (same as part id).
		const messageId = rawPart.messageID ?? props.messageID ?? "";
		const parts = state.parts;
		const existing = parts.get(partId);
		const partText =
			"text" in rawPart && typeof rawPart.text === "string"
				? rawPart.text
				: undefined;

		const echo = existing
			? existing.fileReadEcho
			: fileReadEcho(
					{ ...rawPart, text: partText },
					[...parts.values()]
						.filter((part) => part.messageId === messageId)
						.at(-1)?.fileReadEcho,
				);
		if (echo) {
			parts.set(partId, { type: rawPart.type, messageId, fileReadEcho: echo });
			return null;
		}

		parts.set(
			partId,
			trackedPart(
				rawPart.type,
				rawPart.state?.status,
				existing?.thinkingStarted,
				existing?.toolInputEmpty,
				messageId,
			),
		);
		if (rawPart.type === "compaction") {
			if (existing?.type === "compaction") return null;
			return this.translateCompaction(event, sessionId, state, messageId);
		}

		if (rawPart.type === "reasoning") {
			const events: ProviderRuntimeEvent[] = [];
			if (!existing?.thinkingStarted) {
				parts.set(
					partId,
					trackedPart(
						rawPart.type,
						rawPart.state?.status,
						true,
						undefined,
						messageId,
					),
				);
				events.push(
					opencodeRuntimeEvent("thinking.start", sessionId, event, {
						messageId,
						partId,
					}),
				);
			}
			const suffix =
				partText == null
					? null
					: this.emittableSuffix(
							state,
							sessionId,
							partId,
							partText,
							"reasoning",
						);
			if (suffix != null) {
				events.push(
					opencodeRuntimeEvent("thinking.delta", sessionId, event, {
						messageId,
						partId,
						text: suffix,
					}),
				);
			}
			if (rawPart.time?.end != null) {
				events.push(
					opencodeRuntimeEvent("thinking.end", sessionId, event, {
						messageId,
						partId,
					}),
				);
			}
			return events.length > 0 ? events : null;
		}

		if (rawPart.type === "text" && partText != null) {
			const suffix = this.emittableSuffix(
				state,
				sessionId,
				partId,
				partText,
				"text",
			);
			if (suffix != null || (existing === undefined && partText === "")) {
				return [
					{
						...opencodeRuntimeEvent("text.delta", sessionId, event, {
							messageId,
							partId,
							text: suffix ?? "",
						}),
						...(("synthetic" in rawPart && rawPart.synthetic === true) ||
						("ignored" in rawPart && rawPart.ignored === true)
							? { metadata: { synthetic: true } }
							: {}),
					},
				];
			}
		}

		if (rawPart.type === "tool") {
			const status = rawPart.state?.status;
			const toolName = mapToolName(rawPart.tool ?? "");
			const callId = rawPart.callID ?? partId;
			const metadata = isPlainObject(rawPart.state?.metadata)
				? rawPart.state.metadata
				: undefined;
			// Some tools (e.g. skill) stream input args after the part is first
			// seen, so tool.started can capture an empty input. Track that and
			// attach the refreshed input to the next lifecycle event once the
			// args arrive — never for tools whose input was complete at start.
			const hasInput =
				isPlainObject(rawPart.state?.input) &&
				Object.keys(rawPart.state.input).length > 0;
			const inputRefreshed = existing?.toolInputEmpty === true && hasInput;
			const stillEmpty = existing
				? existing.toolInputEmpty === true && !inputRefreshed
				: !hasInput;
			const setTracked = (toolInputEmpty: boolean) =>
				parts.set(
					partId,
					trackedPart(
						"tool",
						rawPart.state?.status,
						existing?.thinkingStarted,
						toolInputEmpty,
						messageId,
					),
				);

			if (status === "pending") {
				setTracked(stillEmpty);
				return [
					opencodeRuntimeEvent("tool.started", sessionId, event, {
						messageId,
						partId,
						toolName,
						callId,
						input: normalizeToolInput(toolName, rawPart.state?.input),
					}),
				];
			}

			if (status === "running") {
				setTracked(stillEmpty);
				const events: ProviderRuntimeEvent[] = [];
				if (!existing) {
					events.push(
						opencodeRuntimeEvent("tool.started", sessionId, event, {
							messageId,
							partId,
							toolName,
							callId,
							input: normalizeToolInput(toolName, rawPart.state?.input),
						}),
					);
				}
				events.push(
					opencodeRuntimeEvent("tool.running", sessionId, event, {
						messageId,
						partId,
						...(metadata ? { metadata } : {}),
						...(inputRefreshed
							? {
									input: normalizeToolInput(toolName, rawPart.state?.input),
									callId,
									toolName,
								}
							: {}),
					}),
				);
				return events;
			}

			if (status === "completed" || status === "error") {
				const fileChanges =
					status === "completed"
						? openCodeToolFileChanges(
								normalizeToolInput(toolName, rawPart.state?.input),
								metadata,
							)
						: [];
				setTracked(stillEmpty);
				const duration =
					rawPart.time?.end && rawPart.time?.start
						? rawPart.time.end - rawPart.time.start
						: 0;
				// First seen already settled (attached mid-tool, or a backfill of
				// final state): announce it like the running branch does, or the
				// domain mapper invents an orphan "Unknown" tool.started.
				return [
					...(existing
						? []
						: [
								opencodeRuntimeEvent("tool.started", sessionId, event, {
									messageId,
									partId,
									toolName,
									callId,
									input: normalizeToolInput(toolName, rawPart.state?.input),
								}),
							]),
					opencodeRuntimeEvent("tool.completed", sessionId, event, {
						messageId,
						partId,
						result:
							status === "error"
								? (rawPart.state?.error ?? "Unknown error")
								: (rawPart.state?.output ?? ""),
						// OpenCode's status owns the outcome; its private metadata is opaque.
						outcome: status === "error" ? "failed" : "succeeded",
						duration,
						...(fileChanges.length > 0 ? { fileChanges } : {}),
						// The output is the text alone; the screenshots' data URLs in
						// state.attachments are never read.
						...(status === "completed"
							? conduitToolRefs(toolName, rawPart.state?.output)
							: {}),
						...(metadata ? { metadata } : {}),
						...(inputRefreshed
							? { input: normalizeToolInput(toolName, rawPart.state?.input) }
							: {}),
					}),
				];
			}
		}

		if (rawPart.type === "file" && !existing) {
			if (typeof rawPart.mime !== "string") {
				return null;
			}
			const source = Schema.decodeUnknownSync(AttachmentSourceSchema)(
				rawPart.source ?? { url: rawPart.url },
			);
			return [
				opencodeRuntimeEvent("file.attached", sessionId, event, {
					messageId,
					partId,
					mime: rawPart.mime,
					...(typeof rawPart.filename === "string"
						? { filename: rawPart.filename }
						: {}),
					source,
				}),
			];
		}

		return null;
	}

	private translateMessageUpdated(
		event: SSEEvent,
		sessionId: string,
		state: SessionTranslation,
	): ProviderRuntimeEvent[] | null {
		if (!isMessageUpdatedEvent(event)) return null;
		const msg = event.properties.info ?? event.properties.message;
		if (!msg || (msg.role !== "user" && msg.role !== "assistant")) return null;

		const messageId = msg.id ?? "";
		const events: ProviderRuntimeEvent[] = [];
		if (this.markMessageSeen(state, messageId)) {
			events.push({
				...opencodeRuntimeEvent("message.created", sessionId, event, {
					messageId,
					role: msg.role,
					sessionId,
					...(msg.role === "assistant" && msg.parentID
						? { parentID: msg.parentID }
						: {}),
					...(msg.role === "user"
						? this.userEchoInputId(sessionId, messageId)
						: {}),
				}),
				// Keep receipt time for session activity; message provenance uses provider time.
				...(msg.time?.created !== undefined
					? { metadata: { providerCreatedAt: msg.time.created } }
					: {}),
			});
		}

		if (msg.role === "user" || msg.time?.completed == null) {
			return events.length > 0 ? events : null;
		}

		const tokens: {
			input?: number;
			output?: number;
			cacheRead?: number;
			cacheWrite?: number;
			contextWindow?: number;
		} = {};
		if (msg.tokens?.input != null) tokens.input = msg.tokens.input;
		if (msg.tokens?.output != null) tokens.output = msg.tokens.output;
		if (msg.tokens?.cache?.read != null)
			tokens.cacheRead = msg.tokens.cache.read;
		if (msg.tokens?.cache?.write != null)
			tokens.cacheWrite = msg.tokens.cache.write;
		if (msg.tokens?.contextWindow != null)
			tokens.contextWindow = msg.tokens.contextWindow;

		const duration =
			msg.time?.completed && msg.time?.created
				? msg.time.completed - msg.time.created
				: undefined;
		const data: {
			messageId: string;
			cost?: number;
			tokens?: typeof tokens;
			duration?: number;
			contextTokens?: number;
		} = { messageId };
		// A summary's usage describes the discarded context, not its replacement.
		// Clear the gauge until a normal assistant response measures it again.
		const compaction = completedCompactionEvent(sessionId, msg, {
			kind: "opencode.sse",
			providerMessageType: event.type,
		});
		if (compaction) data.contextTokens = 0;
		if (msg.cost != null) data.cost = msg.cost;
		if (Object.keys(tokens).length > 0) data.tokens = tokens;
		if (duration != null) data.duration = duration;

		if (state.retryReason !== undefined) {
			events.push(
				opencodeRuntimeEvent("turn.error", sessionId, event, {
					messageId,
					error: `Stopped while retrying: ${state.retryReason}`,
					code: "RetryStopped",
				}),
			);
			state.retryReason = undefined;
		}
		events.push(opencodeRuntimeEvent("turn.completed", sessionId, event, data));
		if (compaction) {
			state.compaction = undefined;
			events.push(compaction);
		}
		return events;
	}

	private translateSessionStatus(
		event: SSEEvent,
		sessionId: string,
	): ProviderRuntimeEvent[] | null {
		if (!isSessionStatusEvent(event)) return null;
		const validStatuses: Record<string, SessionStatusValue> = {
			idle: "idle",
			busy: "busy",
			retry: "retry",
			error: "error",
		};
		const statusType = event.properties.status?.type;
		const status = statusType ? validStatuses[statusType] : undefined;
		if (!status) return null;
		const retry = event.properties.status;
		const message =
			status === "retry" && retry
				? formatRetryMessage(
						retry.message ?? "Retrying",
						retry.attempt ?? 0,
						retry.next && retry.next > Date.now()
							? retry.next - Date.now()
							: undefined,
					)
				: undefined;

		return [
			opencodeRuntimeEvent("session.status", sessionId, event, {
				sessionId,
				status,
				...(message ? { message } : {}),
			}),
		];
	}

	private translateSessionError(
		event: SSEEvent,
		sessionId: string,
	): ProviderRuntimeEvent[] | null {
		if (!isSessionErrorEvent(event)) return null;
		return [
			opencodeRuntimeEvent("turn.error", sessionId, event, {
				messageId: "",
				error: sessionErrorText(event.properties.error),
				code: event.properties.error?.name ?? "Unknown",
			}),
		];
	}

	private translatePermissionAsked(
		event: SSEEvent,
		sessionId: string,
	): ProviderRuntimeEvent[] | null {
		if (!isPermissionAskedEvent(event)) return null;
		const props = event.properties;
		return [
			opencodeRuntimeEvent("permission.asked", sessionId, event, {
				id: props.id,
				sessionId,
				toolName: props.permission,
				input: {
					patterns: props.patterns ?? [],
					metadata: props.metadata ?? {},
				},
				always: props.always ?? [],
				...(props.tool?.callID ? { toolUseId: props.tool.callID } : {}),
			}),
		];
	}

	private translatePermissionReplied(
		event: SSEEvent,
		sessionId: string,
	): ProviderRuntimeEvent[] | null {
		if (!isPermissionRepliedEvent(event)) return null;
		return [
			opencodeRuntimeEvent("permission.resolved", sessionId, event, {
				// `requestID` is the replied-to permission id (== asked event's
				// properties.id); `reply` is the actual decision. Verified via
				// live wire capture against opencode 1.17.18.
				id: event.properties.requestID,
				decision: event.properties.reply,
			}),
		];
	}

	private translateQuestionAsked(
		event: SSEEvent,
		sessionId: string,
	): ProviderRuntimeEvent[] | null {
		if (!isQuestionAskedEvent(event)) return null;
		return [
			opencodeRuntimeEvent("question.asked", sessionId, event, {
				id: event.properties.id,
				sessionId,
				questions: event.properties.questions,
				providerId: "opencode",
				...(event.properties.tool?.callID
					? { toolUseId: event.properties.tool.callID }
					: {}),
			}),
		];
	}

	private translateSessionUpdated(
		event: SSEEvent,
		sessionId: string,
	): ProviderRuntimeEvent[] | null {
		const info = (event.properties as Record<string, unknown>)["info"];
		const title =
			isRecord(info) && typeof info["title"] === "string"
				? info["title"]
				: undefined;
		if (!title) return null;
		return [
			opencodeRuntimeEvent("session.renamed", sessionId, event, {
				sessionId,
				title,
			}),
		];
	}
}

export function opencodeSessionCreatedRuntimeEvent(
	sessionId: string,
	providerInstanceId: string,
	parentId?: string,
): ProviderRuntimeEvent {
	return {
		eventId: `evt_opencode_session_created_${sessionId}`,
		type: "session.created",
		providerId: "opencode",
		sessionId,
		providerRefs: { providerSessionId: sessionId },
		rawSource: { kind: "conduit.opencode-runtime-ingress.session-seeder" },
		createdAt: Date.now(),
		data: {
			sessionId,
			title: "Untitled",
			provider: providerInstanceId,
			driver: "opencode",
			...(parentId === undefined ? {} : { parentId }),
		},
		metadata: {
			synthetic: true,
			source: "opencode-runtime-ingress",
		},
	};
}

function opencodeRuntimeEvent<K extends ProviderRuntimeEvent["type"]>(
	type: K,
	sessionId: string,
	source: SSEEvent,
	data: Record<string, unknown>,
) {
	return {
		eventId: createEventId(),
		type,
		providerId: "opencode",
		sessionId,
		providerRefs: providerRefs(source, sessionId, data, type),
		rawSource: {
			kind: "opencode.sse",
			streamEventType: source.type,
		},
		createdAt: Date.now(),
		data,
	};
}

function providerRefs(
	source: SSEEvent,
	sessionId: string,
	data: Record<string, unknown>,
	type: ProviderRuntimeEvent["type"],
): ProviderRuntimeEvent["providerRefs"] {
	const props = source.properties as Record<string, unknown>;
	const refs: Record<string, string> = {};
	const providerSessionId = stringField(props["sessionID"]) ?? sessionId;
	const providerMessageId =
		stringField(props["messageID"]) ?? stringField(data["messageId"]);
	const providerToolUseId =
		stringField(data["callId"]) ??
		(type.startsWith("tool.") ? stringField(data["partId"]) : undefined);
	const providerRequestId =
		type.startsWith("permission.") || type.startsWith("question.")
			? stringField(data["id"])
			: undefined;

	if (providerSessionId) refs["providerSessionId"] = providerSessionId;
	if (providerMessageId) refs["providerMessageId"] = providerMessageId;
	if (providerToolUseId) refs["providerToolUseId"] = providerToolUseId;
	if (providerRequestId) refs["providerRequestId"] = providerRequestId;
	return refs;
}

function trackedPart(
	type: string,
	status?: string,
	thinkingStarted?: boolean,
	toolInputEmpty?: boolean,
	messageId = "",
): TrackedPart {
	return {
		type,
		messageId,
		...(status != null ? { status } : {}),
		...(thinkingStarted != null ? { thinkingStarted } : {}),
		...(toolInputEmpty != null ? { toolInputEmpty } : {}),
	};
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!isRecord(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}
