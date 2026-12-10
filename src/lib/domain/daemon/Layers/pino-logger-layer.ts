// Bridges Effect.log* (logInfo, logWarning, logError, etc.) to Pino.
//
// Effect.annotateLogs annotations are forwarded as Pino child logger bindings
// so entity IDs (sessionId, cmd, component, etc.) appear in structured output.
// Effect log spans are forwarded as a "span" binding.

import { type Layer, Logger, type LogLevel, References } from "effect";
import type { Logger as PinoLogger } from "pino";
import * as Failure from "../../../effect/failure-classification.js";

const formatPart = (part: unknown): string => {
	if (typeof part === "string") return part;
	if (part instanceof Error) return part.message;
	try {
		return JSON.stringify(part);
	} catch {
		return String(part);
	}
};

const PINO_METHOD: Record<
	LogLevel.LogLevel,
	"debug" | "info" | "warn" | "error"
> = {
	All: "info",
	Fatal: "error",
	Error: "error",
	Warn: "warn",
	Info: "info",
	Debug: "debug",
	Trace: "debug",
	None: "info",
};

/** Annotations plus the most recent span label, as Pino child bindings. */
const bindingsOf = (
	fiber: Logger.Options<unknown>["fiber"],
): Record<string, unknown> => {
	const bindings: Record<string, unknown> = {
		...fiber.getRef(References.CurrentLogAnnotations),
	};
	const spans = fiber.getRef(References.CurrentLogSpans);
	const lastSpan = spans[spans.length - 1];
	if (lastSpan !== undefined) bindings["span"] = lastSpan[0];
	return bindings;
};

function logToPino(
	pino: PinoLogger,
	{ logLevel, message, fiber, cause }: Logger.Options<unknown>,
): void {
	// message is an array of parts — join them into a single string
	const text = Array.isArray(message)
		? message.map(formatPart).join(" ")
		: formatPart(message);
	const bindings = bindingsOf(fiber);
	const target = Object.keys(bindings).length > 0 ? pino.child(bindings) : pino;
	const method = PINO_METHOD[logLevel];
	if (method === "error" && !Failure.isEmpty(cause))
		target.error({ err: Failure.renderCause(cause) }, text);
	else target[method](text);
}

/**
 * Create a Layer that replaces Effect's default logger with one that routes
 * to the Pino instance `getPino` returns at each log call. Log levels are mapped:
 *
 *   Effect.logDebug / Effect.logTrace  ->  pino.debug
 *   Effect.logInfo                      ->  pino.info
 *   Effect.logWarning                   ->  pino.warn
 *   Effect.logError / Effect.logFatal   ->  pino.error
 *
 * Annotations from Effect.annotateLogs are forwarded as Pino child bindings.
 * The most recent span label (from Effect.withLogSpan) is included as "span".
 */
export const makePinoLoggerLive = (
	getPino: () => PinoLogger,
): Layer.Layer<never> =>
	Logger.layer([
		Logger.tracerLogger,
		Logger.make((options) => logToPino(getPino(), options)),
	]);

// Uses the existing Pino logger infrastructure with an "effect" tag.

import { _getRawPinoChild } from "../../../logger.js";

/**
 * Production PinoLoggerLive layer — routes all Effect.log* calls through
 * the project's standard Pino logger tagged as "effect".
 *
 * Uses the raw Pino child instance (not the project Logger wrapper) so that
 * `.child(bindings)` receives a `Record<string, unknown>` correctly — the
 * wrapper's `.child()` expects a single string tag and would lose structured
 * annotation bindings.
 */
export const PinoLoggerLive: Layer.Layer<never> = makePinoLoggerLive(
	_getRawPinoChild("effect") as unknown as () => PinoLogger,
);
