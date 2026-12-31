import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeRunnerSocket } from "../../../src/lib/provider/claude/claude-runner-protocol.js";
import type { RunnerMessage } from "../../../src/lib/provider/runner/runner-protocol.js";
import { activeTasks, runsOf } from "../../../src/lib/root-tasks.js";
import {
	type ProcessBrowser,
	ProcessHarness,
	responseChunks,
} from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import { readRoot } from "../../helpers/shown-sessions.js";

/** What an opened session's root message says of it: its status word and its open tasks. */
async function sessionBackground(browser: ProcessBrowser, sessionId: string) {
	const held = await readRoot(browser, sessionId);
	return {
		background: held?.statuses[sessionId],
		tasks: activeTasks(runsOf(held, sessionId)).map((run) => ({
			id: run.key.taskId,
			type: run.taskType,
			kind: run.kind,
			description: run.description,
			openedAt: run.openedAt,
			checking: run.checking,
		})),
	};
}

describe("foreground daemon process harness", () => {
	let harness: ProcessHarness | undefined;

	afterEach(async (context) => {
		if (!harness) return;
		try {
			await harness.dispose();
		} finally {
			mkdirSync("test-results/process-harness", { recursive: true });
			writeFileSync(
				`test-results/process-harness/${context.task.name.replace(/\W+/g, "-")}.json`,
				JSON.stringify(harness.proof(), null, 2),
			);
			harness = undefined;
		}
	});

	it("sends over browser RPC and receives projected response text", async () => {
		harness = await ProcessHarness.start({ enqueueMarkDelayMs: 250 });
		const browser = await harness.connect();
		const sessionId = await browser.createSession();
		const turn = await browser.send(sessionId, "stream-proof");
		expect(turn.chunks.join("")).toBe(responseChunks("stream-proof").join(""));
		expect(turn.done["status"]).toBe("idle");
		await vi.waitFor(
			() => {
				expect(
					harness?.marks.filter((mark) => mark.kind === "enqueue"),
				).toHaveLength(1);
			},
			{ timeout: 5000 },
		);
		expect(harness.generations[0]?.pid).not.toBe(process.pid);
		expect(harness.generations[0]?.instances).toEqual([
			{ managed: false, url: "http://127.0.0.1:0" },
			{ managed: false },
		]);
		expect(harness.generations[0]?.projects).toEqual([harness.projectDir]);
	});

	it("exits locally when the parent IPC channel disappears", async () => {
		harness = await ProcessHarness.start();
		await harness.disconnectParent();
		expect(harness.generations[0]?.exitCode).toBe(0);
		expect(harness.generations[0]?.signal).toBeNull();
	});

	it("kills a tracked detached runner during teardown even without its registration", async () => {
		harness = await ProcessHarness.start();
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Tracked teardown proof");
		await browser.send(sessionId, "tracked-teardown");
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing verified runner");
		await harness.kill();
		process.kill(runner.pid, "SIGSTOP");
		rmSync(`${runner.socketPath}.json`);
		try {
			await harness.dispose();
			expect(harness.runnerPids()).toContain(runner.pid);
			expect(harness.remainingRunnerPids()).toEqual([]);
		} finally {
			try {
				process.kill(runner.pid, "SIGKILL");
			} catch {
				// Successful teardown already killed this fixture-owned PID.
			}
		}
	});

	it("survives SIGKILL, reconnects on the same dirs, and reads persisted history", async () => {
		harness = await ProcessHarness.start();
		const browser = await harness.connect();
		const sessionId = await browser.createSession();
		await browser.send(sessionId, "restart-proof");
		const before = await browser.history(sessionId);
		expect(before.map((message) => message.role)).toEqual([
			"user",
			"assistant",
		]);
		expect(before[0]?.text).toBe("restart-proof");
		expect(before[1]?.parts?.map((part) => part.text ?? "").join("")).toBe(
			responseChunks("restart-proof").join(""),
		);
		await harness.kill();
		expect(harness.generations[0]?.signal).toBe("SIGKILL");
		await harness.restart();
		const reconnected = await harness.connect(sessionId);
		const after = await reconnected.history(sessionId);
		expect(after).toEqual(before);
		expect(harness.generations[1]?.pid).not.toBe(harness.generations[0]?.pid);
		expect(harness.generations[1]?.projects).toEqual([harness.projectDir]);
		await reconnected.send(sessionId, "after-restart-proof");
		const continued = await reconnected.history(sessionId);
		expect(continued.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		expect(new Set(continued.map((message) => message.id)).size).toBe(4);
	});

	it("restores background tasks after each server restart without another SDK message", async () => {
		harness = await ProcessHarness.start({ restartProof: true });
		let browser = await harness.connect();
		const sessionId = await browser.createSession("Background restart proof");
		await browser.send(sessionId, "restart-background-work");
		const expected = {
			// 8.2 (CONTRACT.md 2778-2781): a shell is work.
			background: "working",
			tasks: [
				{
					id: "restart-background-task",
					type: "local_bash",
					kind: "shell",
					description: "Background restart proof",
					openedAt: expect.any(Number),
					checking: false,
				},
			],
		};
		const states: Awaited<ReturnType<typeof sessionBackground>>[] = [];
		try {
			await vi.waitFor(
				async () => {
					expect(await sessionBackground(browser, sessionId)).toEqual(expected);
					expect(
						harness?.marks.filter((mark) => mark.kind === "background-work"),
					).toHaveLength(1);
				},
				{ timeout: 5000 },
			);
			states.push(await sessionBackground(browser, sessionId));
			const runner = harness.marks.find(
				(mark) => mark.kind === "runner-started",
			);
			if (runner?.kind !== "runner-started")
				throw new Error("Missing background runner proof");
			for (let restart = 0; restart < 2; restart++) {
				await harness.kill();
				expect(() => process.kill(runner.pid, 0)).not.toThrow();
				await harness.restart();
				browser = await harness.connect(sessionId);
				await vi.waitFor(
					async () => {
						states[restart + 1] = await sessionBackground(browser, sessionId);
						// Start time included, so the elapsed timer doesn't reset.
						expect(states[restart + 1]).toEqual(states[0]);
					},
					{ timeout: 5000 },
				);
				expect(
					harness.marks.filter((mark) => mark.kind === "runner-started").at(-1),
				).toMatchObject({ pid: runner.pid, socketPath: runner.socketPath });
			}
			const sdkMarks = readAppendedText(join(harness.root, "sdk-proof.ndjson"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { kind: string });
			expect(
				sdkMarks.filter((mark) => mark.kind === "background-work"),
			).toHaveLength(1);
			expect(sdkMarks.filter((mark) => mark.kind === "enqueue")).toHaveLength(
				1,
			);
			expect(sdkMarks.filter((mark) => mark.kind === "query")).toHaveLength(1);
		} finally {
			mkdirSync("test-results/process-harness", { recursive: true });
			writeFileSync(
				"test-results/process-harness/background-restart-state.json",
				JSON.stringify(
					{ sessionId, before: states[0], after: states.slice(1) },
					null,
					2,
				),
			);
		}
	}, 60_000);

	// 8.3: a fresh launch has no tasks; a reattach is unknown until the runner confirms that every
	// fact it held has gone out.
	it("reads a reattached runner's tasks as checking until it confirms them", async () => {
		harness = await ProcessHarness.start({ restartProof: true });
		let browser = await harness.connect();
		const sessionId = await browser.createSession("Background checking proof");
		type State = {
			readonly background: unknown;
			readonly tasks: readonly unknown[];
			readonly checkingTasks: readonly string[];
		};
		const states: Record<string, State> = {};
		const none: State = {
			background: "idle",
			tasks: [],
			checkingTasks: [],
		};
		const checking: State = { ...none, background: "unknown" };
		const stateOf = (row: Record<string, unknown>): State => ({
			background: row["background"],
			tasks: row["tasks"] as unknown[],
			checkingTasks: (row["checkingTasks"] as { id: string }[]).map(
				(task) => task.id,
			),
		});
		const rows = (cursor: number) =>
			browser.frames
				.slice(cursor)
				.flatMap(({ message }) =>
					message["type"] === "session_shown" && message["id"] === sessionId
						? [stateOf(message)]
						: [],
				);
		// The session as the sidebar shows it, waited for by frame rather than polled.
		const settle = async (
			name: string,
			matches: (state: State) => boolean,
			cursor = 0,
		) => {
			try {
				states[name] = stateOf(
					await browser.waitFor(
						(message) =>
							message["type"] === "session_shown" &&
							message["id"] === sessionId &&
							matches(stateOf(message)),
						cursor,
						5000,
					),
				);
			} catch (cause) {
				states[name] = rows(cursor).at(-1) ?? none;
				throw cause;
			}
		};
		const same = (expected: State) => (state: State) =>
			JSON.stringify(state) === JSON.stringify(expected);
		// The labels under which the runner's tasks became known, in order (8.2-8.4, D44).
		const knownLabels = () => {
			const db = new DatabaseSync(harness?.daemonStorePath() ?? "", {
				readOnly: true,
			});
			try {
				return (
					db
						.prepare(
							"SELECT json_extract(c.value, '$.value.latest') AS label FROM run_ledger_entries e, json_each(e.changes_json) c WHERE e.session_id = ? AND json_extract(c.value, '$.kind') = 'runner' AND json_extract(c.value, '$.value.tasks') = 'Known' ORDER BY e.entry_seq",
						)
						.all(sessionId) as { label: string }[]
				).map(({ label }) => label);
			} finally {
				db.close();
			}
		};
		const querySeqOf = (label: string | undefined) =>
			Number(label?.slice(label.lastIndexOf(":") + 1));
		let labels: string[] = [];
		const restart = async (holdCatchUp: boolean) => {
			await harness?.kill();
			await harness?.restart(
				holdCatchUp
					? {
							serviceEnvironment: {
								CONDUIT_TEST_HOLD_RUNNER_OUTPUT: "evidence.tasks_confirmed",
							},
						}
					: {},
			);
			browser = (await harness?.connect(sessionId)) ?? browser;
		};
		try {
			await settle("fresh", (state) => state.background !== undefined);
			expect(states["fresh"]).toEqual(none);
			await browser.send(sessionId, "restart-background-work");
			await settle("launched", (state) => state.tasks.length > 0);
			expect(states["launched"]?.tasks).toMatchObject([
				{ id: "restart-background-task", kind: "shell" },
			]);
			const launched = states["launched"] ?? none;
			// The same query reattached: checking while its confirmation is held.
			await restart(true);
			await settle(
				"same-query",
				// F11: a checking run is still open, so the session still reads working.
				same({
					...none,
					background: "working",
					checkingTasks: ["restart-background-task"],
				}),
			);
			await restart(false);
			await settle("caught-up", same(launched));
			// Its task finishes, the query ends and the next send starts another in the same runner.
			const ending = browser.frames.length;
			writeFileSync(join(harness.root, "restart-background-change"), "finish");
			await settle("ended", same(none), ending);
			// Failure modes (lane audit 193-196): 193. the new query keeps the ended query's label;
			// 194. the new query lists nothing, so the session reads as checking until a task starts;
			// 195. the host confirms under the ended query's label, which the ledger ignores, so a
			// reattach reads as checking for good; 196. the new query keeps the replaced one's tasks.
			// The SDK lists nothing when a CLI process starts (sdk.d.ts
			// background_tasks_changed), so a new query starts Known and empty by the old one's end
			// (hyx7k.8).
			const sending = browser.frames.length;
			await browser.send(sessionId, "second query");
			// The row the turn ended on: the old query's end has settled it, not checking.
			states["second-query"] = stateOf(
				await browser.waitFor(
					(message) =>
						message["type"] === "session_shown" &&
						message["id"] === sessionId &&
						message["status"] === "idle" &&
						message["background"] !== "working",
					sending,
					5000,
				),
			);
			expect(states["second-query"]).toEqual(none);
			labels = knownLabels();
			const [ended, replaced] = labels.slice(-2);
			expect(ended).toMatch(/:\d+$/);
			expect(querySeqOf(replaced)).toBe(querySeqOf(ended) + 1);
			// Reattached after its query was replaced: the confirmation is the new query's, so it
			// settles the tasks once it lands.
			await restart(true);
			await settle("replaced-query", same(checking));
			await restart(false);
			await settle("replaced-caught-up", same(none));
		} finally {
			mkdirSync("test-results/process-harness", { recursive: true });
			writeFileSync(
				"test-results/process-harness/background-checking-state.json",
				JSON.stringify({ sessionId, states, knownLabels: labels }, null, 2),
			);
		}
	});

	it("sends one task confirmation across replay retries on the same connection", async () => {
		harness = await ProcessHarness.start({ restartProof: true });
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Background replay retries");
		await browser.send(sessionId, "restart-background-work");
		await vi.waitFor(
			() => {
				expect(
					harness?.marks.filter((mark) => mark.kind === "background-work"),
				).toHaveLength(1);
			},
			{ timeout: 5000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing background runner proof");
		await harness.kill();
		const frames: RunnerMessage[] = [];
		const { projectDir, configDir } = harness;
		const socket = createConnection(runner.socketPath);
		const peer = new ClaudeRunnerSocket(
			socket,
			(message) => frames.push(message),
			() => {},
		);
		socket.once("connect", () =>
			peer.write({
				type: "hello",
				protocolVersion: runner.protocolVersion,
				buildId: runner.buildId,
				config: {
					workspaceRoot: projectDir,
					daemonConfigDir: configDir,
				},
			}),
		);
		try {
			await vi.waitFor(
				() => {
					expect(
						frames.some(
							(frame) => frame.type === "hello" && frame.pid === runner.pid,
						),
					).toBe(true);
				},
				{ timeout: 5000 },
			);
			peer.write({ type: "replay", acknowledgedSequence: 0 });
			await vi.waitFor(
				() => {
					expect(
						frames.some(
							(frame) =>
								frame.type === "output" &&
								frame.output.type === "event" &&
								frame.output.event.type === "evidence.tasks_confirmed",
						),
					).toBe(true);
				},
				{ timeout: 5000 },
			);
			for (let retry = 0; retry < 3; retry++) {
				const cursor = frames.length;
				peer.write({ type: "replay", acknowledgedSequence: 0 });
				await vi.waitFor(
					() => {
						expect(
							frames
								.slice(cursor)
								.some((frame) => frame.type === "upgrade-state"),
						).toBe(true);
					},
					{ timeout: 5000 },
				);
			}
			peer.destroy();
			let sequences: (number | undefined)[] = [];
			await vi.waitFor(
				() => {
					const retained = readAppendedText(`${runner.socketPath}.spool`)
						.trim()
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line) as RunnerMessage);
					sequences = retained.flatMap((frame) =>
						frame.type === "output" &&
						frame.output.type === "event" &&
						frame.output.event.type === "evidence.tasks_confirmed"
							? [frame.sequence]
							: [],
					);
					expect(sequences).toHaveLength(1);
				},
				{ timeout: 5000 },
			);
			mkdirSync("test-results/process-harness", { recursive: true });
			writeFileSync(
				"test-results/process-harness/background-replay-retries.json",
				JSON.stringify(
					{ sessionId, runnerPid: runner.pid, retries: 3, sequences },
					null,
					2,
				),
			);
		} finally {
			peer.destroy();
		}
	}, 60_000);

	it.each([
		"replace",
		"clear",
	] as const)("keeps the latest background state when the SDK emits %s while the server is down", async (change) => {
		harness = await ProcessHarness.start({ restartProof: true });
		let browser = await harness.connect();
		const sessionId = await browser.createSession("Detached background proof");
		await browser.send(sessionId, "restart-background-work");
		await vi.waitFor(
			() => {
				expect(
					harness?.marks.filter((mark) => mark.kind === "background-work"),
				).toHaveLength(1);
			},
			{ timeout: 5000 },
		);
		const before = await sessionBackground(browser, sessionId);
		expect(before.tasks).toMatchObject([{ id: "restart-background-task" }]);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing background runner proof");
		const tasks =
			change === "replace"
				? [
						{
							id: "replacement-background-task",
							type: "local_agent",
							description: "Latest background snapshot",
						},
					]
				: [];
		let after: Awaited<ReturnType<typeof sessionBackground>> | undefined;
		try {
			await harness.kill();
			writeFileSync(join(harness.root, "restart-background-change"), change);
			await vi.waitFor(
				() => {
					const frames = readAppendedText(`${runner.socketPath}.spool`)
						.trim()
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line) as RunnerMessage);
					expect(
						frames
							.reverse()
							.find(
								(frame) =>
									frame.type === "output" &&
									frame.output.type === "event" &&
									frame.output.event.type === "evidence.tasks_snapshot",
							),
					).toMatchObject({
						output: {
							type: "event",
							event: {
								type: "evidence.tasks_snapshot",
								data: {
									tasks: tasks.map(({ id, type, description }) => ({
										key: { taskId: id },
										taskType: type,
										description,
									})),
								},
							},
						},
					});
				},
				{ timeout: 5000 },
			);
			expect(() => process.kill(runner.pid, 0)).not.toThrow();
			await harness.restart();
			browser = await harness.connect(sessionId);
			await vi.waitFor(
				() => {
					expect(readFileSync(`${runner.socketPath}.spool`, "utf8")).toBe("");
				},
				{ timeout: 5000 },
			);
			await vi.waitFor(
				async () => {
					after = await sessionBackground(browser, sessionId);
					// The list no longer carries the first task's run, which is no end (8.3): it reads as
					// checking until its own outcome or its alarm.
					expect(after).toEqual({
						background: "working",
						tasks: [
							{ ...before.tasks[0], checking: true },
							...tasks.map((task) => ({
								...task,
								kind: "subagent",
								openedAt: expect.any(Number),
								checking: false,
							})),
						],
					});
				},
				{ timeout: 5000 },
			);
		} finally {
			mkdirSync("test-results/process-harness", { recursive: true });
			writeFileSync(
				`test-results/process-harness/background-restart-${change}.json`,
				JSON.stringify(
					{ sessionId, runnerPid: runner.pid, before, after },
					null,
					2,
				),
			);
		}
	}, 60_000);

	// hyx7k.8. How it could fail: the query's end waits in no spool, so the task reads as running or
	// checking for good; the end is refused because the reattached runner is still Unknown; the
	// runner keeps its background hold for a query that is gone.
	it("ends a query's tasks when the query ends while the server is down", async () => {
		harness = await ProcessHarness.start({ restartProof: true });
		let browser = await harness.connect();
		const sessionId = await browser.createSession("Detached query end");
		await browser.send(sessionId, "restart-background-work");
		await harness.waitForMark((mark) => mark.kind === "background-work");
		expect((await sessionBackground(browser, sessionId)).tasks).toMatchObject([
			{ id: "restart-background-task" },
		]);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing background runner proof");
		await harness.kill();
		writeFileSync(join(harness.root, "restart-background-change"), "end");
		// test-waits-allow polling: with no server, the runner's spool is all that shows the end.
		const evidence = await vi.waitFor(
			() => {
				const types = readAppendedText(`${runner.socketPath}.spool`)
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as RunnerMessage)
					.flatMap((frame) =>
						frame.type === "output" &&
						frame.output.type === "event" &&
						frame.output.event.type.startsWith("evidence.")
							? [frame.output.event.type]
							: [],
					);
				expect(types).toContain("evidence.query_ended");
				return types;
			},
			{ timeout: 5000 },
		);
		// The provider listed nothing and named no idle main thread, so neither does the runner.
		expect(evidence).toEqual(["evidence.query_ended"]);
		expect(() => process.kill(runner.pid, 0)).not.toThrow();
		await harness.restart();
		browser = await harness.connect(sessionId);
		// test-waits-allow polling: the backlog lands with no frame of its own to await.
		await vi.waitFor(
			async () => {
				expect(await sessionBackground(browser, sessionId)).toEqual({
					background: "idle",
					tasks: [],
				});
			},
			{ timeout: 5000 },
		);
		expect(runsOf(await readRoot(browser, sessionId), sessionId)).toMatchObject(
			[
				{
					key: { taskId: "restart-background-task" },
					outcome: "lost",
					reason: "process ended",
				},
			],
		);
		expect(() => process.kill(runner.pid, 0)).not.toThrow();
	});
});
