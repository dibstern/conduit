// Pure functions for event processing. Each function does one thing and returns
// data — no side effects. The caller composes them and executes side effects.

import { Effect } from "effect";
import type { Logger } from "../logger.js";
import type { BrowserMessage } from "../shared-types.js";

export type RouteDecision =
	| { action: "send"; sessionId: string }
	| { action: "drop"; reason: string };

export type EventSource = "sse" | "message-poller" | "status-poller" | "prompt";

export interface PipelineResult {
	msg: BrowserMessage;
	route: RouteDecision;
	cache: boolean;
	source: EventSource;
}

/** Determine whether a message type is persisted to the event store for replay. */
export function shouldCache(
	type: BrowserMessage["type"],
): type is PersistedEventType {
	return PERSISTED_TYPES.has(type);
}

/**
 * Event types that are persisted to the SQLite event store for replay.
 * Used to type-check test event arrays — if a test includes an event type
 * not in this list, it's fabricating data that wouldn't exist in the real store.
 */
export const PERSISTED_EVENT_TYPES = [
	"user_message",
	"delta",
	"thinking_start",
	"thinking_delta",
	"tool_start",
	"tool_result",
	"result",
	"done",
] as const;

export type PersistedEventType = (typeof PERSISTED_EVENT_TYPES)[number];

const PERSISTED_TYPES: ReadonlySet<BrowserMessage["type"]> = new Set(
	PERSISTED_EVENT_TYPES,
);

type _AssertPersistedSubset =
	(typeof PERSISTED_EVENT_TYPES)[number] extends BrowserMessage["type"]
		? true
		: { error: "PERSISTED_EVENT_TYPES has invalid types" };
const _assertPersistedTypes: _AssertPersistedSubset = true;

/** Determine where to route a message: send to session viewers, or drop. */
export function resolveRoute(
	_msgType: string,
	sessionId: string | undefined,
	viewed: boolean,
): RouteDecision {
	if (!sessionId) {
		return { action: "drop", reason: "no session ID" };
	}
	if (viewed) {
		return { action: "send", sessionId };
	}
	return { action: "drop", reason: `no viewers for session ${sessionId}` };
}

/** Dependencies for applying pipeline side effects. */
export interface PipelineDeps {
	log: Logger;
}

/** Log viewer-routing decisions. */
export function applyPipelineResult(
	result: PipelineResult,
	deps: PipelineDeps,
): void {
	if (result.route.action === "drop") {
		deps.log.info(
			`${result.route.reason} — ${result.msg.type} (${result.source})`,
		);
	}
}

export const applyPipelineResultEffect = (
	result: PipelineResult,
	deps: PipelineDeps,
) => Effect.sync(() => applyPipelineResult(result, deps));

// Composed pipeline (convenience, still side-effect free)

/**
 * Process a browser event through the pipeline. Returns all decisions as data.
 * The caller is responsible for executing side effects (sending, caching, etc.).
 */
export function processEvent(
	msg: BrowserMessage,
	sessionId: string | undefined,
	viewed: boolean,
	source: EventSource = "sse",
): PipelineResult {
	return {
		msg,
		route: resolveRoute(msg.type, sessionId, viewed),
		cache: sessionId != null && shouldCache(msg.type),
		source,
	};
}
