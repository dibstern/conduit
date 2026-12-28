import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";

// Failure modes: the page tools are stored under Claude's qualified MCP names, so
// the transcript never shows them as pages; the preview or page id is left in the
// result text instead of typed on tool.completed; a screenshot's base64, from the
// tool_result or from tool_use_result, reaches the store; Claude's note of where
// it saved a screenshot is stored with the reply and spoils its JSON.
const FIXTURE =
	"test/fixtures/claude-sdk-traces/html-preview-render-turn.jsonl";
const RESULTS = "test-results/page-tools/claude";

type Block = { type: string; text?: string; source?: { data?: string } };
const recorded = readAppendedText(FIXTURE)
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map(
		(line) =>
			JSON.parse(line) as {
				type: string;
				message?: { content?: unknown };
				tool_use_result?: unknown;
			},
	);
const resultBlocks = recorded.flatMap((message) =>
	message.type === "user" && Array.isArray(message.message?.content)
		? (message.message.content as { type: string; content?: unknown }[])
				.filter((block) => block.type === "tool_result")
				.flatMap((block) =>
					Array.isArray(block.content) ? (block.content as Block[]) : [],
				)
				.concat(
					Array.isArray(message.tool_use_result)
						? (message.tool_use_result as Block[])
						: [],
				)
		: [],
);
// Every screenshot the recording carries, wherever the SDK repeated it.
const screenshots = resultBlocks.flatMap((block) =>
	block.type === "image" && block.source?.data ? [block.source.data] : [],
);
const replyOf = (key: "previewId" | "pageId") =>
	resultBlocks
		.flatMap((block) =>
			block.type === "text" && block.text ? [block.text] : [],
		)
		.find((text) => text.startsWith(`{"${key}":`));

let harness: ProcessHarness | undefined;

afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

it("stores Claude's page tool calls under their canonical names with typed ids and no screenshots", async () => {
	const previewReply = replyOf("previewId");
	const pageReply = replyOf("pageId");
	expect(screenshots.length).toBeGreaterThanOrEqual(4);
	expect(previewReply).toBeDefined();
	expect(pageReply).toBeDefined();

	harness = ProcessHarness.create({
		claudeReplay: { turns: ["html-preview-render-turn"], delayMs: 0 },
	});
	const fixture = harness;
	await fixture.restart();
	const browser = await fixture.connect();
	const sessionId = await browser.createSession("Page tools");
	const response = await browser.send(sessionId, "Preview, then show the page");
	expect(response.done["status"]).toBe("idle");

	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		const rows = db
			.prepare<[string], { type: string; data: string; metadata: string }>(
				"SELECT type, data, metadata FROM events WHERE session_id = ? ORDER BY sequence",
			)
			.all(sessionId);
		const events = rows.map((row) => ({
			type: row.type,
			data: JSON.parse(row.data) as Record<string, unknown>,
		}));
		const started = events.filter((event) => event.type === "tool.started");
		const completed = (toolName: string) => {
			const partId = started.find(
				(event) => event.data["toolName"] === toolName,
			)?.data["partId"];
			return events.find(
				(event) =>
					event.type === "tool.completed" && event.data["partId"] === partId,
			)?.data;
		};
		const preview = completed("html_preview");
		const render = completed("html_render");
		const leaked = rows.filter(
			(row) =>
				screenshots.some(
					(data) =>
						row.data.includes(data.slice(0, 200)) ||
						row.metadata.includes(data.slice(0, 200)),
				) ||
				row.data.includes("iVBORw0KGgo") ||
				row.data.includes("[Image: source:"),
		);
		mkdirSync(RESULTS, { recursive: true });
		writeFileSync(
			join(RESULTS, "replay.json"),
			`${JSON.stringify(
				{
					ticket: "conduit-test-1h0n3.19",
					fixture: FIXTURE,
					screenshotsInFixture: screenshots.length,
					toolNames: started.map((event) => event.data["toolName"]),
					preview: preview && {
						refs: preview["refs"],
						result: preview["result"],
					},
					render: render && {
						refs: render["refs"],
						result: render["result"],
					},
					eventsStored: rows.length,
					eventsWithScreenshotData: leaked.map((row) => row.type),
				},
				null,
				2,
			)}\n`,
		);

		expect(started.map((event) => event.data["toolName"])).toEqual([
			"ToolSearch",
			"html_preview",
			"html_render",
		]);
		expect(preview).toMatchObject({
			refs: {
				_tag: "preview",
				previewId: JSON.parse(previewReply ?? "{}").previewId,
			},
			result: previewReply,
		});
		expect(render).toMatchObject({
			refs: { _tag: "page", pageId: JSON.parse(pageReply ?? "{}").pageId },
			result: pageReply,
		});
		expect(leaked.map((row) => row.type)).toEqual([]);
	} finally {
		db.close();
	}
});
