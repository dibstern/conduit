import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// 5dwwx.3: the Run Ledger owns the silence deadline (D64). The in-memory
// processing timer in OverridesState, and every hook that armed, reset or
// cleared it, stay gone from src and the tests.

const self = "test/unit/session/processing-timeout-retired.guard.test.ts";

function sources(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const file = join(directory, entry.name);
		if (entry.isDirectory())
			return file === "src/lib/frontend" ? [] : sources(file);
		return file.endsWith(".ts") && file !== self ? [file] : [];
	});
}

// Any identifier naming the timer: startProcessingTimeout, processingTimeouts,
// PROCESSING_TIMEOUT_DURATION, makeProcessingTimeoutHooks and the rest.
const timerIdentifier = /processing_?timeout/i;
// The event-sink and runner hooks that fed it.
const retiredHooks = new Set(["noteActivity", "resetTimeout", "timeoutHooks"]);
// Its error code and the monitoring effect that cleared it.
const retiredLiterals = new Set(["PROCESSING_TIMEOUT", "clear-processing"]);

const mentions =
	/processing_?timeout|noteActivity|resetTimeout|timeoutHooks|clear-processing/i;

/** Retired identifiers and string literals in code, never in comments. */
function retiredNamesIn(text: string): string[] {
	if (!mentions.test(text)) return [];
	const source = ts.createSourceFile(
		"s.ts",
		text,
		ts.ScriptTarget.Latest,
		true,
	);
	const hits: string[] = [];
	const visit = (node: ts.Node) => {
		if (
			ts.isIdentifier(node) &&
			(timerIdentifier.test(node.text) || retiredHooks.has(node.text))
		)
			hits.push(node.text);
		if (ts.isStringLiteralLike(node) && retiredLiterals.has(node.text))
			hits.push(node.text);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return hits;
}

describe("the in-memory processing timer stays deleted (5dwwx.3)", () => {
	it("has no timer, hook or timeout code in src or the tests", () => {
		expect(
			[...sources("src/lib"), ...sources("test")].flatMap((file) =>
				retiredNamesIn(readFileSync(file, "utf8")).map(
					(name) => `${file}: ${name}`,
				),
			),
		).toEqual([]);
	});

	it.each([
		["yield* startProcessingTimeout(id, d, fire)", "startProcessingTimeout"],
		["state.processingTimeouts.get(id)", "processingTimeouts"],
		["sink.noteActivity?.(event)", "noteActivity"],
		["createRunnerEventSink({ timeoutHooks })", "timeoutHooks"],
		["({ resetTimeout: () => {} })", "resetTimeout"],
		['effects.push({ effect: "clear-processing" })', "clear-processing"],
		['const code: ErrorCode = "PROCESSING_TIMEOUT"', "PROCESSING_TIMEOUT"],
	])("catches %s", (text, name) => {
		expect(retiredNamesIn(text)).toContain(name);
	});

	it("leaves the intake recall's reply code and comments alone", () => {
		expect(
			retiredNamesIn(
				'// no processing timeout here\nconst code = "processing_timeout";',
			),
		).toEqual([]);
	});
});
