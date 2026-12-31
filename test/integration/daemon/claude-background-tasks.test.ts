// Claude background tasks from the Run Ledger (82tn.32.22; CONTRACT.md 8.1-8.3), over the isolated
// process harness and the recorded background-shell-turn trace. How it could fail (lane audit 160-167):
// 160. Claude's task snapshot never reaches the store as evidence;
// 161. it is stored without its runner's label, so the ledger cannot place it;
// 162. the arm does not fold it, so the ledger never learns of the task;
// 163. the empty snapshot after the shell ends is dropped, so the task lingers;
// 164. the session row reads another copy, so the UI disagrees with the ledger;
// 165. it lands before its runner's process_started and the ledger refuses it;
// 166. the task's kind is not the ledger's (local_bash is a shell);
// 167. the session row is not re-sent when the ledger's tasks change.
// conduit-test-819ve.4: the empty snapshot, which lands before the task's outcome, does not end the
// row as delisted, or the outcome then moves its end or cause.
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { runsOf } from "../../../src/lib/root-tasks.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { LEDGER_ENDS_SQL } from "../../helpers/run-ledger-log.js";
import { readRoot } from "../../helpers/shown-sessions.js";

const read = (harness: ProcessHarness, sessionId: string) => {
	const db = new Database(harness.daemonStorePath(), { readonly: true });
	try {
		return {
			started: db
				.prepare(
					"SELECT sequence, json_extract(data, '$.label') AS label FROM events WHERE session_id = ? AND type = 'evidence.process_started' ORDER BY sequence",
				)
				.all(sessionId) as { sequence: number; label: string }[],
			snapshots: (
				db
					.prepare(
						"SELECT sequence, data FROM events WHERE session_id = ? AND type = 'evidence.tasks_snapshot' ORDER BY sequence",
					)
					.all(sessionId) as { sequence: number; data: string }[]
			).map((row) => ({
				sequence: row.sequence,
				...(JSON.parse(row.data) as {
					label: string;
					tasks: {
						key: { taskId: string };
						taskType: string;
						ambient: boolean;
					}[];
				}),
			})),
			// The open Task Runs the runner still lists (8.3, 8.4, D44), and the event the ledger has
			// decided through.
			known: (() => {
				const known = db
					.prepare<[string], { decided: number }>(
						"SELECT s.event_sequence AS decided FROM run_ledger_records r JOIN run_ledger_sessions s ON s.session_id = r.session_id WHERE r.session_id = ? AND r.kind = 'runner' AND json_extract(r.value_json, '$.tasks') = 'Known' ORDER BY r.id DESC LIMIT 1",
					)
					.get(sessionId);
				return (
					known && {
						decided: known.decided,
						taskIds: db
							.prepare<[string], string>(
								"SELECT json_extract(value_json, '$.key.taskId') FROM run_ledger_records WHERE session_id = ? AND kind = 'taskRun' AND json_extract(value_json, '$.state') = 'Open' AND json_extract(value_json, '$.checking') IS NULL",
							)
							.pluck()
							.all(sessionId),
					}
				);
			})(),
		};
	} finally {
		db.close();
	}
};

