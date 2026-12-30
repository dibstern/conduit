// Codex background terminals as background tasks (82tn.32.28; CONTRACT.md 8.2 2791-2793, 8.3
// 2812-2817, 8.4 2860-2867), over the isolated process harness and a recorded Codex trace whose
// command keeps running past its turn. List and terminate payloads copy codex-cli 0.162.1's
// replies to a real app-server probe (lane 3228 audit P1-P7). How it could fail (audit):
// 1. no snapshot is ever sent, so the session reads "checking" and Stop tasks is refused;
// 2. no re-read at turn completion, so a terminal left running is never listed;
// 3. no re-read at a terminal command's start or finish;
// 4. no re-read after a stop, so a terminated terminal stays listed;
// 6. a late command event after the turn ended reopens a Run, ends one, or shows an error;
// 7. a command's finish is dropped, so its run ends lost once a list omits it, or not at all
//    (hyx7k.12: the finish carries the outcome, and either order of the two ends it once);
// 8. Stop tasks for Codex takes a second path;
// 9. a failed terminate is retried, drops the terminal, or shows nothing;
// 10. terminated: false is read as success;
// 11. a failed list clears the set or fails the turn;
// 14. a late event for a process never listed crashes, errors, or adds a task;
// 18. a snapshot sent while idle is dropped;
// 19. terminate is sent the item id, not the process id;
// 22. traces without list rows break once the runner lists;
// 23. Stop is hidden for Codex, or the driver drops the stop as a no-op success;
// 24. a new app-server inside the live runner keeps its label, so the old one's terminals are
//     delisted rather than lost, or the new Run's rows end with the old label (819ve.15);
// 25. the new app-server's first list fails, so the label rises only at a later list and the new
//     Run's rows end lost with the old label (819ve.22);
// 26. a daemon that comes back to a live Codex runner whose list has not changed leaves the command
//     checking, or loses it (hyx7k.12: the runner host confirms, whatever its provider).
// 27. a terminated command, which Codex reports as failed, ends failed although it was stopped; one
//     that never reports stays stopping for good, or ends as if it had stopped (hyx7k.7);
// 28. a failed report after the stop's deadline is ignored, or records failed, the more so when the
//     daemon was down at the deadline and never fired it (hyx7k.7).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerTraceReport } from "../../../src/lib/provider/codex/app-server/trace-player.js";
import {
	codexModels,
	fixtureRows,
	rows,
	signedInCodexDiscoveryTrace,
	type TraceRow,
	usageTraceRoute,
} from "../../helpers/codex-app-server.js";
import {
	type ProcessBrowser,
	ProcessHarness,
} from "../../helpers/process-harness.js";
import { LEDGER_ENDS_SQL } from "../../helpers/run-ledger-log.js";

const TIMEOUT = 60_000;
const LIST = "thread/backgroundTerminals/list";
const TERMINATE = "thread/backgroundTerminals/terminate";
const PROCESS = "26952";
/** The Task Run the recorded command becomes: its process id and its item id (hyx7k.12). */
const KEY = { taskId: PROCESS, runId: "call_fixture" };
const terminal = {
	itemId: "call_fixture",
	processId: PROCESS,
	command: "sleep 300",
	cwd: "/workspace",
	osPid: null,
	cpuPercent: null,
	rssKb: null,
};

/**
 * A list marker: from here on the trace player answers every list call for `cursor` with `data`
 * (see trace-player.ts), or with Codex's error for a cursor it cannot read (lane 3245 Q2). It
 * sits before the frame that prompts the re-read.
 */
const listed = (
	at: number,
	id: number,
	threadId: string,
	data: unknown[] | "error",
	page: { readonly cursor?: string; readonly nextCursor?: string } = {},
) => [
	{
		dir: "out",
		at,
		message: {
			jsonrpc: "2.0",
			id,
			method: LIST,
			params: { threadId, ...(page.cursor ? { cursor: page.cursor } : {}) },
		},
	},
	{
		dir: "in",
		at,
		message:
			data === "error"
				? {
						id,
						error: {
							code: -32600,
							message: "invalid cursor: invalid digit found in string",
						},
					}
				: { id, result: { data, nextCursor: page.nextCursor ?? null } },
	},
];

/** The recorded command's turn: what follows the turn names it, as a late Codex event does. */
type Turn = {
	readonly threadId: string;
	readonly turnId: string;
	readonly item: Record<string, unknown>;
	readonly at: number;
};

/** A terminate request for the listed terminal and Codex's answer (probe P4, P5). */
const terminate = (at: number, threadId: string, terminated: boolean) => [
	{
		dir: "out",
		at,
		message: {
			jsonrpc: "2.0",
			id: 902,
			method: TERMINATE,
			params: { threadId, processId: PROCESS },
		},
	},
	{ dir: "in", at, message: { id: 902, result: { terminated } } },
];

/**
 * The command's finish after its turn ended (probe P4: failed, the old turnId). A terminated
 * `/bin/zsh -c` command reports exit 137, as the live E2E saw; a bare process reports -1
 * (lane 3245 Q3). Either is a failed run (hyx7k.12).
 */
const late = (
	at: number,
	{ threadId, turnId, item }: Turn,
	status: string,
	exitCode: number,
) => ({
	dir: "in",
	at,
	message: {
		method: "item/completed",
		params: {
			item: { ...item, status, exitCode, aggregatedOutput: "", durationMs: 1 },
			threadId,
			turnId,
			completedAtMs: at,
		},
	},
});

/** The recorded command's item as another terminal's. */
const commandItem = (
	item: Record<string, unknown>,
	{ itemId, processId, command, cwd }: typeof terminal,
) => ({
	...item,
	id: itemId,
	processId,
	command: `/bin/zsh -c '${command}'`,
	cwd,
	commandActions: [{ type: "unknown", command }],
});

/** The recorded command's start: Codex re-reads the terminals there (8.2). */
const commandStarted = (row: TraceRow) =>
	row.message?.method === "item/started" &&
	(row.message.params?.["item"] as { id?: string } | undefined)?.id ===
		"call_fixture";

/**
 * turn-command with its command left running past the turn, as Codex reports one (probe P2): its
 * item starts with a process id and never completes inside the turn. No exit row: the app-server
 * stays up after the turn. Every other terminal in `terminals` started in the same turn. `after`
 * follows the turn's completion.
 */
