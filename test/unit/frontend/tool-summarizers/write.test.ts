import { describe, expect, it } from "vitest";
import { writeSummarizer } from "../../../../src/lib/frontend/utils/tool-summarizers/write.js";

const subtitle = (filePath: string, repoRoot?: string) =>
	writeSummarizer.summarize(
		{ tool: "Write", filePath } as never,
		repoRoot === undefined ? {} : { repoRoot },
	).subtitle;

describe("Write summarizer", () => {
	it("shows the written path relative to the repo root", () => {
		expect(subtitle("/repo/src/a.ts", "/repo")).toBe("src/a.ts");
		expect(subtitle("/repo/src/a.ts", "/repo/")).toBe("src/a.ts");
	});

	it("keeps the full path outside the repo or without a root", () => {
		expect(subtitle("/repository/a.ts", "/repo")).toBe("/repository/a.ts");
		expect(subtitle("/repo/a.ts", "")).toBe("/repo/a.ts");
		expect(subtitle("/repo/a.ts")).toBe("/repo/a.ts");
	});

	it("has no subtitle without a path", () => {
		expect(
			writeSummarizer.summarize({ tool: "Write", filePath: "" } as never, {}),
		).toEqual({});
	});
});
