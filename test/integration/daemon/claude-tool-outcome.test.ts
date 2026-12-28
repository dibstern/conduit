// conduit-test-819ve.28 (ADR-0017): Claude hands over a closed Tool Outcome. Replayed through the
// process harness, so the recorded SDK stream crosses the real runner, mapper, store and projector.
// How it could fail: a main-chain tool_result with is_error is stored as a success (dwxyv); a
// backgrounded Agent's launch receipt ends its row; its task's terminal status never reaches the
// row, or arrives only as metadata the projector has to judge.
// conduit-test-819ve.30 (ADR-0017 3): a launched row is not marked background, or an event still
// carries the legacy `metadata.backgrounded` key.
import { mkdirSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";

const RESULTS = "test-results/tool-outcome";

let harness: ProcessHarness | undefined;

afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

/** How many stored events still carry the legacy `metadata.backgrounded` key. */
const legacyBackgroundKeys = (fixture: ProcessHarness) => {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		return (
			db
				.prepare(
					"SELECT count(*) AS n FROM events WHERE json_valid(data) AND json_extract(data, '$.metadata.backgrounded') IS NOT NULL",
				)
				.get() as { n: number }
		).n;
	} finally {
		db.close();
	}
};

/** The tool rows of one session, or of every session in the store. */
const toolRows = (fixture: ProcessHarness, sessionId?: string) => {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		return db
			.prepare<
				{ session: string | null },
				{
					id: string;
					status: string | null;
					ended: number;
					background: number;
					result: string | null;
				}
			>(
				"SELECT p.id, p.status, p.ended_at IS NOT NULL AS ended, p.background, p.result FROM message_parts p JOIN messages m ON m.id = p.message_id WHERE (@session IS NULL OR m.session_id = @session) AND p.type = 'tool' ORDER BY p.created_at",
			)
			.all({ session: sessionId ?? null });
	} finally {
		db.close();
	}
};

const proof = (name: string, value: unknown) => {
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(
		`${RESULTS}/${name}.json`,
		`${JSON.stringify({ ticket: "conduit-test-819ve.28", ...(value as object) }, null, 2)}\n`,
	);
};

it("ends each main-chain Claude tool with the outcome its tool_result reported", async () => {
	const fixture = "test/fixtures/claude-sdk-traces/browser-tools-turn.jsonl";
	// Every main-chain tool_result in the recording, as the status its row should end with.
	const recorded = readAppendedText(fixture)
		.split("\n")
		.filter((line) => line.trim() !== "")
		.flatMap((line) => {
			const message = JSON.parse(line) as {
				type: string;
				parent_tool_use_id?: string | null;
				message?: { content?: unknown };
			};
			if (
				message.type !== "user" ||
				message.parent_tool_use_id != null ||
				!Array.isArray(message.message?.content)
			)
				return [];
			return (
				message.message.content as {
					type: string;
					tool_use_id?: string;
					is_error?: boolean;
				}[]
			).flatMap((block) =>
				block.type === "tool_result" && block.tool_use_id
					? [
							{
								id: block.tool_use_id,
								status: block.is_error === true ? "error" : "completed",
							},
						]
					: [],
			);
		});

	harness = ProcessHarness.create({
		claudeReplay: { turns: ["browser-tools-turn"], delayMs: 0 },
	});
	await harness.restart();
	const browser = await harness.connect();
	const sessionId = await browser.createSession("Tool outcomes");
	for (const prompt of ["Open and read the page", "Delete the draft"])
		expect((await browser.send(sessionId, prompt)).done["status"]).toBe("idle");
	const rows = toolRows(harness, sessionId).map(({ id, status, ended }) => ({
		id,
		status,
		ended,
	}));
	proof("main-chain", { fixture, recorded, rows });

	expect(recorded.some(({ status }) => status === "error")).toBe(true);
	expect(rows).toEqual(recorded.map((expected) => ({ ...expected, ended: 1 })));
});

it("keeps a backgrounded Agent and its background tools open after their launch receipts and ends each with its task's outcome", async () => {
	const AGENT = "toolu_0183YenCXWVWywuLKM1XrPva";
	// Agent F's own run_in_background Bash and Monitor, both launched before the parent's result.
	const BACKGROUND = [
		AGENT,
		"toolu_01Hr35iPX5WuYH6NUADXimph",
		"toolu_01SEPAo3KiVMEHAkDqeS52PJ",
	];
	const fixture = await ProcessHarness.start({
		dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
		claudeReplay: {
			turns: ["foreground-agent-backgrounded-turn"],
			plan: { holdAfterResult: true },
			subagentReads: true,
		},
	});
	harness = fixture;
	const browser = await fixture.connect();
	await browser.followSessions();
	const sessionId = await browser.createSession("Backgrounded agent");
	await browser.followSession(sessionId);
	await browser.send(sessionId, "Run agent F");
	await fixture.claudeReplayer?.held();
	const background = () =>
		toolRows(fixture).filter(({ id }) => BACKGROUND.includes(id));
	// The Run has ended at its result; agent F's tasks have not.
	const launched = background();

	const cursor = browser.frames.length;
	fixture.claudeReplayer?.release();
	await browser.waitFor(
		(message) =>
			message["type"] === "transcript_message" &&
			message["sessionId"] === sessionId &&
			(
				message["parts"] as {
					id?: string;
					type: string;
					state?: { status?: string };
				}[]
			).some((part) => part.id === AGENT && part.state?.status === "completed"),
		cursor,
	);
	const finished = toolRows(fixture);
	proof("backgrounded-agent", { launched, finished });

	expect(launched.map(({ id }) => id).sort()).toEqual([...BACKGROUND].sort());
	for (const row of launched) {
		expect(row).toMatchObject({ status: null, ended: 0, background: 1 });
		expect(row.result).not.toBeNull();
	}
	expect(launched.find(({ id }) => id === AGENT)?.result).toContain(
		"Async agent launched",
	);
	expect(
		finished.filter(({ status, ended }) => status === null || !ended),
	).toEqual([]);
	// Every recorded background task completed, so each launch ends completed with its receipt kept.
	for (const row of launched)
		expect(finished.find(({ id }) => id === row.id)).toEqual({
			...row,
			status: "completed",
			ended: 1,
		});
	expect(legacyBackgroundKeys(fixture)).toBe(0);
});
