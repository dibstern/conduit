import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import {
	AttachmentValidationError,
	validateAttachmentDataUrls,
} from "../attachment-data-url.js";
import type {
	InputDelivery,
	InputRequest,
	SteerBlocker,
} from "../contracts/stored-event.js";
import type { InputDraftKey } from "../contracts/ws-rpc.js";
import { SessionActivityTag } from "../domain/daemon/Services/session-activity.js";
import { AttachmentStoreTag } from "../domain/persistence/Services/attachment-store.js";
import { AgentServiceTag } from "../domain/project-services/Services/agent-service.js";
import { ProviderTurnServiceTag } from "../domain/project-services/Services/provider-turn-service.js";
import {
	ConfigTag,
	LoggerTag,
} from "../domain/project-services/Services/services.js";
import { SessionInboxTag } from "../domain/project-services/Services/session-inbox.js";
import { projectSessionManager } from "../domain/project-services/Services/session-manager-service.js";
import { sessionModel } from "../domain/project-services/Services/session-overrides-state.js";
import { ReadQueryEffectTag } from "../persistence/effect/read-query-effect.js";
import { ProviderRegistryTag } from "../provider/provider-registry.js";
import { assertSessionRunnerAvailable } from "../provider/runner/runner-provider-instance.js";

interface LegacyMessagePayload {
	text: string;
	images?: string[];
	commandId?: string;
}

export interface SendMessageToSessionInput {
	readonly clientId: string;
	readonly sessionId: string | undefined;
	readonly text: string;
	readonly images?: readonly string[];
	readonly draftKey?: InputDraftKey;
	/** The composer text before command/reference expansion. */
	readonly draftText?: string;
	readonly attachmentIds?: readonly string[];
	readonly commandId: string;
	/** A steer joins the running turn of a busy session, or is refused. */
	readonly delivery?: InputDelivery;
}

export type SendMessageToSessionResult = {
	readonly sessionId: string | undefined;
} & (
	| { readonly handedOff: boolean; readonly refused?: never }
	/** Why the steer was refused; nothing was admitted. */
	| { readonly refused: SteerBlocker; readonly handedOff?: never }
);

/** A send's request with the session's model, agent and settings (also a head move's resend). */
export const sessionInputRequest = (sessionId: string, text: string) =>
	Effect.gen(function* () {
		const session = yield* (yield* ReadQueryEffectTag).getSession(sessionId);
		const agent = yield* (yield* AgentServiceTag).getActiveAgent(sessionId);
		return {
			text,
			...(session?.model_id && session.model_provider
				? {
						model: {
							modelID: session.model_id,
							providerID: session.model_provider,
						},
					}
				: {}),
			...(agent ? { agent } : {}),
			variant: session?.variant ?? "",
			contextWindow: session?.context_window ?? "",
		} satisfies InputRequest;
	});

/** The session already holding this input id, queued or sent; undefined for a new input. */
export const knownInputSession = (inputId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [known] = yield* sql<{ session_id: string }>`
			SELECT session_id FROM pending_inputs WHERE input_id = ${inputId}
			UNION ALL
			SELECT session_id FROM messages
			WHERE input_id = ${inputId} OR id = ${inputId}
			LIMIT 1`;
		return known?.session_id;
	});

