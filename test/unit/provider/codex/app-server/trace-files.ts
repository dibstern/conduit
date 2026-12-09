import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const tempDir = () => mkdtempSync(join(tmpdir(), "codex-app-server-"));

export const header = {
	scenario: "unit",
	codexVersion: "0.160.0",
	recordedAt: "2026-01-01T00:00:00.000Z",
};

/** Writes a JSONL trace: the header, then one line per row. */
export const writeTrace = (
	dir: string,
	rows: readonly unknown[],
	first: unknown = header,
) => {
	const path = join(dir, `trace-${Math.random().toString(36).slice(2)}.jsonl`);
	writeFileSync(
		path,
		[first, ...rows].map((line) => JSON.stringify(line)).join("\n"),
	);
	return path;
};

export const readJsonLines = (path: string): unknown[] =>
	readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
