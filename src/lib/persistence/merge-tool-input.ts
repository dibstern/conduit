import type { CanonicalToolInput } from "../contracts/stored-event.js";
import { isRecord } from "../utils.js";

/** Says nothing about its field, as `command: ""` or `raw: {}` does. `0` and `false` do say something. */
const isBlank = (value: unknown): boolean =>
	value == null ||
	(typeof value === "string" && value.trim() === "") ||
	(Array.isArray(value) && value.length === 0) ||
	(isRecord(value) && Object.values(value).every(isBlank));

const jsonType = (value: unknown) =>
	Array.isArray(value) ? "array" : typeof value;

/** A usable reading of another JSON type than a usable held value is a misreading of the field. */
function mergeValue(held: unknown, later: unknown): unknown {
	if (isBlank(later)) return held;
	if (isRecord(held) && isRecord(later)) return mergeFields(held, later);
	return isBlank(held) || jsonType(held) === jsonType(later) ? later : held;
}

function mergeFields(
	held: Record<string, unknown>,
	later: Record<string, unknown>,
): Record<string, unknown> {
	const merged = new Map(Object.entries(held));
	for (const [key, value] of Object.entries(later)) {
		const next = mergeValue(merged.get(key), value);
		if (next !== undefined) merged.set(key, next);
	}
	return Object.fromEntries(merged);
}

/** Which tool an input is of, and what it says besides. */
function readingOf(input: Record<string, unknown>) {
	const { tool, ...said } = input;
	if (tool !== "Unknown") return { of: tool, said };
	const { name, ...raw } = said;
	return { of: `Unknown ${String(name)}`, said: raw };
}

/**
 * What a call's row holds once a later reading of its input arrives. A provider states one call
 * more than once, and any reading may be partial: each usable field replaces the held one, at any
 * depth, and a blank one changes nothing. Readings of two tools never mix. The projector and the
 * workspace hint both fold by this, so they cannot disagree about a call.
 */
export function mergeToolInput(
	held: CanonicalToolInput,
	later: CanonicalToolInput,
): CanonicalToolInput;
export function mergeToolInput(held: unknown, later: unknown): unknown;
export function mergeToolInput(held: unknown, later: unknown): unknown {
	if (!isRecord(held) || !isRecord(later)) return mergeValue(held, later);
	const [was, is] = [readingOf(held), readingOf(later)];
	if (was.of === is.of) return mergeFields(held, later);
	return isBlank(is.said) ? held : later;
}