export const sendMessageToSession = (input: SendMessageToSessionInput) =>
	Effect.gen(function* () {
		// Reject direct RPC payloads before preparing a session or writing its inbox.
		yield* Effect.try({
			try: () => validateAttachmentDataUrls(input.images),
			catch: (cause) =>
				new AttachmentValidationError(
					cause instanceof Error ? cause.message : String(cause),
				),
		});
		const log = yield* LoggerTag;
		const sessionManagerService = yield* projectSessionManager;

		const { clientId, text, images } = input;
		let activeId = input.sessionId;
		if (activeId) {
			// A committed input owns its acknowledgment even if its runner is now unavailable.
			const known = yield* knownInputSession(input.commandId);
			if (known !== undefined)
				return {
					sessionId: known,
					handedOff: false,
				} satisfies SendMessageToSessionResult;
		}
		if (!text && !images?.length && !input.attachmentIds?.length)
			return {
				sessionId: activeId,
				handedOff: false,
			} satisfies SendMessageToSessionResult;
		if (!activeId) {
			log.warn(`client=${clientId} send_turn dropped: no active session`);
			return {
				sessionId: activeId,
				handedOff: false,
			} satisfies SendMessageToSessionResult;
		}
		yield* assertSessionRunnerAvailable(
			activeId,
			Option.getOrUndefined(yield* Effect.serviceOption(ProviderRegistryTag)),
		);
		const imageList = images?.length
			? yield* Effect.gen(function* () {
					const store = yield* AttachmentStoreTag;
					return yield* Effect.forEach(images, (image) => store.put(image));
				})
			: undefined;
		const originalActiveId = activeId;
		const read = yield* ReadQueryEffectTag;
		const originalSession = yield* read.getSession(activeId);
		const model = sessionModel(originalSession);
		const providerTurnService = yield* ProviderTurnServiceTag;
		activeId = yield* providerTurnService.prepareTurnSession({
			clientId,
			commandId: input.commandId,
			sessionId: activeId,
			...(model ? { model } : {}),
			...(input.delivery === "steer" ? { delivery: input.delivery } : {}),
		});
		// Restore all triage state under one lock. Bookkeeping failures are logged
		// inside the service so they never prevent delivery of the message.
		yield* sessionManagerService
			.restoreSessionForSend(activeId)
			.pipe(
				Effect.catch((error) =>
					Effect.sync(() =>
						log.warn(`Failed to restore ${activeId} on send: ${String(error)}`),
					),
				),
			);
		log.info(
			`client=${clientId} session=${activeId} → ${text.slice(0, 80)}${text.length > 80 ? "…" : ""}`,
		);

		// The inbox records the session pick; dispatch re-reads the durable pick.
		const request = yield* sessionInputRequest(activeId, text);
		const inbox = yield* SessionInboxTag;
		const submitted = yield* inbox.submit({
			clientId,
			sessionId: activeId,
			inputId: input.commandId,
			delivery: input.delivery ?? "queue",
			draft: {
				key: input.draftKey ?? { session: originalActiveId },
				text: input.draftText ?? text,
				attachmentIds: input.attachmentIds ?? [],
			},
			request: { ...request, ...(imageList ? { images: imageList } : {}) },
		});
		// A refused steer admitted nothing: the text stays in the input box.
		if ("refused" in submitted)
			return {
				sessionId: activeId,
				refused: submitted.refused,
			} satisfies SendMessageToSessionResult;
		return {
			sessionId: activeId,
			handedOff: submitted.handedOff,
		} satisfies SendMessageToSessionResult;
	});

export const handleMessage = (
	clientId: string,
	payload: LegacyMessagePayload,
) =>
	Effect.gen(function* () {
		const activity = yield* SessionActivityTag;
		const slug = (yield* ConfigTag).slug;
		const log = yield* LoggerTag;
		if (!payload.text && !payload.images?.length) return;
		if (!payload.commandId) {
			log.warn(`client=${clientId} send_turn dropped: missing commandId`);
			return;
		}
		yield* sendMessageToSession({
			clientId,
			sessionId: activity.selectedSession(slug, clientId),
			text: payload.text,
			commandId: payload.commandId,
			...(payload.images ? { images: payload.images } : {}),
		});
	});

export const cancelSessionById = (
	clientId: string,
	sessionId: string,
	commandId: string,
) =>
	Effect.gen(function* () {
		const providerTurnService = yield* ProviderTurnServiceTag;
		const inbox = yield* SessionInboxTag;
		// Fence under the inbox permit, so no handoff is mid-decision; wait outside it.
		const stopped = yield* inbox.withSession(
			sessionId,
			providerTurnService.beginStop({ clientId, commandId, sessionId }),
		);
		yield* stopped;
	});

export { syncInputDraft } from "./input-drafts.js";
