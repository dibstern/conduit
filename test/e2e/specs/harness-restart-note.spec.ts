// The Restart Note from the crash to the prompt (CONTRACT.md 8.4, conduit-test-hyx7k.9): a built
// daemon, a real Claude runner process and the fake SDK, which records each prompt it is given.
// How it could fail:
// 1. the CLI dies in a runner that lives on, and no note is kept;
// 2. the run the turn was still waiting on is left out, or only it is named;
// 3. the runner is killed, or the daemon restarts too, and the note is forgotten;
// 4. the agent gets the note twice, on two messages, or without the user's words;
// 5. the transcript shows the note as the user's, or loses it on a reload.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync as Database } from "node:sqlite";
import { Schema } from "effect";
import { taskStopDyingFixture } from "../../helpers/fake-claude-process-sdk.js";
import type { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

test.use({ harnessOptions: { restartProof: true } });

const isMark = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const marks = (harness: ProcessHarness) => {
	const path = join(harness.root, "sdk-proof.ndjson");
	return existsSync(path)
		? readAppendedText(path)
				.split("\n")
				.filter(Boolean)
				.map((line): unknown => JSON.parse(line))
				.filter(isMark)
		: [];
};

/** Every prompt the agent was given, in order. */
const prompts = (harness: ProcessHarness) =>
	marks(harness).flatMap((mark) =>
		mark["kind"] === "enqueue" ? [String(mark["prompt"])] : [],
	);

const stored = (harness: ProcessHarness, sessionId: string) => {
	const db = new Database(harness.daemonStorePath(), { readOnly: true });
	try {
		return {
			admitted: db
				.prepare(
					`SELECT json_extract(data, '$.inputId') AS inputId,
						json_extract(data, '$.author') AS author,
						json_extract(data, '$.request.text') AS text
					FROM events WHERE session_id = ? AND type = 'input.admitted' ORDER BY sequence`,
				)
				.all(sessionId),
			runs: db
				.prepare(
					`SELECT json_extract(data, '$.inputId') AS inputId,
						json_extract(data, '$.noteInputId') AS noteInputId
					FROM events WHERE session_id = ? AND type = 'run.requested' ORDER BY sequence`,
				)
				.all(sessionId),
		};
	} finally {
		db.close();
	}
};

const [shell, waited] = taskStopDyingFixture;
const NOTE = [
	"[Conduit restart note]",
	"Conduit wrote this, not the user. The process running this session's agent ended unexpectedly, and these runs ended with it. Conduit saw no result for any of them, so check what each had done before you start it again.",
	`- shell "${shell.description}", id ${shell.task_id}: run the command again.`,
	`- subagent "${waited.description}", id ${waited.task_id}: resume it with SendMessage to its id.`,
].join("\n");

const HISTORY =
	/^\[Conduit context handoff\][\s\S]*\[End conduit context handoff\]\n\n/;

const deaths = {
	"its CLI dies inside a runner that lives on": async (
		harness: ProcessHarness,
	) => {
		const runners = harness.remainingRunnerPids();
		writeFileSync(join(harness.root, "task-stop-cli-dies"), "now");
		return () => expect(harness.remainingRunnerPids()).toEqual(runners);
	},
	"its runner is killed, and the server restarts": async (
		harness: ProcessHarness,
	) => {
		const [pid] = harness.remainingRunnerPids();
		if (pid === undefined) throw new Error("The session has no runner");
		expect(harness.signalOwnedRunner(pid, "SIGKILL")).toBe(true);
		return async () => {
			await harness.kill();
			await harness.restart();
		};
	},
};

for (const [death, kill] of Object.entries(deaths))
	test(`the agent is told once of the runs it lost when ${death}`, async ({
		page,
		harness,
	}, testInfo) => {
		const app = new AppPage(page);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Restart note proof");
		await app.goto(`${harness.baseUrl}/s/${sessionId}`);
		await app.sendMessage("task-stop-foreground dying");
		await expect
			.poll(() => marks(harness).some((mark) => mark["phase"] === "streaming"))
			.toBe(true);

		const settled = await kill(harness);
		await expect(
			page.locator(".system-notice", { hasText: "Background work ended" }),
		).toHaveCount(1);
		await settled();
		// The crash alone sends the agent nothing.
		expect(prompts(harness)).toEqual(["task-stop-foreground dying"]);

		await app.goto(`${harness.baseUrl}/s/${sessionId}`);
		await app.sendMessage("Carry on");
		await expect.poll(() => prompts(harness).length).toBe(2);
		await app.sendMessage("And then this");
		await expect.poll(() => prompts(harness).length).toBe(3);
		const [, carried = "", next] = prompts(harness);
		// A killed runner leaves no thread to resume, so its history goes first, without the note.
		expect(carried.replace(HISTORY, "")).toBe(`${NOTE}\n\nCarry on`);
		expect(carried.split("[Conduit restart note]")).toHaveLength(2);
		expect(next).toBe("And then this");

		const told = page
			.locator(".system-notice")
			.filter({ hasText: "[Conduit restart note]" });
		const carrying = page
			.locator("[data-turn-item]")
			.filter({ has: page.locator(".msg-user", { hasText: "Carry on" }) });
		for (const reload of [false, true]) {
			if (reload) await page.reload();
			await expect(told).toHaveCount(1);
			await expect(told).toContainText("Conduit to the agent");
			await expect(carrying.locator(".system-notice")).toContainText(
				waited.description,
			);
			await expect(page.locator(".msg-user")).toHaveCount(3);
		}
		await told.scrollIntoViewIfNeeded();
		await page.screenshot({
			path: testInfo.outputPath("restart-note.png"),
			animations: "disabled",
		});

		const { admitted, runs } = stored(harness, sessionId);
		const note = admitted.find((input) => input["author"] === "conduit");
		expect(note?.["text"]).toBe(NOTE);
		expect(admitted.map((input) => input["author"])).toEqual([
			null,
			null,
			"conduit",
			null,
		]);
		expect(runs.map((run) => run["noteInputId"])).toEqual([
			null,
			note?.["inputId"],
			null,
		]);
		writeFileSync(
			testInfo.outputPath("restart-note.json"),
			JSON.stringify(
				{ death, prompts: prompts(harness), admitted, runs },
				null,
				2,
			),
		);
	});
