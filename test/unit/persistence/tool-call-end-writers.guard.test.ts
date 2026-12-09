// conduit-test-819ve.1 guard: Tool Call End is the only writer of a tool row's end and its cause.
// Failure modes: a projector, the ledger arm or a handler sets ended_at or ended_by itself; an
// INSERT seeds them; the scan stops matching Tool Call End's own statements and passes vacuously.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(process.cwd(), "src/lib");
const owner = "persistence/effect/tool-call-end.ts";
// Known: a fork copies its parent's rows, ends included, until conduit-test-819ve.6. Migrations
// backfill the end a replay would write (ADR-0004).
const known = [
	"persistence/effect/inherit-fork-history.ts",
	"persistence/effect/migrations.ts",
];

const writesEnd = [
	/UPDATE\s+message_parts\b[^`]*?\bended_(?:at|by)\s*=(?!=)/,
	/INSERT[^`]*?INTO\s+message_parts\b[^`]*?\bended_(?:at|by)\b/,
];

const sourceFiles = (path: string): string[] =>
	readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
		const file = join(path, entry.name);
		return entry.isDirectory()
			? sourceFiles(file)
			: /\.(ts|svelte)$/.test(file)
				? [relative(root, file)]
				: [];
	});

describe("only Tool Call End writes a tool row's end", () => {
	it("finds Tool Call End and the known fork copy, nothing else", () => {
		const writers = sourceFiles(root).filter((file) => {
			const source = readFileSync(join(root, file), "utf8");
			return writesEnd.some((pattern) => pattern.test(source));
		});
		expect(writers.sort()).toEqual([...known, owner].sort());
	});
});