const terminalTrace = (
	after: (turn: Turn) => TraceRow[] = () => [],
	terminals: (typeof terminal)[] = [terminal],
) => {
	const trace = fixtureRows("turn-command").filter(
		(row) =>
			row.dir !== "exit" &&
			row.message?.params?.["itemId"] !== "call_fixture" &&
			!(
				row.message?.method === "item/completed" &&
				(row.message.params?.["item"] as { id?: string } | undefined)?.id ===
					"call_fixture"
			),
	);
	const index = trace.findIndex(commandStarted);
	const started = trace[index];
	const params = started?.message?.params;
	const threadId = params?.["threadId"];
	const turnId = params?.["turnId"];
	if (
		!started ||
		!params ||
		typeof threadId !== "string" ||
		typeof turnId !== "string"
	)
		throw new Error("Missing the recorded command");
	const item = {
		...commandItem(params["item"] as Record<string, unknown>, terminal),
		source: "unifiedExecStartup",
	};
	started.message = { ...started.message, params: { ...params, item } };
	trace.splice(
		index,
		0,
		...listed(Number(started["at"]), 901, threadId, terminals),
		...terminals
			.filter(({ itemId }) => itemId !== item.id)
			.map((other) => ({
				...started,
				message: {
					...started.message,
					params: { ...params, item: commandItem(item, other) },
				},
			})),
	);
	const at = Number(trace.at(-1)?.["at"]) + 1;
	return [...trace, ...after({ threadId, turnId, item, at })];
};

/** The app-server exits once its turn is done (a crash or a closed connection between turns). */
const exit = (at: number) => ({ dir: "exit", at, code: 0, signal: null });

/**
 * A later app-server for the same thread, as a reconnect opens one: it resumes the thread and
 * answers lists with `first` from its answer to the resume, and with no terminals from its
 * command's start. `held` is the resume answer's time; a gate there holds the turn.
 */
const resumedTrace = (first: unknown[] | "error") => {
	const trace = fixtureRows("turn-command").filter((row) => row.dir !== "exit");
	const index = trace.findIndex(
		(row) => row.message?.method === "thread/start",
	);
	const request = trace[index];
	const reply = trace[index + 1];
	const threadId = (reply?.message?.result?.["thread"] as { id?: string })?.id;
	if (!request?.message || !reply || typeof threadId !== "string")
		throw new Error("Missing the recorded thread");
	request.message = { ...request.message, method: "thread/resume" };
	const held = Number(reply["at"]);
	const started = trace.findIndex(commandStarted);
	trace.splice(
		started,
		0,
		...listed(Number(trace[started]?.["at"]), 905, threadId, []),
	);
	trace.splice(index + 2, 0, ...listed(held, 904, threadId, first));
	return { trace, held };
};

/** The first failed stop's notice in the session's timeline (8.4, 2866), once one is there. */
const failedStopNotice = (browser: ProcessBrowser, sessionId: string) =>
	// test-waits-allow polling: the notice is read back as history, which has no push to wait on.
	vi.waitFor(async () => {
		const [notice] = (await browser.history(sessionId)).flatMap((message) =>
			(message.parts ?? []).flatMap((part) =>
				part.type === "notice" && part.text?.startsWith("Could not stop")
					? [part.text]
					: [],
			),
		);
		expect(notice).toBeDefined();
		return notice ?? "";
	});

const read = (harness: ProcessHarness, sessionId: string) => {
	const db = new Database(harness.daemonStorePath(), { readonly: true });
	try {
		return {
			snapshots: (
				db
					.prepare(
						"SELECT json_extract(data, '$.tasks') AS tasks FROM events WHERE session_id = ? AND type = 'evidence.tasks_snapshot' ORDER BY sequence",
					)
					.all(sessionId) as { tasks: string }[]
			).map(({ tasks }) => JSON.parse(tasks) as unknown[]),
			// Every tool part of every snapshot the session stored (819ve.29).
			snapshotTools: (
				db
					.prepare(
						"SELECT json_extract(data, '$.message.parts') AS parts FROM events WHERE session_id = ? AND type = 'message.snapshot' ORDER BY sequence",
					)
					.pluck()
					.all(sessionId) as string[]
			).flatMap((parts) =>
				(
					JSON.parse(parts) as {
						type: string;
						callID?: string;
						state?: Record<string, unknown>;
					}[]
				).filter(({ type }) => type === "tool"),
			),
			/** Each Task Run fact, as `tag taskId runId outcome` (hyx7k.12). */
			taskFacts: (
				db
					.prepare(
						"SELECT data FROM events WHERE session_id = ? AND type = 'evidence.task_event' ORDER BY sequence",
					)
					.pluck()
					.all(sessionId) as string[]
			).map((data) => {
				const { key, event } = JSON.parse(data);
				return [event.tag, key.taskId, key.runId, event.outcome]
					.filter(Boolean)
					.join(" ");
			}),
			/** Each Task Run as the ledger holds it now, as `state outcome reason` (hyx7k.7). */
			taskRuns: db
				.prepare(
					"SELECT concat_ws(' ', json_extract(value_json, '$.state'), json_extract(value_json, '$.outcome'), json_extract(value_json, '$.reason')) FROM run_ledger_records WHERE session_id = ? AND kind = 'taskRun' ORDER BY id",
				)
				.pluck()
				.all(sessionId) as string[],
			confirmations: db
				.prepare(
					"SELECT count(*) FROM events WHERE session_id = ? AND type = 'evidence.tasks_confirmed'",
				)
				.pluck()
				.get(sessionId) as number,
			labels: db
				.prepare(
					"SELECT json_extract(data, '$.label') AS label FROM events WHERE session_id = ? AND type = 'evidence.tasks_snapshot' ORDER BY sequence",
				)
				.pluck()
				.all(sessionId) as string[],
			errors: db
				.prepare(
					"SELECT type, data FROM events WHERE session_id = ? AND type IN ('turn.error', 'session.error') ORDER BY sequence",
				)
				.all(sessionId),
			ends: db
				.prepare<[string], { runId: string; outcome: string }>(LEDGER_ENDS_SQL)
				.all(sessionId)
				.map(({ runId, outcome }) => ({ runId, outcome })),
			runs: db
				.prepare(
					"SELECT id, status FROM provider_runs WHERE session_id = ? ORDER BY rowid",
				)
				.all(sessionId) as { id: string; status: string }[],
			outbox: db
				.prepare(
					"SELECT status, json_extract(payload_json, '$.effect.key.taskId') AS taskId FROM provider_command_outbox WHERE session_id = ? AND effect_type = 'stop_task' ORDER BY request_sequence",
				)
				.all(sessionId) as { status: string; taskId: string }[],
			// The recorded command's tool row (82tn.45).
			command: db
				.prepare(
					"SELECT p.status, p.run_id AS runId, p.ended_by AS endedBy, p.background, json_extract(p.metadata, '$.providerTaskId') AS taskId FROM message_parts p JOIN messages m ON m.id = p.message_id WHERE m.session_id = ? AND p.call_id = 'call_fixture'",
				)
				.get(sessionId),
			// Every Run's row for the recorded command, oldest first (819ve.15).
			commands: db
				.prepare(
					"SELECT p.status, p.run_id AS runId, p.ended_by AS endedBy FROM message_parts p JOIN messages m ON m.id = p.message_id WHERE m.session_id = ? AND p.call_id = 'call_fixture' ORDER BY p.created_at, p.rowid",
				)
				.all(sessionId),
		};
	} finally {
		db.close();
	}
};