describe("Claude background tasks reach the UI through the Run Ledger", () => {
	let harness: ProcessHarness | undefined;
	const proof: Record<string, unknown> = {};

	afterEach(async ({ task }) => {
		try {
			await harness?.dispose();
			harness?.assertNoRunners();
		} finally {
			proof["outcome"] = task.result?.state === "pass" ? "passed" : "failed";
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/82tn-32-22-background-tasks-proof.json",
				`${JSON.stringify(proof, null, 2)}\n`,
			);
			harness = undefined;
		}
	});

	it("lists a background shell with its kind from the ledger and empties it when the shell ends", async () => {
		const fixture = await ProcessHarness.start({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			claudeReplay: {
				turns: ["background-shell-turn"],
				holdBeforeResult: true,
			},
		});
		harness = fixture;
		const browser = await fixture.connect();
		await browser.followSessions();
		const sessionId = await browser.createSession("Background tasks");
		await browser.followSession(sessionId);
		const row = (
			cursor: number,
			tasks: (tasks: readonly unknown[]) => boolean,
		) =>
			browser.waitFor(
				(message) =>
					message["type"] === "session_shown" &&
					message["id"] === sessionId &&
					tasks(message["tasks"] as unknown[]),
				cursor,
			);
		expect(
			await Effect.runPromise(
				browser.rpc["input.submit"]({
					sessionId,
					originId: browser.originId,
					inputId: randomUUID(),
					text: "Run sleep 8 in the background",
					delivery: "queue",
				}),
			),
		).toMatchObject({ ok: true, handedOff: true });

		const listed = await row(0, (tasks) => tasks.length > 0);
		expect(listed["tasks"]).toEqual([
			expect.objectContaining({
				id: "bxtrbpf91",
				taskType: "local_bash",
				kind: "shell",
				description: "sleep 8",
			}),
		]);
		const live = read(fixture, sessionId);
		proof["live"] = { ...live, row: listed["tasks"] };
		const label = live.started.at(-1)?.label;
		expect(label).toMatch(/^.+:\d+$/);
		expect(live.snapshots.at(-1)).toMatchObject({
			label,
			tasks: [{ key: { taskId: "bxtrbpf91" }, taskType: "local_bash" }],
		});
		expect(live.snapshots.at(-1)?.sequence).toBeGreaterThan(
			live.started.at(-1)?.sequence ?? Infinity,
		);
		expect(live.known?.taskIds).toEqual(["bxtrbpf91"]);
		expect(live.known?.decided).toBeGreaterThanOrEqual(
			live.snapshots.at(-1)?.sequence ?? Infinity,
		);

		const cursor = browser.frames.length;
		writeFileSync(join(fixture.root, "claude-replay-release"), "release");
		const emptied = await row(cursor, (tasks) => tasks.length === 0);
		const ended = read(fixture, sessionId);
		proof["ended"] = { ...ended, row: emptied["tasks"] };
		expect(ended.snapshots.at(-1)).toMatchObject({ label, tasks: [] });
		expect(ended.known?.taskIds).toEqual([]);
		expect(ended.known?.decided).toBeGreaterThanOrEqual(
			ended.snapshots.at(-1)?.sequence ?? Infinity,
		);
	});

	// 82tn.45: a background Bash's row outlives its Run. How it could fail (lane audit 45-3, 45-6,
	// 45-12, 45-15): the Run's end closes the row; it closes as failed or as ended by the run; its
	// shell's launch receipt reads as its end; it carries no run id or folder; it never closes once
	// the ledger reports the task finished.
	it("keeps a background Bash row open past its Run's end until the ledger reports the task finished", async () => {
		const fixture = await ProcessHarness.start({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			claudeReplay: {
				turns: ["background-shell-ends-between-turns"],
				plan: { holdAfterResult: true },
			},
		});
		harness = fixture;
		const browser = await fixture.connect();
		await browser.followSessions();
		const sessionId = await browser.createSession("Background Bash row");
		await browser.followSession(sessionId);
		const rows = () => {
			const db = new Database(fixture.daemonStorePath(), { readonly: true });
			try {
				return {
					tools: db
						.prepare(
							"SELECT p.tool_name AS tool, p.status, p.run_id AS runId, p.folder, p.started_at AS startedAt, p.ended_at AS endedAt, p.ended_by AS endedBy, json_extract(p.metadata, '$.providerTaskId') AS taskId FROM message_parts p JOIN messages m ON m.id = p.message_id WHERE m.session_id = ? AND p.type = 'tool' ORDER BY p.created_at",
						)
						.all(sessionId) as {
						tool: string;
						status: string;
						runId: string | null;
						folder: string | null;
						startedAt: number | null;
						endedAt: number | null;
						endedBy: string | null;
						taskId: string | null;
					}[],
					ends: db
						.prepare<[string], { runId: string }>(LEDGER_ENDS_SQL)
						.all(sessionId)
						.map(({ runId }) => ({ runId })),
					tasks: read(fixture, sessionId).known?.taskIds ?? [],
				};
			} finally {
				db.close();
			}
		};
		const row = (
			cursor: number,
			ready: (message: Record<string, unknown>) => boolean,
		) =>
			browser.waitFor(
				(message) =>
					message["type"] === "session_shown" &&
					message["id"] === sessionId &&
					ready(message),
				cursor,
			);
		await browser.send(sessionId, "Run sleep 8 in the background");
		await fixture.claudeReplayer?.held();
		// The Run ended at its result; the shell it started is still live.
		await row(
			0,
			(message) =>
				message["status"] === "idle" &&
				(message["tasks"] as unknown[]).length > 0,
		);
		const runEnded = rows();
		proof["runEnded"] = runEnded;
		const [bash] = runEnded.tools;
		expect(runEnded.tools).toHaveLength(1);
		expect(runEnded.ends).toEqual([{ runId: bash?.runId }]);
		expect(runEnded.tasks).toEqual(["bxtrbpf91"]);
		expect(bash).toMatchObject({
			tool: "Bash",
			taskId: "bxtrbpf91",
			endedAt: null,
			endedBy: null,
		});
		expect([fixture.projectDir, realpathSync(fixture.projectDir)]).toContain(
			bash?.folder,
		);
		expect(bash?.startedAt).toEqual(expect.any(Number));

		const cursor = browser.frames.length;
		fixture.claudeReplayer?.release();
		// The ledger's task end and the row's outcome are separate events; wait for both.
		await Promise.all([
			row(cursor, (message) => (message["tasks"] as unknown[]).length === 0),
			browser.waitFor(
				(message) =>
					message["type"] === "transcript_message" &&
					message["sessionId"] === sessionId &&
					(
						message["parts"] as { type: string; state?: { status?: string } }[]
					).some(
						(part) =>
							part.type === "tool" && part.state?.status === "completed",
					),
				cursor,
			),
		]);
		const finished = rows();
		proof["taskFinished"] = finished;
		expect(finished.tasks).toEqual([]);
		expect(finished.ends).toEqual(runEnded.ends);
		// The empty snapshot lands before the task's outcome, but leaving the list ends no named
		// run (8.3), so the outcome alone ended the row.
		expect(finished.tools).toEqual([
			{
				...bash,
				status: "completed",
				endedAt: expect.any(Number),
				endedBy: null,
			},
		]);
		expect(finished.tools[0]?.endedAt).toBeGreaterThanOrEqual(
			bash?.startedAt ?? Infinity,
		);
	});

	// A query's end ends its stream's tasks (CONTRACT.md 8.3, hyx7k.8), so no row offers a Stop that
	// no live query can answer (rmyx9). How it could fail: the runner reports no end when the
	// stream ends, or main drops it because the send it names has closed, so the task lingers until
	// the next query; the runner sends an empty list the provider never gave. Stop's own result
	// has settled its turn before the stream ends, so nobody asked for that end.
	it("ends the tasks of a query whose stream ends after Stop", async () => {
		const fixture = await ProcessHarness.start({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
		});
		harness = fixture;
		const browser = await fixture.connect();
		const sessionId = await browser.createSession("Tasks end with their query");
		const row = (
			cursor: number,
			tasks: (tasks: readonly unknown[]) => boolean,
		) =>
			browser.waitFor(
				(message) =>
					message["type"] === "session_shown" &&
					message["id"] === sessionId &&
					tasks(message["tasks"] as unknown[]),
				cursor,
			);
		await browser.send(
			sessionId,
			`background-tasks:${JSON.stringify([{ task_id: "query-task", task_type: "local_bash", description: "Watch the build" }])}`,
		);
		await row(0, (tasks) => tasks.length > 0);
		// The fake ends a stall- query's stream after the result Stop gave its turn.
		const stall = "stall-with-tasks";
		const stalled = browser.send(sessionId, stall).catch(() => undefined);
		await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === stall,
		);
		const cursor = browser.frames.length;
		await fixture.requestRpc({
			_tag: "CancelSession",
			sessionId,
			commandId: randomUUID(),
		});
		await stalled;
		const emptied = await row(cursor, (tasks) => tasks.length === 0);
		const ended = read(fixture, sessionId);
		const runs = runsOf(await readRoot(browser, sessionId), sessionId);
		proof["queryEnded"] = { ...ended, row: emptied["tasks"], runs };
		// The last list is the provider's own, which still names the task.
		expect(ended.snapshots.at(-1)?.tasks).toMatchObject([
			{ key: { taskId: "query-task" } },
		]);
		expect(ended.known?.taskIds).toEqual([]);
		expect(runs).toMatchObject([
			{
				key: { taskId: "query-task" },
				outcome: "lost",
				reason: "process ended",
			},
		]);
	});

	// 8.2 (CONTRACT.md 2778-2781): any other task_type is its own kind, verbatim. How it could fail
	// (lane audit 182-184): 182. the unknown task_type is dropped or renamed on its way to the row;
	// 183. it shows but is not counted, so the session reads as idle; 184. the header names it
	// differently from the row (features/session-background-tasks.feature).
	it("shows a task of an unknown kind under its raw name and counts it as work", async () => {
		harness = await ProcessHarness.start({});
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Unknown task kind");
		const tasks = [
			{
				task_id: "future-task",
				task_type: "future_task",
				description: "Sync the remote index",
			},
		];
		await browser.send(sessionId, `background-tasks:${JSON.stringify(tasks)}`);
		const row = await browser.waitFor(
			(message) =>
				message["type"] === "session_shown" &&
				message["id"] === sessionId &&
				(message["tasks"] as unknown[]).length > 0,
		);
		proof["unknownKind"] = {
			background: row["background"],
			tasks: row["tasks"],
			attention: row["attention"],
		};
		expect(row["tasks"]).toEqual([
			expect.objectContaining({
				id: "future-task",
				taskType: "future_task",
				kind: "future_task",
			}),
		]);
		expect(row["background"]).toBe("working");
		expect(row["attention"]).toBe("working");
	});

	// 8.2 (CONTRACT.md 2779-2781): a task is monitoring if it is ambient or a monitor, otherwise
	// work, so a shell is work. The ledger holds ambient tasks, and the header does not count them
	// (hyx7k.5). How it could fail (lane audit 185-188): 185. the translator drops ambient tasks, so
	// the ledger never holds them, or the header counts them; 186. the snapshot marks every task not
	// ambient, so a watcher reads as work; 187. the reader classifies by its own list of task types, so a monitor reads as work;
	// 188. ... and a shell reads as monitoring.
	it("reads ambient and monitor tasks as monitoring and a shell as work", async () => {
		harness = await ProcessHarness.start({});
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Task classes");
		const rowAfter = async (
			tasks: readonly Record<string, unknown>[],
			counted: number,
		) => {
			const cursor = browser.frames.length;
			await browser.send(
				sessionId,
				`background-tasks:${JSON.stringify(tasks)}`,
			);
			return browser.waitFor(
				(message) =>
					message["type"] === "session_shown" &&
					message["id"] === sessionId &&
					(message["tasks"] as unknown[]).length === counted,
				cursor,
			);
		};
		const watchers = [
			{
				task_id: "ambient-watcher",
				task_type: "local_bash",
				description: "Watch the settings file",
				ambient: true,
			},
			{
				task_id: "build-monitor",
				task_type: "monitor",
				description: "Monitor the build",
			},
		];
		const watching = await rowAfter(watchers, 1);
		const stored = read(harness, sessionId).snapshots.at(-1);
		proof["classes"] = {
			watching: {
				background: watching["background"],
				tasks: watching["tasks"],
				stored,
			},
		};
		expect(stored?.tasks).toEqual([
			expect.objectContaining({ taskType: "local_bash", ambient: true }),
			expect.objectContaining({ taskType: "monitor", ambient: false }),
		]);
		expect(watching["tasks"]).toEqual([
			expect.objectContaining({ id: "build-monitor", kind: "monitor" }),
		]);
		expect(watching["background"]).toBe("monitoring");
		expect(watching["attention"]).toBe("monitoring");

		const shell = await rowAfter(
			[
				...watchers,
				{
					task_id: "test-shell",
					task_type: "local_bash",
					description: "Run the tests",
				},
			],
			2,
		);
		(proof["classes"] as Record<string, unknown>)["shell"] = {
			background: shell["background"],
			tasks: shell["tasks"],
		};
		expect(shell["tasks"]).toEqual([
			expect.objectContaining({ id: "build-monitor", kind: "monitor" }),
			expect.objectContaining({ id: "test-shell", kind: "shell" }),
		]);
		expect(shell["background"]).toBe("working");
		expect(shell["attention"]).toBe("working");
	});
});
