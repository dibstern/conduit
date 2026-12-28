import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterEach, expect, it } from "vitest";
import { CONDUIT_TOOLS } from "../../../src/lib/provider/conduit-tools.js";
import { installPageBrowser } from "../../helpers/page-browser.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";

// Failure modes: Browser Tools are stored under Claude's qualified MCP names; a
// reply's tab or Page Visit id stays in the result text instead of typed on
// tool.completed; a runner started with Browser tools off still lists, allows
// or prompts for them; one started with them on never tells the agent they exist.
const FIXTURE = "test/fixtures/claude-sdk-traces/browser-tools-turn.jsonl";
const RESULTS = "test-results/page-tools/claude-browser";

let harness: ProcessHarness | undefined;

afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

it("stores Claude's Browser Tool calls under their canonical names with typed tab and Page Visit ids", async () => {
	type Block = {
		type: string;
		id?: string;
		name?: string;
		tool_use_id?: string;
		is_error?: boolean;
		content?: unknown;
	};
	const blocks = readAppendedText(FIXTURE)
		.split("\n")
		.filter((line) => line.trim() !== "")
		.flatMap((line) => {
			const message = JSON.parse(line) as {
				type: string;
				message?: { content?: unknown };
			};
			return (message.type === "assistant" || message.type === "user") &&
				Array.isArray(message.message?.content)
				? (message.message.content as Block[])
				: [];
		});
	const recordedNames = blocks.flatMap((block) =>
		block.type === "tool_use" && block.name ? [block.name] : [],
	);
	// Each browser reply that succeeded, keyed in call order: its text names the tab and visit.
	const recordedRefs = blocks.flatMap((block) => {
		const reply = blocks.find(
			(candidate) =>
				candidate.type === "tool_result" && candidate.tool_use_id === block.id,
		);
		if (
			block.type !== "tool_use" ||
			!block.name?.startsWith("mcp__conduit__browser_") ||
			reply?.is_error
		)
			return [];
		const [first] = reply?.content as { text: string }[];
		const { tabId, visitId } = JSON.parse(first?.text ?? "{}") as {
			tabId: string;
			visitId: string;
		};
		return [{ _tag: "browserTab", tabId, visitId }];
	});

	harness = ProcessHarness.create({
		claudeReplay: { turns: ["browser-tools-turn"], delayMs: 0 },
	});
	const fixture = harness;
	await fixture.restart();
	const browser = await fixture.connect();
	const sessionId = await browser.createSession("Browser tools");
	// The recording holds two inputs: open and read, then act on the page.
	for (const prompt of ["Open and read the page", "Delete the draft"])
		expect((await browser.send(sessionId, prompt)).done["status"]).toBe("idle");

	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		const events = db
			.prepare<[string], { type: string; data: string }>(
				"SELECT type, data FROM events WHERE session_id = ? ORDER BY sequence",
			)
			.all(sessionId)
			.map((row) => ({
				type: row.type,
				data: JSON.parse(row.data) as Record<string, unknown>,
			}));
		const started = events.filter((event) => event.type === "tool.started");
		const toolNames = started.map((event) => event.data["toolName"]);
		const refs = started.flatMap((start) => {
			const done = events.find(
				(event) =>
					event.type === "tool.completed" &&
					event.data["partId"] === start.data["partId"],
			);
			return done?.data["refs"] === undefined ? [] : [done.data["refs"]];
		});
		mkdirSync(RESULTS, { recursive: true });
		writeFileSync(
			join(RESULTS, "replay.json"),
			`${JSON.stringify(
				{
					ticket: "conduit-test-6zn97.18",
					fixture: FIXTURE,
					recordedNames,
					toolNames,
					refs,
				},
				null,
				2,
			)}\n`,
		);

		expect(toolNames).toEqual(
			recordedNames.map((name) => name.replace(/^mcp__conduit__/, "")),
		);
		expect(toolNames).toEqual(
			expect.arrayContaining([
				"browser_open",
				"browser_snapshot",
				"browser_act",
				"browser_dialog",
			]),
		);
		expect(recordedRefs.length).toBeGreaterThanOrEqual(4);
		expect(refs).toEqual(recordedRefs);
	} finally {
		db.close();
	}
});

it("offers Claude the Browser Tools only while Browser tools is on when its runner starts", async () => {
	const browserNames = CONDUIT_TOOLS.filter(
		(tool) => tool.setting?.name === "browserTools",
	).map((tool) => `mcp__conduit__${tool.name}`);
	const executable = await installPageBrowser();
	harness = ProcessHarness.create({});
	const fixture = harness;
	const configPath = join(fixture.configDir, "daemon.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			...JSON.parse(readFileSync(configPath, "utf8")),
			pageBrowserPath: executable,
			browserTools: true,
		}),
	);
	await fixture.restart();
	const browser = await fixture.connect();
	const offered = async (title: string) => {
		const cursor = fixture.marks.length;
		const sessionId = await browser.createSession(title);
		await browser.send(sessionId, "conduit-tools-offered");
		const mark = fixture.marks
			.slice(cursor)
			.find((candidate) => candidate.kind === "mcp-tools");
		if (mark?.kind !== "mcp-tools") throw new Error("No tool listing marked");
		return {
			listed: mark.toolNames.filter((name) => browserNames.includes(name)),
			allowed: (mark.allowedTools ?? []).filter((name) =>
				browserNames.includes(name),
			),
			told: mark.systemPrompt?.includes("mcp__conduit__browser_open") ?? false,
		};
	};
	const on = await offered("Browser tools on");
	await Effect.runPromise(browser.rpc.SetBrowserTools({ enabled: false }));
	const off = await offered("Browser tools off");
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(
		join(RESULTS, "offered.json"),
		`${JSON.stringify({ ticket: "conduit-test-6zn97.18", on, off }, null, 2)}\n`,
	);

	expect(browserNames.length).toBeGreaterThan(0);
	expect(on).toEqual({
		listed: browserNames,
		allowed: browserNames,
		told: true,
	});
	expect(off).toEqual({ listed: [], allowed: [], told: false });
});