describe("Codex background terminals", () => {
	let harness: ProcessHarness | undefined;
	let reportPath = "";
	let capturePath = "";
	let gatePath = "";
	let tracePath = "";
	const proofs: Record<string, unknown>[] = [];
	const followUps: Record<string, unknown>[] = [];
	const toolRows: Record<string, unknown>[] = [];
	const childLabels: Record<string, unknown>[] = [];
	const stops: Record<string, unknown>[] = [];
	const failedListLabels: Record<string, unknown>[] = [];

	const writeTrace = (trace: TraceRow[]) =>
		writeFileSync(
			tracePath,
			`${trace.map((row) => JSON.stringify(row)).join("\n")}\n`,
		);
	const captured = (method: string) =>
		rows<TraceRow>(capturePath).filter(
			(row) => row.message?.method === method && row.dir === "out",
		);

	afterEach(async () => {
		const fixture = harness;
		harness = undefined;
		if (!fixture) return;
		writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
		await fixture.dispose();
		const reports = rows<AppServerTraceReport>(reportPath);
		expect(reports.length).toBeGreaterThan(0);
		for (const report of reports) {
			expect(report.consumed).toBe(report.total);
			expect(report.mismatches).toEqual([]);
			expect(report.unconsumed).toEqual([]);
		}
		expect(fixture.remainingRunnerPids()).toEqual([]);
	});
	afterAll(() => {
		mkdirSync("test-results", { recursive: true });
		writeFileSync(
			"test-results/82tn-32-28-codex-terminals.json",
			`${JSON.stringify({ ticket: "conduit-test-82tn.32.28", proofs }, null, 2)}\n`,
		);
		writeFileSync(
			"test-results/82tn-32-45-codex-terminals.json",
			`${JSON.stringify({ ticket: "conduit-test-82tn.32.45", proofs: followUps }, null, 2)}\n`,
		);
		writeFileSync(
			"test-results/82tn-45-codex-terminals.json",
			`${JSON.stringify({ ticket: "conduit-test-82tn.45", proofs: toolRows }, null, 2)}\n`,
		);
		writeFileSync(
			"test-results/hyx7k-7-codex-late-stop.json",
			`${JSON.stringify({ ticket: "conduit-test-hyx7k.7", proofs: stops }, null, 2)}\n`,
		);
		writeFileSync(
			"test-results/819ve-15-codex-child-label.json",
			`${JSON.stringify({ ticket: "conduit-test-819ve.15", proofs: childLabels }, null, 2)}\n`,
		);
		writeFileSync(
			"test-results/819ve-22-codex-child-label-list-fails.json",
			`${JSON.stringify({ ticket: "conduit-test-819ve.22", proofs: failedListLabels }, null, 2)}\n`,
		);
	});

	const start = async (
		name: string,
		trace: TraceRow[],
		environment: Record<string, string> = {},
	) => {
		const fixture = ProcessHarness.create({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
		});
		harness = fixture;
		tracePath = join(fixture.root, "codex-replay.jsonl");
		gatePath = join(fixture.root, "codex-replay-gate");
		const artifacts = resolve(
			`test-results/codex-background-terminals/${name}`,
		);
		mkdirSync(artifacts, { recursive: true });
		reportPath = join(artifacts, "trace-report.jsonl");
		capturePath = join(artifacts, "capture.jsonl");
		writeFileSync(reportPath, "");
		writeFileSync(capturePath, "");
		writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
		writeTrace(signedInCodexDiscoveryTrace());
		const discoveryPath = join(fixture.root, "codex-discovery.jsonl");
		const traceMap = join(fixture.root, "codex-trace-map.json");
		writeFileSync(discoveryPath, readFileSync(tracePath, "utf8"));
		writeFileSync(
			traceMap,
			JSON.stringify({
				"*": {
					"codex-discovery": { trace: discoveryPath },
					...usageTraceRoute(join(artifacts, "usage-capture.jsonl")),
				},
			}),
		);
		const options = {
			startupTimeoutMs: TIMEOUT,
			runnerStartupTimeoutMs: TIMEOUT,
			serviceEnvironment: {
				CONDUIT_CODEX_APP_SERVER_TRACE: tracePath,
				CONDUIT_CODEX_APP_SERVER_CAPTURE: capturePath,
				CONDUIT_CODEX_APP_SERVER_TRACE_REPORT: reportPath,
				CONDUIT_CODEX_APP_SERVER_TRACE_GATE: gatePath,
				CONDUIT_TEST_CODEX_TRACE_MAP: traceMap,
				...environment,
			},
		};
		await fixture.restart(options);
		const browser = await fixture.connect();
		await browser.followSessions();
		// test-waits-allow polling: the Codex account appears only through the instances list.
		const account = await vi.waitFor(
			async () => {
				const found = (await browser.instances()).instances.find(
					({ driver }) => driver === "codex",
				);
				expect(found).toBeDefined();
				return found;
			},
			{ timeout: TIMEOUT },
		);
		if (!account) throw new Error("Missing Codex account");
		await codexModels(browser, account.id);
		const sessionId = await browser.createSession(name, account.id, "codex", {
			modelId: "gpt-6.1-sol",
			contextWindow: "",
			permissionMode: "full",
		});
		writeTrace(trace);
		await browser.followSession(sessionId);
		/** The daemon dies and comes back to its live runners. */
		const restart = async () => {
			await fixture.kill();
			await fixture.restart(options);
			return fixture.connect(sessionId);
		};
		return { fixture, browser, sessionId, restart };
	};
	const submit = async (browser: ProcessBrowser, sessionId: string) => {
		const result = await Effect.runPromise(
			browser.rpc["input.submit"]({
				sessionId,
				originId: browser.originId,
				inputId: randomUUID(),
				delivery: "queue",
				text: "Say hello",
			}),
		);
		expect(result.ok).toBe(true);
	};
	// The session's root message carries the ledger's tasks (claude-stop-tasks.test.ts).
	const rowTasks = (
		browser: ProcessBrowser,
		sessionId: string,
		predicate: (tasks: readonly { description: string }[]) => boolean,
		cursor = 0,
	) =>
		browser.waitFor(
			(message) =>
				message["type"] === "session_shown" &&
				message["id"] === sessionId &&
				predicate(message["tasks"] as { description: string }[]),
			cursor,
		);
	const runEnded = (fixture: ProcessHarness, sessionId: string) =>
		// test-waits-allow polling: the Run's end reaches only the store's ledger.
		vi.waitFor(
			() => {
				const ledger = read(fixture, sessionId);
				expect(ledger.runs).toHaveLength(1);
				expect(ledger.ends.map(({ outcome }) => outcome)).toEqual([
					ledger.runs[0]?.status,
				]);
				return ledger;
			},
			{ timeout: TIMEOUT, interval: 100 },
		);

	it("lists a terminal left running after its turn, and keeps it listed", async () => {
		const { fixture, browser, sessionId } = await start(
			"listed",
			terminalTrace(),
		);
		await submit(browser, sessionId);
		// The start names the command as its shell ran it; the list then names it as written.
		const row = await rowTasks(
			browser,
			sessionId,
			(tasks) => tasks[0]?.description === "sleep 300",
		);
		const ledger = await runEnded(fixture, sessionId);
		expect(row["tasks"]).toEqual([
			expect.objectContaining({
				id: PROCESS,
				taskType: "local_bash",
				kind: "shell",
				description: "sleep 300",
			}),
		]);
		expect(ledger.snapshots.at(-1)).toEqual([
			expect.objectContaining({ key: KEY }),
		]);
		expect(ledger.errors).toEqual([]);
		// Re-read at the command's start and at turn completion (8.2).
		expect(captured(LIST).length).toBeGreaterThanOrEqual(2);
		proofs.push({
			case: "listed",
			row: row["tasks"],
			snapshots: ledger.snapshots,
			ends: ledger.ends,
			listCalls: captured(LIST).length,
		});
	});

	it("shows a command live again once a returned daemon's runner confirms, though its list has not changed, and ends it at its finish (hyx7k.12)", async () => {
		let held = 0;
		const { fixture, browser, sessionId, restart } = await start(
			"reattach",
			terminalTrace((turn) => {
				held = turn.at - 1;
				return [
					...listed(turn.at, 903, turn.threadId, []),
					late(turn.at, turn, "completed", 0),
				];
			}),
		);
		writeFileSync(gatePath, String(held));
		await submit(browser, sessionId);
		const named = (tasks: readonly { description: string }[]) =>
			tasks[0]?.description === "sleep 300";
		await rowTasks(browser, sessionId, named);
		await runEnded(fixture, sessionId);
		const before = read(fixture, sessionId);
		const again = await restart();
		// Live, not greyed: a checking run is in `checkingTasks` instead.
		const row = await rowTasks(again, sessionId, named);
		const reattached = read(fixture, sessionId);
		expect(reattached.confirmations).toBe(before.confirmations + 1);
		expect(reattached.snapshots).toEqual(before.snapshots);
		expect(reattached.taskFacts).toEqual([`started ${PROCESS} call_fixture`]);
		const cursor = again.frames.length;
		writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
		await rowTasks(again, sessionId, (tasks) => tasks.length === 0, cursor);
		const ledger = read(fixture, sessionId);
		expect(ledger.taskFacts).toEqual([
			`started ${PROCESS} call_fixture`,
			`ended ${PROCESS} call_fixture completed`,
		]);
		expect(ledger.errors).toEqual([]);
		proofs.push({
			case: "reattach",
			row: row["tasks"],
			taskFacts: ledger.taskFacts,
			snapshots: ledger.snapshots,
		});
	});

	it("stops a listed terminal through Stop tasks, and ends its run at its late finish", async () => {
		const { fixture, browser, sessionId } = await start(
			"stopped",
			terminalTrace((turn) => [
				...terminate(turn.at, turn.threadId, true),
				...listed(turn.at + 1, 903, turn.threadId, []),
				late(turn.at + 2, turn, "failed", 137),
			]),
		);
		await submit(browser, sessionId);
		await rowTasks(browser, sessionId, (tasks) => tasks.length === 1);
		await runEnded(fixture, sessionId);
		const lists = captured(LIST).length;
		const cursor = browser.frames.length;
		// Also fails if the Codex runner launch stops declaring it can stop tasks: the dispatcher
		// then refuses every stop (lane 3245 audit 13, proved by removing the declaration).
		expect(
			await Effect.runPromise(
				browser.rpc.StopTasks({ sessionId, tasks: [PROCESS] }),
			),
		).toEqual({ ok: true });
		const row = await rowTasks(
			browser,
			sessionId,
			(tasks) => tasks.length === 0,
			cursor,
		);
		// Re-read after the stop and at the late finish (8.2). The stop's answer and the run's end land
		// in either order, and a run the list no longer names is already gone from the row's tasks.
		// test-waits-allow polling: list calls and stop replies reach only the capture and the outbox.
		await vi.waitFor(() => {
			expect(captured(LIST).length).toBeGreaterThanOrEqual(lists + 2);
			const { outbox, taskFacts, taskRuns } = read(fixture, sessionId);
			expect(outbox).toEqual([{ status: "completed", taskId: PROCESS }]);
			// Codex says failed; the ledger knows it was stopped (hyx7k.7).
			expect(taskFacts).toEqual([
				`started ${PROCESS} call_fixture`,
				`ended ${PROCESS} call_fixture failed`,
			]);
			expect(taskRuns).toEqual(["Ended stopped"]);
		});
		const ledger = await runEnded(fixture, sessionId);
		expect(captured(TERMINATE).map((row) => row.message?.params)).toEqual([
			{ threadId: expect.any(String), processId: PROCESS },
		]);
		expect(ledger.snapshots.at(-1)).toEqual([]);
		expect(ledger.errors).toEqual([]);
		proofs.push({
			case: "stopped",
			row: row["tasks"],
			terminate: captured(TERMINATE).map((row) => row.message?.params),
			outbox: ledger.outbox,
			taskRuns: ledger.taskRuns,
			snapshots: ledger.snapshots,
			ends: ledger.ends,
			listCalls: captured(LIST).length,
		});
	});

	it.each([
		{ daemon: "up", name: "late-stop" },
		{ daemon: "down", name: "late-stop-restart" },
	])("ends a stop Codex never reports as lost, with the daemon $daemon at its deadline, then stopped at its late failed report (hyx7k.7)", async ({
		daemon,
		name,
	}) => {
		let held = 0;
		const { fixture, browser, sessionId, restart } = await start(
			name,
			terminalTrace((turn) => {
				held = turn.at + 1;
				return [
					...terminate(turn.at, turn.threadId, true),
					...listed(turn.at + 1, 903, turn.threadId, []),
					late(turn.at + 2, turn, "failed", 137),
				];
			}),
			{ CONDUIT_TEST_STOP_ABORT_WAIT_MS: "4000" },
		);
		writeFileSync(gatePath, String(held));
		await submit(browser, sessionId);
		await rowTasks(browser, sessionId, (tasks) => tasks.length === 1);
		await runEnded(fixture, sessionId);
		await Effect.runPromise(
			browser.rpc.StopTasks({ sessionId, tasks: [PROCESS] }),
		);
		// test-waits-allow polling: the stop's answer reaches only the outbox.
		const stopping = await vi.waitFor(() => {
			const ledger = read(fixture, sessionId);
			expect(ledger.outbox).toEqual([{ status: "completed", taskId: PROCESS }]);
			return ledger;
		});
		// The list without it is no end, and starts no alarm of its own.
		expect(stopping.taskRuns).toEqual(["Stopping"]);
		const client = daemon === "down" ? await restart() : browser;
		const ended = (as: string) =>
			// test-waits-allow polling: how a Task Run ended is the ledger's own record.
			vi.waitFor(
				() => {
					const ledger = read(fixture, sessionId);
					expect(ledger.taskRuns).toEqual([as]);
					return ledger;
				},
				{ timeout: TIMEOUT, interval: 100 },
			);
		const lost = await ended("Ended lost stop unconfirmed");
		await rowTasks(client, sessionId, (tasks) => tasks.length === 0);
		writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
		const stopped = await ended("Ended stopped");
		expect(captured(TERMINATE)).toHaveLength(1);
		expect(stopped.errors).toEqual([]);
		stops.push({
			daemon,
			stopping: stopping.taskRuns,
			atDeadline: lost.taskRuns,
			afterReport: stopped.taskRuns,
			taskFacts: stopped.taskFacts,
			outbox: stopped.outbox,
		});
	});

	it("keeps a terminal Codex did not stop, shows why, and never retries", async () => {
		const { fixture, browser, sessionId } = await start(
			"refused",
			terminalTrace((turn) => terminate(turn.at, turn.threadId, false)),
		);
		await submit(browser, sessionId);
		await rowTasks(browser, sessionId, (tasks) => tasks.length === 1);
		await runEnded(fixture, sessionId);
		expect(
			await Effect.runPromise(
				browser.rpc.StopTasks({ sessionId, tasks: [PROCESS] }),
			),
		).toEqual({ ok: true });
		const failure = {
			message: await failedStopNotice(browser, sessionId),
		};
		expect(failure.message).toMatch(/could not stop .*still running/i);
		// No retry on its own: one terminate, still one after the reactor has had time to act.
		// test-waits-allow real-wait: no retry is an absence, which only elapsed time can show.
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		const ledger = read(fixture, sessionId);
		expect(captured(TERMINATE)).toHaveLength(1);
		expect(ledger.outbox).toEqual([{ status: "failed", taskId: PROCESS }]);
		expect(ledger.snapshots.at(-1)).toEqual([
			expect.objectContaining({ key: KEY }),
		]);
		expect(ledger.errors).toEqual([]);
		proofs.push({
			case: "refused",
			message: failure.message,
			terminate: captured(TERMINATE).map((row) => row.message?.params),
			outbox: ledger.outbox,
			snapshots: ledger.snapshots,
		});
	});

	it("ends a command at its late finish, once, and leaves the Run and a command never listed alone", async () => {
		let held = 0;
		const { fixture, browser, sessionId } = await start(
			"late",
			terminalTrace((turn) => {
				held = turn.at - 1;
				const other = { ...turn.item, id: "call_other", processId: "99999" };
				return [
					...listed(turn.at, 903, turn.threadId, []),
					late(turn.at, turn, "completed", 0),
					late(turn.at + 1, { ...turn, item: other }, "failed", 137),
				];
			}),
		);
		// The late events wait until the turn has ended (probe P6).
		writeFileSync(gatePath, String(held));
		await submit(browser, sessionId);
		await rowTasks(browser, sessionId, (tasks) => tasks.length === 1);
		const ended = await runEnded(fixture, sessionId);
		const cursor = browser.frames.length;
		writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
		const row = await rowTasks(
			browser,
			sessionId,
			(tasks) => tasks.length === 0,
			cursor,
		);
		// test-waits-allow polling: the runner's list calls reach only the app-server capture.
		await vi.waitFor(() =>
			expect(captured(LIST).length).toBeGreaterThanOrEqual(4),
		);
		const ledger = await runEnded(fixture, sessionId);
		expect(ledger.ends).toEqual(ended.ends);
		expect(ledger.runs).toEqual(ended.runs);
		expect(ledger.taskFacts).toEqual([
			`started ${PROCESS} call_fixture`,
			`ended ${PROCESS} call_fixture completed`,
		]);
		expect(ledger.snapshots.at(-1)).toEqual([]);
		expect(ledger.errors).toEqual([]);
		proofs.push({
			case: "late",
			row: row["tasks"],
			snapshots: ledger.snapshots,
			runs: ledger.runs,
			ends: ledger.ends,
			listCalls: captured(LIST).length,
		});
	});

	it.each([
		{ list: "lists none", first: [], proofs: childLabels },
		{ list: "fails", first: "error" as const, proofs: failedListLabels },
	])("raises the label when a new app-server connection opens, before the next turn runs, and loses the old terminals; its first list $list (819ve.15, 819ve.22)", async ({
		list,
		first,
		proofs,
	}) => {
		let held = 0;
		const { fixture, browser, sessionId } = await start(
			first === "error" ? "reconnect-list-fails" : "reconnect",
			terminalTrace((turn) => {
				held = turn.at - 1;
				return [exit(turn.at)];
			}),
		);
		// The app-server exits only once its terminal is listed and its turn has ended.
		writeFileSync(gatePath, String(held));
		await submit(browser, sessionId);
		await rowTasks(browser, sessionId, (tasks) => tasks.length === 1);
		await runEnded(fixture, sessionId);
		writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
		// test-waits-allow polling: the app-server's exit reaches only its capture.
		await vi.waitFor(() =>
			expect(rows<TraceRow>(capturePath).at(-1)?.dir).toBe("exit"),
		);
		// The next turn opens a new app-server, which no longer runs the terminal. Its turn is held
		// at the resume, so only the connection's own opening can take the terminal off its list (8.2, 2792).
		const resumed = resumedTrace(first);
		writeTrace(resumed.trace);
		writeFileSync(gatePath, String(resumed.held));
		const cursor = browser.frames.length;
		await submit(browser, sessionId);
		// Its row greys while the ledger checks it: the invented empty list is no end (hyx7k.8 replaces
		// it with the app-server's own).
		const row = await browser.waitFor(
			(message) =>
				message["type"] === "session_shown" &&
				message["id"] === sessionId &&
				(message["checkingTasks"] as unknown[]).length > 0,
			cursor,
		);
		expect(row["checkingTasks"]).toEqual([
			expect.objectContaining({ id: PROCESS, description: "sleep 300" }),
		]);
		const reconnected = read(fixture, sessionId);
		expect(reconnected.ends).toHaveLength(1);
		expect(captured("thread/resume")).toHaveLength(1);
		// 819ve.15: the new app-server is a new query of the same live runner, so its first set
		// carries a raised label. That ends the old label's scope before the held turn runs: the
		// terminal's row ends lost, with no outcome. Its Task Run is only checking, so there is no
		// lost-work notice yet: hyx7k.8 ends it with the old app-server. 819ve.22: the set is sent
		// whether or not the new app-server's first list succeeds.
		const failedLists = () =>
			rows<TraceRow>(capturePath).flatMap((row) =>
				row.dir === "in" && row.message?.error ? [row.message.error] : [],
			);
		// test-waits-allow polling: the list's reply reaches only the app-server capture.
		await vi.waitFor(() =>
			expect(failedLists()).toHaveLength(first === "error" ? 1 : 0),
		);
		const old = reconnected.labels[0];
		const raised = reconnected.labels.at(-1);
		expect(old).toMatch(/:0$/);
		expect(raised).toBe(old?.replace(/:0$/, ":1"));
		const lostRow = {
			status: null,
			runId: reconnected.ends[0]?.runId,
			endedBy: "lost",
		};
		expect(reconnected.commands).toEqual([lostRow]);
		writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
		// test-waits-allow polling: the second Run's end reaches only the store's ledger.
		const ledger = await vi.waitFor(
			() => {
				const ledger = read(fixture, sessionId);
				expect(ledger.ends.map(({ outcome }) => outcome)).toEqual([
					"completed",
					"completed",
				]);
				return ledger;
			},
			{ timeout: TIMEOUT, interval: 100 },
		);
		expect(ledger.snapshots.slice(-2)).toEqual([
			[expect.objectContaining({ key: KEY })],
			[],
		]);
		expect(ledger.errors).toEqual([]);
		// The new Run's own command ends by its outcome (the fixture's exit 7), and the replay's reused
		// item id reaches only that row: the lost one waits for no finish from the dead app-server.
		expect(ledger.commands).toEqual([
			lostRow,
			{ status: "error", runId: ledger.ends[1]?.runId, endedBy: null },
		]);
		followUps.push({
			case: `reconnect; first list ${list}`,
			rowWhileHeld: row["checkingTasks"],
			endsWhileHeld: reconnected.ends,
			snapshots: ledger.snapshots,
			ends: ledger.ends,
			listCallsOnNewConnection: captured(LIST).length,
		});
		proofs.push({
			case: `app-server replaced inside a live runner; its first list ${list}`,
			failedLists: failedLists(),
			labels: ledger.labels,
			snapshots: ledger.snapshots,
			rowsWhileHeld: reconnected.commands,
			rows: ledger.commands,
			ends: ledger.ends,
		});
	});

	it("follows list pages and sends the whole set once", async () => {
		const second = {
			...terminal,
			itemId: "call_second",
			processId: "33819",
			command: "sleep 301",
		};
		const trace = terminalTrace(undefined, [terminal, second]);
		const index = trace.findIndex((row) => row.message?.method === LIST);
		const marker = trace[index];
		const threadId = marker?.message?.params?.["threadId"];
		if (!marker || typeof threadId !== "string")
			throw new Error("Missing the list marker");
		// Codex pages by process id; the next cursor is the last one listed (lane 3245 Q1).
		const at = Number(marker["at"]);
		trace.splice(
			index,
			2,
			...listed(at, 901, threadId, [terminal], { nextCursor: PROCESS }),
			...listed(at, 905, threadId, [second], { cursor: PROCESS }),
		);
		const { fixture, browser, sessionId } = await start("paged", trace);
		await submit(browser, sessionId);
		const row = await rowTasks(
			browser,
			sessionId,
			(tasks) => tasks.length === 2,
		);
		const ledger = await runEnded(fixture, sessionId);
		expect(row["tasks"]).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: PROCESS }),
				expect.objectContaining({ id: "33819" }),
			]),
		);
		// One snapshot with both pages: a page alone never replaces the set (8.3, 2816).
		expect(ledger.snapshots.filter((tasks) => tasks.length > 0)).toEqual([
			[
				expect.objectContaining({ key: KEY }),
				expect.objectContaining({
					key: { taskId: "33819", runId: "call_second" },
				}),
			],
		]);
		expect(
			captured(LIST).filter(
				(row) => row.message?.params?.["cursor"] === PROCESS,
			).length,
		).toBeGreaterThanOrEqual(1);
		expect(ledger.errors).toEqual([]);
		followUps.push({
			case: "paged",
			row: row["tasks"],
			snapshots: ledger.snapshots,
			listCalls: captured(LIST).map((row) => row.message?.params ?? null),
		});
	});

	it("keeps a terminal's row open past its Run's end and a correction snapshot, linked by its process id, until its own finish (82tn.45, 819ve.29)", async () => {
		let held = 0;
		// The reply's final text does not extend what streamed, so Codex's translator snapshots the
		// message while the command runs in the background: the snapshot must not end its row.
		const corrected = (row: TraceRow): TraceRow => {
			const item = row.message?.params?.["item"] as
				| { type?: string }
				| undefined;
			return row.message?.method === "item/completed" &&
				item?.type === "agentMessage"
				? {
						...row,
						message: {
							...row.message,
							params: {
								...row.message.params,
								item: { ...item, text: "Hello from the corrected model." },
							},
						},
					}
				: row;
		};
		const { fixture, browser, sessionId } = await start(
			"tool-row",
			terminalTrace((turn) => {
				held = turn.at - 1;
				return [
					...listed(turn.at, 903, turn.threadId, []),
					late(turn.at, turn, "completed", 0),
				];
			}).map(corrected),
		);
		writeFileSync(gatePath, String(held));
		await submit(browser, sessionId);
		await rowTasks(browser, sessionId, (tasks) => tasks.length === 1);
		const ended = await runEnded(fixture, sessionId);
		const snapshotted = ended.snapshotTools.filter(
			({ callID }) => callID === "call_fixture",
		);
		expect(snapshotted).toEqual([
			expect.objectContaining({
				state: expect.objectContaining({ status: "running" }),
			}),
		]);
		expect(snapshotted[0]?.state).not.toHaveProperty("outcome");
		// The Run has ended while Codex still lists the terminal: its row is background work, which
		// the adapter marked when the turn ended with the command still running (ADR-0017 3).
		expect(ended.command).toEqual({
			status: null,
			runId: ended.ends[0]?.runId,
			endedBy: null,
			background: 1,
			taskId: PROCESS,
		});
		const cursor = browser.frames.length;
		writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
		await browser.waitFor(
			(message) =>
				message["type"] === "transcript_message" &&
				message["sessionId"] === sessionId &&
				Array.isArray(message["parts"]) &&
				message["parts"].some(
					(part: { callID?: string; state?: { status?: string } }) =>
						part.callID === "call_fixture" &&
						part.state?.status === "completed",
				),
			cursor,
		);
		const finished = read(fixture, sessionId);
		expect(finished.command).toEqual({
			status: "completed",
			runId: ended.ends[0]?.runId,
			endedBy: null,
			background: 1,
			taskId: PROCESS,
		});
		expect(finished.ends).toEqual(ended.ends);
		expect(finished.errors).toEqual([]);
		toolRows.push({
			case: "terminal row outlives its Run",
			atRunEnd: ended.command,
			finished: finished.command,
			ends: finished.ends,
			snapshots: finished.snapshots,
		});
	});

	it("keeps the set when a list fails, shows nothing new, and recovers at the next list", async () => {
		let held = 0;
		const trace = terminalTrace((turn) => {
			held = turn.at - 1;
			return [
				...listed(held, 903, turn.threadId, "error"),
				...listed(turn.at, 904, turn.threadId, []),
				late(turn.at, turn, "completed", 0),
			];
		});
		const started = Number(
			trace.find((row) => row.message?.method === LIST)?.["at"],
		);
		const { fixture, browser, sessionId } = await start("list-fails", trace);
		// The list at turn completion fails; one at the command's start may fail too, by timing.
		const failed = () => {
			const all = rows<TraceRow>(capturePath);
			const done = all.findIndex(
				(row) => row.message?.method === "turn/completed",
			);
			return done < 0
				? []
				: all
						.slice(done)
						.filter((row) => row.dir === "in" && row.message?.error);
		};
		// The list at the command's start names it in its turn, so no run is listed yet; the list at
		// turn completion then fails, and the start alone shows the command.
		writeFileSync(gatePath, String(started));
		await submit(browser, sessionId);
		// test-waits-allow polling: the first list reaches only the store's events.
		await vi.waitFor(
			() => expect(read(fixture, sessionId).snapshots).toEqual([[]]),
			{ timeout: TIMEOUT },
		);
		writeFileSync(gatePath, String(held));
		await rowTasks(browser, sessionId, (tasks) => tasks.length === 1);
		const ended = await runEnded(fixture, sessionId);
		// test-waits-allow polling: the failed list's reply reaches only the app-server capture.
		await vi.waitFor(() => expect(failed()).toHaveLength(1));
		// Gap (2817): no outcome is named for a failed list; the set stays as last sent.
		const kept = read(fixture, sessionId);
		expect(kept.snapshots).toEqual([[]]);
		expect(ended.ends.map(({ outcome }) => outcome)).toEqual(["completed"]);
		expect(kept.errors).toEqual([]);
		// The command's late finish ends its run, whatever the next list says.
		const cursor = browser.frames.length;
		writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
		await rowTasks(browser, sessionId, (tasks) => tasks.length === 0, cursor);
		const ledger = await runEnded(fixture, sessionId);
		expect(ledger.ends).toEqual(ended.ends);
		expect(ledger.snapshots).toEqual([[]]);
		expect(ledger.errors).toEqual([]);
		followUps.push({
			case: "list fails",
			failedReplies: failed().map((row) => row.message?.error),
			snapshotsAfterFailure: kept.snapshots,
			snapshots: ledger.snapshots,
			ends: ledger.ends,
		});
	});

	it("fails a stop at once when the app-server has exited, keeps the terminal, and opens nothing", async () => {
		let held = 0;
		const { fixture, browser, sessionId } = await start(
			"dead-stop",
			terminalTrace((turn) => {
				held = turn.at - 1;
				return [exit(turn.at)];
			}),
		);
		writeFileSync(gatePath, String(held));
		await submit(browser, sessionId);
		await rowTasks(browser, sessionId, (tasks) => tasks.length === 1);
		await runEnded(fixture, sessionId);
		writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
		// test-waits-allow polling: the app-server's exit reaches only its capture.
		await vi.waitFor(() =>
			expect(rows<TraceRow>(capturePath).at(-1)?.dir).toBe("exit"),
		);
		const asked = Date.now();
		expect(
			await Effect.runPromise(
				browser.rpc.StopTasks({ sessionId, tasks: [PROCESS] }),
			),
		).toEqual({ ok: true });
		const failure = {
			message: await failedStopNotice(browser, sessionId),
		};
		const elapsed = Date.now() - asked;
		expect(failure.message).toMatch(/could not stop .*still running/i);
		// 8.4 (2866): a failed stop is a diagnostic at once.
		expect(elapsed).toBeLessThan(5_000);
		const ledger = read(fixture, sessionId);
		expect(ledger.outbox).toEqual([{ status: "failed", taskId: PROCESS }]);
		// No terminate to the dead transport, and no new app-server opened for the stop.
		expect(captured(TERMINATE)).toEqual([]);
		expect(rows<TraceRow>(capturePath).at(-1)?.dir).toBe("exit");
		// 8.3 (2817): no later list omitted the terminal, so it stays listed.
		expect(ledger.snapshots.at(-1)).toEqual([
			expect.objectContaining({ key: KEY }),
		]);
		expect(ledger.errors).toEqual([]);
		followUps.push({
			case: "dead stop",
			message: failure.message,
			elapsedMs: elapsed,
			outbox: ledger.outbox,
			snapshots: ledger.snapshots,
		});
	});

	it("counts a stop as done when Codex finds the terminal already gone and the next list omits it", async () => {
		const { fixture, browser, sessionId } = await start(
			"already-gone",
			terminalTrace((turn) => [
				...terminate(turn.at, turn.threadId, false),
				...listed(turn.at + 1, 903, turn.threadId, []),
			]),
			{ CONDUIT_TEST_STOP_ABORT_WAIT_MS: "2000" },
		);
		await submit(browser, sessionId);
		await rowTasks(browser, sessionId, (tasks) => tasks.length === 1);
		await runEnded(fixture, sessionId);
		const cursor = browser.frames.length;
		// The reply comes from the runner's own post-stop list, not from whether that list's
		// snapshot reached the ledger before the handler looked (G8, 2866).
		expect(
			await Effect.runPromise(
				browser.rpc.StopTasks({ sessionId, tasks: [PROCESS] }),
			),
		).toEqual({ ok: true });
		const row = await rowTasks(
			browser,
			sessionId,
			(tasks) => tasks.length === 0,
			cursor,
		);
		const ledger = read(fixture, sessionId);
		expect(captured(TERMINATE)).toHaveLength(1);
		expect(ledger.outbox).toEqual([{ status: "completed", taskId: PROCESS }]);
		// No finish was ever heard, so the ledger does not claim one (hyx7k.7).
		expect(ledger.taskRuns).toEqual(["Ended lost stop unconfirmed"]);
		expect(ledger.snapshots.at(-1)).toEqual([]);
		expect(ledger.errors).toEqual([]);
		followUps.push({
			case: "already gone",
			row: row["tasks"],
			outbox: ledger.outbox,
			snapshots: ledger.snapshots,
		});
	});

	// 82tn.32.33.6 box 4 (CONTRACT.md 2988-2989): a Codex server links to the one terminal whose
	// command and cwd match. Audit failure modes 5-12.
	it("links a Codex server to the one terminal matching its command and cwd, and that task reads serving", async () => {
		const root = realpathSync(
			resolve("test-results/codex-background-terminals"),
		);
		const work = join(root, "server-link-work");
		const elsewhere = join(root, "server-link-elsewhere");
		for (const dir of [work, elsewhere]) mkdirSync(dir, { recursive: true });
		const script = `const server = require("node:http").createServer((_, res) => res.end("ok"));
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;
		for (const name of ["linked.cjs", "twin.cjs", "moved.cjs"])
			writeFileSync(join(work, name), script);
		// As Codex lists them: the command as written and the shell's cwd.
		const entry = (processId: string, command: string, cwd: string) => ({
			...terminal,
			itemId: `call_${processId}`,
			processId,
			command,
			cwd,
		});
		const linked = entry("701", "node linked.cjs; true", work);
		const others = [
			entry("702", "node twin.cjs; true", work),
			entry("703", "node twin.cjs; true", work),
			entry("704", "node moved.cjs; true", elsewhere),
		];
		let threadId = "";
		let held = 0;
		const { fixture, browser, sessionId } = await start(
			"server-link",
			terminalTrace(
				(turn) => {
					threadId = turn.threadId;
					held = turn.at - 1;
					// Later the recorded command, the twins and the moved one exit: only the linked one is left.
					return [
						...listed(turn.at, 903, turn.threadId, [linked]),
						late(turn.at, turn, "completed", 0),
						...others.map((other) =>
							late(
								turn.at,
								{ ...turn, item: commandItem(turn.item, other) },
								"completed",
								0,
							),
						),
					];
				},
				[linked, ...others],
			),
			{
				CONDUIT_PORT_WATCH_INTERVAL_MS: "200",
				CONDUIT_PORT_WATCH_HOLD_MS: "400",
			},
		);
		writeFileSync(gatePath, String(held));
		await submit(browser, sessionId);
		await runEnded(fixture, sessionId);

		// Each server runs under `zsh -c`, as Codex starts a command, marked with the thread id.
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
			CODEX_THREAD_ID: threadId,
		};
		for (const marker of ["CONDUIT_SESSION_ID", "CONDUIT_OPENCODE_SESSION_ID"])
			delete env[marker];
		const shells: number[] = [];
		const serve = async (command: string) => {
			const shell = spawn("/bin/zsh", ["-c", command], {
				cwd: work,
				env,
				detached: true,
				stdio: ["ignore", "pipe", "inherit"],
			});
			shells.push(shell.pid ?? 0);
			const { value } = await createInterface({
				input: shell.stdout ?? process.stdin,
			})
				[Symbol.asyncIterator]()
				.next();
			return JSON.parse(String(value)) as { pid: number; port: number };
		};
		try {
			const servers = {
				linked: await serve("node linked.cjs; true"),
				twin: await serve("node twin.cjs; true"),
				moved: await serve("node moved.cjs; true"),
			};
			const row = (frame: Record<string, unknown>) =>
				frame["type"] === "session_shown" && frame["id"] === sessionId
					? (frame as {
							servers?: readonly { port: number }[];
							background?: string;
							tasks: readonly { id: string }[];
							checkingTasks: readonly unknown[];
						})
					: undefined;
			const working = await browser.waitFor(
				(frame) =>
					row(frame)?.servers?.length === 3 &&
					row(frame)?.background !== undefined,
			);
			// The unlinked terminals are still work.
			expect(row(working)?.background).toBe("working");
			const db = new Database(fixture.daemonStorePath(), { readonly: true });
			const seen = (
				db
					.prepare(
						"SELECT data FROM events WHERE session_id = ? AND type = 'evidence.server_seen' ORDER BY sequence",
					)
					.all(sessionId) as { data: string }[]
			).map(
				({ data }) =>
					JSON.parse(data) as {
						server: { port: number };
						taskKey?: { taskId: string };
					},
			);
			db.close();
			const links = Object.fromEntries(
				Object.entries(servers).map(([name, { port }]) => [
					name,
					seen.find(({ server }) => server.port === port)?.taskKey ?? null,
				]),
			);
			expect(links).toEqual({
				linked: { taskId: "701", runId: "call_701" },
				twin: null,
				moved: null,
			});

			// The twins and the moved one end: the linked task serves, so the row is calm. A list may
			// leave one out before its end frame is read; the row is checking until that end (8.3).
			const cursor = browser.frames.length;
			writeFileSync(gatePath, String(Number.MAX_SAFE_INTEGER));
			const calm = await browser.waitFor(
				(frame) =>
					row(frame)?.tasks.length === 1 &&
					row(frame)?.checkingTasks.length === 0 &&
					row(frame)?.background === "serving",
				cursor,
			);
			expect(row(calm)).toMatchObject({
				tasks: [{ id: "701" }],
				status: "idle",
				attention: "monitoring",
			});
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/82tn-32-33-6-codex-task-link.json",
				`${JSON.stringify({ ticket: "conduit-test-82tn.32.33.6", servers, links, seen, working: row(working), calm: row(calm) }, null, 2)}\n`,
			);
		} finally {
			for (const pid of shells)
				try {
					process.kill(-pid, "SIGKILL");
				} catch {}
		}
	});
});
