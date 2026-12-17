// src/lib/persistence/events.ts
import { randomUUID } from "node:crypto";
import { Schema } from "effect";

import {
	type CanonicalEvent,
	type CanonicalEventType,
	CommandId,
	EventId,
	type EventMetadata,
	type EventPayloadMap,
	type LiveEventType,
} from "../contracts/stored-event.js";
import { isRecord } from "../utils.js";

export * from "../contracts/stored-event.js";

export function createEventId(): EventId {
	return Schema.decodeSync(EventId)(`evt_${randomUUID()}`);
}

export function createCommandId(): CommandId {
	return Schema.decodeSync(CommandId)(`cmd_${randomUUID()}`);
}

export function canonicalEvent<K extends LiveEventType>(
	type: K,
	sessionId: string,
	data: EventPayloadMap[K],
	opts?: {
		eventId?: EventId;
		metadata?: EventMetadata;
		provider?: string;
		createdAt?: number;
	},
): CanonicalEvent & { readonly type: K; readonly data: EventPayloadMap[K] } {
	return {
		eventId: opts?.eventId ?? createEventId(),
		sessionId,
		type,
		data,
		metadata: opts?.metadata ?? {},
		provider: opts?.provider ?? "opencode",
		createdAt: opts?.createdAt ?? Date.now(),
	} as CanonicalEvent & { readonly type: K; readonly data: EventPayloadMap[K] };
}

/**
 * ADR-0017: the schema version of a tool event whose adapter settled its outcome once. Such an
 * event's outcome is mapped 1:1; an older one's is judged by the legacy rule.
 */
export const SETTLED_TOOL_OUTCOME_VERSION = 3;

export function settlesToolOutcome(metadata: EventMetadata): boolean {
	return (metadata.schemaVersion ?? 0) >= SETTLED_TOOL_OUTCOME_VERSION;
}

/**
 * ADR-0017: whether a tool event marks its row background. Its own `background` field, or the
 * `metadata.backgrounded` key adapters wrote before the field existed, at any schema version.
 */
export function marksBackground(data: {
	readonly background?: unknown;
	readonly metadata?: unknown;
}): boolean {
	return (
		data.background === true ||
		(isRecord(data.metadata) && data.metadata["backgrounded"] === true)
	);
}
