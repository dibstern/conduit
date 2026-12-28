// Claude goals as native commands end to end (82tn.32.26; CONTRACT.md 8.1, 8.5, 8.6), over the
// isolated process harness and the fake Claude process SDK. How it could fail (lane-3226 audit.md):
// 12. a clear goes with priority "now";
// 13. a clear interrupts the running turn;
// 14. Stop clears the goal by itself, or the queued clear never runs after Stop;
// 15. the clear's zero-turn result ends the foreground Run, or starts a wake Run;
// 16. the clear waits in the inbox behind the busy turn instead of reaching Claude at once;
// 22. an idle clear does not complete at once;
// 23. Stop during Clearing leaves the clear queued;
// 29-31. with no live process the clear fails, waits for a user message instead of launching
//     Claude, renders the clear's reply as chat or starts a Run;
// 1xjj0. with no live process a set waits for a user message, or Claude never starts work on it;
// 34. the row shows no phase while Claude queues the clear, or keeps it after the reply;
// 37, 39, 40. the process dies after the clear is sent and the clear is never resent, is resent
//     under the dead id, or waits for a user message;
// 42. Pause or Resume reaches Claude, which has no goal pause, instead of being refused.
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	evolve,
	initialSessionLedgerState,
	recordsEvent,
	viewLedger,
} from "../../../src/lib/provider/run-ledger/run-ledger-decider.js";
import {
	decodeChange,
	type RecordKind,
} from "../../../src/lib/provider/run-ledger/run-ledger-records.js";
import { makeProductionProcessTable } from "../../../src/lib/provider/runner/process-table.js";
import type { ProcessMark } from "../../helpers/fake-claude-process-sdk.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";

const EVIDENCE = "test-results/lane-3226-claude-goals.json";
const processTable = makeProductionProcessTable();

const read = (harness: ProcessHarness, sessionId: string) => {
	const db = new Database(harness.daemonStorePath(), { readonly: true });
	try {
		const records = db
			.prepare<[string], { kind: RecordKind; key: string; value: string }>(
				"SELECT kind, key, value_json AS value FROM run_ledger_records WHERE session_id = ? ORDER BY id",
			)
			.all(sessionId);
		return {
			nativeCommands: viewLedger(
				evolve(
					initialSessionLedgerState(sessionId, "claude"),
					recordsEvent(
						records.map(({ kind, key, value }) =>
							decodeChange({ kind, key, value: JSON.parse(value) }),
						),
					),
				),
			).nativeCommands,
			runs: db
				.prepare(
					"SELECT id, status FROM provider_runs WHERE session_id = ? ORDER BY rowid",
				)
				.all(sessionId) as { id: string; status: string }[],
			events: (
				db
					.prepare(
						"SELECT type FROM events WHERE session_id = ? ORDER BY sequence",
					)
					.all(sessionId) as { type: string }[]
			).map(({ type }) => type),
		};
	} finally {
		db.close();
	}
};

const sessionRow = async (harness: ProcessHarness, sessionId: string) =>
	(
		await harness.requestRpc({
			_tag: "ListDaemonSessions",
			projectSlug: "process-test",
		})
	).sessions.find((session) => session.id === sessionId);

const goalPhase = async (harness: ProcessHarness, sessionId: string) =>
	(
		await harness.requestRpc({
			_tag: "ListDaemonSessions",
			projectSlug: "process-test",
		})
	).sessions.find((session) => session.id === sessionId)?.goalPhase;

describe("Claude goals as native commands", () => {
	let harness: ProcessHarness | undefined;
	const proofs: Record<string, unknown>[] = [];
	afterEach(async () => {
		await harness?.dispose();
		harness = undefined;
	});
	beforeAll(() => mkdirSync("test-results", { recursive: true }));
	afterAll(() => {
		writeFileSync(
			EVIDENCE,
			JSON.stringify({ ticket: "conduit-test-82tn.32.26", proofs }, null, 2),
		);
		const scratch = process.env["LANE_EVIDENCE_DIR"];
		if (scratch)
			copyFileSync(EVIDENCE, `${scratch}/lane-3226-claude-goals.json`);
	});

	const start = async (options: { restartProof?: true } = {}) => {
		harness = ProcessHarness.create({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			...options,
		});
		await harness.restart();
		const browser = await harness.connect();
		await browser.setAutoSettle(null);
		return { fixture: harness, browser };
	};

	it("completes an idle clear at once, without a Run", async () => {
		const { fixture, browser } = await start();
		const sessionId = await browser.createSession("Claude goal idle clear");
		await browser.send(sessionId, "goal-idle-seed");
		const before = read(fixture, sessionId);
		const commandId = randomUUID();
		await fixture.requestRpc({ _tag: "ClearGoal", sessionId, commandId });
		// test-waits-allow polling: the native command's result reaches the store with no browser frame.
		const after = await vi.waitFor(() => {
			const ledger = read(fixture, sessionId);
			expect(ledger.nativeCommands).toEqual([{ commandId, tag: "Completed" }]);
			return ledger;
		}, 10_000);
		const input = await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === "/goal clear",
		);
		// 8.6: never priority "now"; 8.2: its zero-turn result starts and ends no Run.
		expect(input).not.toMatchObject({ priority: "now" });
		expect(after.runs).toEqual(before.runs);
		expect(after.events).not.toContain("evidence.turn_started");
		proofs.push({
			case: "idle-clear",
			sessionId,
			input,
			nativeCommands: after.nativeCommands,
			runs: after.runs,
		});
	});

	it("queues a mid-turn clear behind the turn without interrupting it, and Stop then runs it", async () => {
		const { fixture, browser } = await start();
		const sessionId = await browser.createSession("Claude goal mid-turn clear");
		const turn = browser
			.send(sessionId, "goal-long-turn")
			.catch(() => undefined);
		await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === "goal-long-turn",
		);
		const commandId = randomUUID();
		await fixture.requestRpc({ _tag: "ClearGoal", sessionId, commandId });
		const queued = await fixture.waitForMark(
			(mark) => mark.kind === "input-queued" && mark.prompt === "/goal clear",
		);
		// test-waits-allow polling: Claude's queued receipt reaches the store with no browser frame.
		const whileQueued = await vi.waitFor(() => {
			const ledger = read(fixture, sessionId);
			expect(ledger.nativeCommands).toEqual([{ commandId, tag: "Queued" }]);
			return ledger;
		}, 10_000);
		// test-waits-allow polling: the row follows the arm's hand-over, which sends no frame here.
		const phaseWhileQueued = await vi.waitFor(async () => {
			const phase = await goalPhase(fixture, sessionId);
			expect(phase).toEqual({
				tag: "Pending",
				action: { kind: "clear" },
				send: "Queued",
			});
			return phase;
		}, 10_000);
		// 8.6: the clear never interrupts the turn, and never goes with priority "now".
		expect(queued).not.toMatchObject({ priority: "now" });
		expect(whileQueued.runs.map(({ status }) => status)).toEqual(["running"]);
		expect(
			fixture.marks.some((mark) => mark.kind === "query-interrupted"),
		).toBe(false);
		await fixture.requestRpc({
			_tag: "CancelSession",
			sessionId,
			commandId: randomUUID(),
		});
		await turn;
		// test-waits-allow polling: the interrupted Run and the clear's result reach the store with no browser frame.
		const after = await vi.waitFor(() => {
			const ledger = read(fixture, sessionId);
			expect(ledger.nativeCommands).toEqual([{ commandId, tag: "Completed" }]);
			expect(ledger.runs.map(({ status }) => status)).toEqual(["interrupted"]);
			return ledger;
		}, 10_000);
		const interrupted = fixture.marks.findIndex(
			(mark) => mark.kind === "query-interrupted",
		);
		const ran = fixture.marks.findIndex(
			(mark) => mark.kind === "enqueue" && mark.prompt === "/goal clear",
		);
		// Stop interrupts, then the clear runs (8.6).
		expect(interrupted).toBeGreaterThanOrEqual(0);
		expect(ran).toBeGreaterThan(interrupted);
		expect(after.events).not.toContain("evidence.turn_started");
		// test-waits-allow polling: the reply's confirmation reaches the row with no browser frame.
		await vi.waitFor(
			async () => expect(await goalPhase(fixture, sessionId)).toBeUndefined(),
			10_000,
		);
		proofs.push({
			case: "mid-turn-clear-then-stop",
			phaseWhileQueued,
			sessionId,
			queued,
			nativeCommands: {
				whileQueued: whileQueued.nativeCommands,
				after: after.nativeCommands,
			},
			runs: { whileQueued: whileQueued.runs, after: after.runs },
			order: { interrupted, ran },
		});
	});

	// A session can hold no live Claude query in two ways: no runner process at all, or a process
	// pre-warmed when the session opened. A goal action is a message to Claude, so either launches
	// Claude for it with no user message (1xjj0; CONTRACT.md 8.5, 8.6).
	it.each([
		{ state: "cold", preWarm: false },
		{ state: "pre-warmed", preWarm: true },
	])("launches Claude for a clear made with no live query ($state), which completes at once", async ({
		state,
		preWarm,
	}) => {
		const { fixture, browser } = await start();
		const sessionId = await browser.createSession(`Claude goal ${state} clear`);
		if (preWarm) await browser.preWarmSession(sessionId);
		const commandId = randomUUID();
		await fixture.requestRpc({ _tag: "ClearGoal", sessionId, commandId });
		// test-waits-allow polling: the clear's result reaches the store with no browser frame.
		const after = await vi.waitFor(() => {
			const ledger = read(fixture, sessionId);
			expect(ledger.nativeCommands).toEqual([{ commandId, tag: "Completed" }]);
			return ledger;
		}, 15_000);
		const clear = await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === "/goal clear",
		);
		// 8.6: never priority "now"; an idle clear's zero-turn result starts and ends no Run.
		expect(clear).not.toMatchObject({ priority: "now" });
		expect(after.runs).toEqual([]);
		expect(after.events).not.toContain("evidence.turn_started");
		expect(after.events).not.toContain("evidence.main_thread_idle");
		const db = new Database(fixture.daemonStorePath(), { readonly: true });
		const replyAsChat = db
			.prepare(
				"SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND (type LIKE 'message.%' OR type LIKE 'text.%') AND data LIKE '%Goal cleared%'",
			)
			.get(sessionId) as { n: number };
		db.close();
		expect(replyAsChat.n).toBe(0);
		// test-waits-allow polling: the reply's confirmation reaches the row with no browser frame.
		await vi.waitFor(
			async () => expect(await goalPhase(fixture, sessionId)).toBeUndefined(),
			10_000,
		);
		// The launched query serves the next message, with no second launch.
		const text = `goal-after-${state}-clear`;
		await browser.send(sessionId, text);
		const prompt = await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === text,
		);
		expect(prompt).toMatchObject({
			queryId: clear.kind === "enqueue" ? clear.queryId : undefined,
		});
		proofs.push({
			case: `${state}-clear-launches-claude`,
			sessionId,
			clear,
			nativeCommands: after.nativeCommands,
			runs: after.runs,
		});
	});

	it.each([
		{ state: "cold", preWarm: false },
		{ state: "pre-warmed", preWarm: true },
	])("launches Claude for a goal set with no live query ($state), which starts work on it", async ({
		state,
		preWarm,
	}) => {
		const { fixture, browser } = await start();
		const sessionId = await browser.createSession(`Claude goal ${state} set`);
		if (preWarm) await browser.preWarmSession(sessionId);
		const commandId = randomUUID();
		const condition = `Finish the ${state} goal`;
		await fixture.requestRpc({
			_tag: "SetGoal",
			sessionId,
			commandId,
			condition,
		});
		// test-waits-allow polling: the set's result and its wake reach the store with no browser frame.
		const after = await vi.waitFor(() => {
			const ledger = read(fixture, sessionId);
			expect(ledger.nativeCommands).toEqual([{ commandId, tag: "Completed" }]);
			expect(ledger.events).toContain("evidence.turn_ended");
			return ledger;
		}, 15_000);
		// 8.6: a set starts a wake Run, Claude's own turn, which its result ends.
		expect(after.runs).toEqual([]);
		expect(
			after.events.filter((type) => type.startsWith("evidence.turn_")),
		).toEqual(["evidence.turn_started", "evidence.turn_ended"]);
		expect(after.events).toContain("evidence.main_thread_idle");
		// test-waits-allow polling: the reply's confirmation reaches the row with no browser frame.
		const row = await vi.waitFor(async () => {
			const now = await sessionRow(fixture, sessionId);
			expect(now?.goalPhase).toBeUndefined();
			expect(now?.goalState?.goal?.condition).toBe(condition);
			return now;
		}, 10_000);
		const set = await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === `/goal ${condition}`,
		);
		proofs.push({
			case: `${state}-set-launches-claude`,
			sessionId,
			set,
			nativeCommands: after.nativeCommands,
			events: after.events,
			goalState: row?.goalState,
		});
	});

	// Claude replies "Goal set:" at once but runs the goal's work under the /goal input, so the
	// result naming that input can come hours later. The reply alone confirms the set (t10wc).
	it("confirms a goal set from its reply while the goal's work is still running", async () => {
		// restartProof gives the fake its release-file directory.
		const { fixture, browser } = await start({ restartProof: true });
		const sessionId = await browser.createSession("Claude goal set mid-work");
		await browser.send(sessionId, "goal-idle-seed");
		const commandId = randomUUID();
		const condition = "Hold the goal's work open";
		await fixture.requestRpc({
			_tag: "SetGoal",
			sessionId,
			commandId,
			condition,
		});
		// test-waits-allow polling: the reply's confirmation reaches the row with no browser frame.
		const row = await vi.waitFor(async () => {
			const now = await sessionRow(fixture, sessionId);
			expect(now?.goalPhase).toBeUndefined();
			expect(now?.goalState?.goal?.condition).toBe(condition);
			return now;
		}, 10_000);
		const during = read(fixture, sessionId);
		expect(during.nativeCommands).not.toEqual([
			{ commandId, tag: "Completed" },
		]);
		expect(during.events).not.toContain("evidence.turn_ended");
		writeFileSync(join(fixture.root, "release-goal-work"), "");
		// test-waits-allow polling: the work's result reaches the store with no browser frame.
		const after = await vi.waitFor(() => {
			const ledger = read(fixture, sessionId);
			expect(ledger.nativeCommands).toEqual([{ commandId, tag: "Completed" }]);
			expect(ledger.events).toContain("evidence.turn_ended");
			return ledger;
		}, 10_000);
		expect(await goalPhase(fixture, sessionId)).toBeUndefined();
		proofs.push({
			case: "set-confirmed-mid-work",
			sessionId,
			nativeCommandsDuring: during.nativeCommands,
			nativeCommandsAfter: after.nativeCommands,
			goalState: row?.goalState,
		});
	});

	// A query whose SDK stream ended stays in the runner until something replaces it. A goal action
	// replaces it, as a send does, rather than going into its unread prompt queue (1xjj0).
	it("launches a new Claude query for a clear made after the last query's stream ended", async () => {
		const { fixture, browser } = await start();
		const sessionId = await browser.createSession(
			"Claude goal clear after stream end",
		);
		// The fake ends a stall- query's stream once Stop interrupts its turn.
		const stall = "stall-before-clear";
		const stalled = browser.send(sessionId, stall).catch(() => undefined);
		const ended = await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === stall,
		);
		await fixture.requestRpc({
			_tag: "CancelSession",
			sessionId,
			commandId: randomUUID(),
		});
		await stalled;
		const commandId = randomUUID();
		await fixture.requestRpc({ _tag: "ClearGoal", sessionId, commandId });
		// test-waits-allow polling: the clear's result reaches the store with no browser frame.
		const after = await vi.waitFor(() => {
			const ledger = read(fixture, sessionId);
			expect(ledger.nativeCommands).toEqual([{ commandId, tag: "Completed" }]);
			return ledger;
		}, 15_000);
		const clear = await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === "/goal clear",
		);
		expect(clear.kind === "enqueue" && clear.queryId).not.toBe(
			ended.kind === "enqueue" && ended.queryId,
		);
		proofs.push({
			case: "ended-stream-clear-launches-claude",
			sessionId,
			ended,
			clear,
			nativeCommands: after.nativeCommands,
		});
	});

	// A clear the last query took but never read before its stream ended is not that query's to
	// answer: a daemon restart sends it again, and the runner that outlived the daemon launches a
	// new query for it rather than counting it held (1xjj0).
	it("launches Claude after a restart for a clear the ended query never read", async () => {
		const { fixture, browser } = await start({ restartProof: true });
		const sessionId = await browser.createSession(
			"Claude goal clear lost to stream end",
		);
		const stall = "stall-before-unread-clear";
		const stalled = browser.send(sessionId, stall).catch(() => undefined);
		const ended = await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === stall,
		);
		const commandId = randomUUID();
		await fixture.requestRpc({ _tag: "ClearGoal", sessionId, commandId });
		// test-waits-allow polling: the runner's acceptance reaches the store with no browser frame.
		await vi.waitFor(
			() =>
				expect(read(fixture, sessionId).nativeCommands).toEqual([
					expect.objectContaining({ commandId, tag: "Sent" }),
				]),
			10_000,
		);
		// The clear waits in the stalled query's queue; Stop ends that query's stream unread.
		await fixture.requestRpc({
			_tag: "CancelSession",
			sessionId,
			commandId: randomUUID(),
		});
		await stalled;
		const unread = read(fixture, sessionId).nativeCommands;
		expect(unread).toEqual([
			expect.objectContaining({ commandId, tag: "Sent" }),
		]);
		await fixture.kill();
		await fixture.restart();
		await fixture.connect(sessionId);
		// test-waits-allow polling: the clear's result reaches the store with no browser frame.
		const after = await vi.waitFor(() => {
			const ledger = read(fixture, sessionId);
			expect(ledger.nativeCommands).toEqual([{ commandId, tag: "Completed" }]);
			return ledger;
		}, 15_000);
		// The outliving runner's marks reach only the proof file, its daemon's IPC being gone.
		const clears = readAppendedText(join(fixture.root, "sdk-proof.ndjson"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as ProcessMark)
			.filter(
				(mark) => mark.kind === "enqueue" && mark.prompt === "/goal clear",
			);
		expect(clears).toHaveLength(1);
		expect(clears[0]?.kind === "enqueue" && clears[0].queryId).not.toBe(
			ended.kind === "enqueue" && ended.queryId,
		);
		proofs.push({
			case: "unread-clear-relaunches-after-restart",
			sessionId,
			ended,
			unread,
			clears,
			nativeCommands: after.nativeCommands,
		});
	});

	// 82tn.32.44 (lane-3244 audit.md 1-5): a pending Clear survives a daemon restart.
	it("rebuilds a pending clear after a daemon restart: Clearing, then one completed clear", async () => {
		// restartProof lets the fake read the fail and hold markers below.
		const { fixture } = await start({ restartProof: true });
		const browser = await fixture.connect();
		const sessionId = await browser.createSession("Claude goal clear restart");
		// The clear's own launch fails, so the clear is still pending when the daemon dies.
		writeFileSync(join(fixture.root, "fail-next-initialization"), "");
		const commandId = randomUUID();
		await fixture.requestRpc({ _tag: "ClearGoal", sessionId, commandId });
		await fixture.waitForMark((mark) => mark.kind === "initialization-failed");
		const clearing = {
			tag: "Pending",
			action: { kind: "clear" },
			send: "Sent",
		};
		// test-waits-allow polling: the kept clear's phase reaches the row with no browser frame.
		await vi.waitFor(
			async () => expect(await goalPhase(fixture, sessionId)).toEqual(clearing),
			10_000,
		);
		// The restarted daemon launches Claude for the rebuilt clear by itself, in the runner that
		// outlived it; hold that launch so the rebuilt phase can be read first. The old runner's
		// marks reach only the proof file, its daemon's IPC being gone.
		writeFileSync(join(fixture.root, "hold-next-initialization"), "hold");
		const proof = (): ProcessMark[] =>
			readAppendedText(join(fixture.root, "sdk-proof.ndjson"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as ProcessMark);
		await fixture.kill();
		await fixture.restart();
		const after = await fixture.connect(sessionId);
		await after.setAutoSettle(null);
		// test-waits-allow polling: the outliving runner's marks reach only the proof file.
		await vi.waitFor(
			() =>
				expect(
					proof().some((mark) => mark.kind === "initialization-held"),
				).toBe(true),
			10_000,
		);
		// test-waits-allow polling: the rebuilt phase reaches the row with no browser frame.
		const phaseAfterRestart = await vi.waitFor(async () => {
			const phase = await goalPhase(fixture, sessionId);
			expect(phase).toEqual(clearing);
			return phase;
		}, 10_000);
		writeFileSync(join(fixture.root, "release-held-initialization"), "release");
		// test-waits-allow polling: the clear's result reaches the store with no browser frame.
		const ledger = await vi.waitFor(() => {
			const now = read(fixture, sessionId);
			expect(now.nativeCommands).toEqual([{ commandId, tag: "Completed" }]);
			expect(now.runs).toEqual([]);
			return now;
		}, 15_000);
		// test-waits-allow polling: the reply's confirmation reaches the row with no browser frame.
		await vi.waitFor(
			async () => expect(await goalPhase(fixture, sessionId)).toBeUndefined(),
			10_000,
		);
		const clears = proof().filter(
			(mark) => mark.kind === "enqueue" && mark.prompt === "/goal clear",
		);
		expect(clears).toHaveLength(1);
		// A finished clear is not rebuilt as pending by a second restart (lane-3244 audit.md 5).
		await fixture.kill();
		await fixture.restart();
		await fixture.connect(sessionId);
		const phaseAfterSecondRestart = await goalPhase(fixture, sessionId);
		expect(phaseAfterSecondRestart).toBeUndefined();
		const evidence = "test-results/82tn-32-44-claude-clear-restart.json";
		writeFileSync(
			evidence,
			JSON.stringify(
				{
					ticket: "conduit-test-82tn.32.44",
					sessionId,
					phaseAfterRestart,
					clears,
					nativeCommands: ledger.nativeCommands,
					runs: ledger.runs,
					phaseAtEnd: null,
					phaseAfterSecondRestart: phaseAfterSecondRestart ?? null,
				},
				null,
				2,
			),
		);
	});
	// goal-long-turn-unset: the SDK drops its active goal before Claude runs the clear, which is
	// not a confirmation, so the clear is still resent (CONTRACT.md 8.6, 2963).
	it.each([
		"goal-long-turn",
		"goal-long-turn-unset",
	])("resends a clear, launching Claude for it, when the process dies after sending it (%s)", async (turnPrompt) => {
		const { fixture, browser } = await start();
		const sessionId = await browser.createSession("Claude goal process death");
		await browser.send(sessionId, "goal-rebind");
		// test-waits-allow polling: the goal's confirmation reaches the row with no browser frame.
		await vi.waitFor(async () => {
			const row = await sessionRow(fixture, sessionId);
			expect(row?.goalState?.goal?.condition).toBe("After rebinding");
		}, 10_000);
		const turn = browser.send(sessionId, turnPrompt).catch(() => undefined);
		await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === turnPrompt,
		);
		const commandId = randomUUID();
		await fixture.requestRpc({ _tag: "ClearGoal", sessionId, commandId });
		await fixture.waitForMark(
			(mark) => mark.kind === "input-queued" && mark.prompt === "/goal clear",
		);
		if (turnPrompt === "goal-long-turn-unset")
			// test-waits-allow polling: the dropped active goal reaches the row with no browser frame.
			await vi.waitFor(async () => {
				const row = await sessionRow(fixture, sessionId);
				expect(row?.goalState?.goal).toBeFalsy();
			}, 10_000);
		const runner = fixture.marks.find(
			(mark) => mark.kind === "runner-started" && mark.sessionId === sessionId,
		);
		if (runner?.kind !== "runner-started") throw new Error("no runner mark");
		const owned = processTable.identify([runner.pid]).get(runner.pid);
		if (owned?.state !== "running") throw new Error("runner not running");
		const deathMark = fixture.marks.length;
		process.kill(runner.pid, "SIGKILL");
		await turn;
		// The resend launches Claude by itself (1xjj0) and completes there.
		// test-waits-allow polling: the process death and the resend's result reach the store with no browser frame.
		const after = await vi.waitFor(() => {
			const ledger = read(fixture, sessionId);
			expect(ledger.nativeCommands).toEqual([
				{ commandId, tag: "Failed", code: "process_lost" },
				{ commandId: expect.any(String), tag: "Completed" },
			]);
			return ledger;
		}, 15_000);
		const resent = after.nativeCommands[1]?.commandId;
		expect(resent).not.toBe(commandId);
		const later = fixture.marks.slice(deathMark);
		const clears = later.filter(
			(mark) => mark.kind === "enqueue" && mark.prompt === "/goal clear",
		);
		expect(clears).toHaveLength(1);
		// test-waits-allow polling: the reply's confirmation reaches the row with no browser frame.
		await vi.waitFor(async () => {
			const row = await sessionRow(fixture, sessionId);
			expect(row?.goalPhase).toBeUndefined();
			expect(row?.goalState?.goal).toBeFalsy();
		}, 10_000);
		proofs.push({
			case: `process-death-resends-clear (${turnPrompt})`,
			sessionId,
			deadCommand: commandId,
			resent,
			clears,
			nativeCommands: after.nativeCommands,
			runs: after.runs,
		});
	});
	it("refuses Pause and Resume for Claude, which has no goal pause, and sends nothing", async () => {
		const { fixture, browser } = await start();
		const sessionId = await browser.createSession("Claude goal pause");
		await browser.send(sessionId, "goal-pause-seed");
		const refusals = [
			await fixture.requestRpc({
				_tag: "PauseGoal",
				sessionId,
				commandId: randomUUID(),
			}),
			await fixture.requestRpc({
				_tag: "ResumeGoal",
				sessionId,
				commandId: randomUUID(),
			}),
		];
		expect(refusals).toEqual([
			{ ok: false, reason: "goal_pause_unsupported" },
			{ ok: false, reason: "goal_pause_unsupported" },
		]);
		expect(read(fixture, sessionId).nativeCommands).toEqual([]);
		expect(await goalPhase(fixture, sessionId)).toBeUndefined();
		proofs.push({ case: "pause-refused", sessionId, refusals });
	});
});
