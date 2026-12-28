import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { Effect } from "effect";
import {
	makeProductionProcessTable,
	sameProcess,
} from "../../../src/lib/provider/runner/process-table.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import { RUN_STATUS_OF_SESSION } from "../../helpers/run-status.js";

const cleanupProcesses = makeProductionProcessTable();

import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeRunnerSocket } from "../../../src/lib/provider/claude/claude-runner-protocol.js";
import { COMMAND_RECEIPTS_AS_READ } from "../../../src/lib/provider/orchestration-read-model.js";
import {
	currentSendToken,
	type RunnerHello,
	type RunnerMessage,
} from "../../../src/lib/provider/runner/runner-protocol.js";
import type { RunnerMember } from "../../../src/lib/provider/runner/runner-receipts.js";
import type { SessionTurn } from "../../../src/lib/provider/runner/session-runner.js";
import type { HistoryMessage } from "../../../src/lib/shared-types.js";
import { isRecord } from "../../../src/lib/utils.js";
import { proveCrashMatrixCell } from "../../helpers/crash-matrix-cell.js";
import {
	ProcessHarness,
	responseChunks,
} from "../../helpers/process-harness.js";
import { LEDGER_ENDS_SQL } from "../../helpers/run-ledger-log.js";

function persisted(harness: ProcessHarness, sessionId: string) {
	const db = new Database(harness.daemonStorePath(), {
		readonly: true,
	});
	try {
		return {
			session: db.prepare(RUN_STATUS_OF_SESSION).get(sessionId) as {
				status: string;
			},
			turns: db
				.prepare(
					"SELECT state, user_message_id, assistant_message_id FROM turns WHERE session_id = ? ORDER BY requested_at",
				)
				.all(sessionId) as Array<{
				state: string;
				user_message_id: string;
				assistant_message_id: string | null;
			}>,
			approvals: db
				.prepare(
					"SELECT id, status FROM pending_approvals WHERE session_id = ?",
				)
				.all(sessionId) as Array<{ id: string; status: string }>,
			messages: db
				.prepare(
					"SELECT id, is_streaming FROM messages WHERE session_id = ? ORDER BY created_at, id",
				)
				.all(sessionId) as Array<{ id: string; is_streaming: number }>,
			events: db
				.prepare(
					"SELECT type, data, metadata FROM events WHERE session_id = ? ORDER BY sequence",
				)
				.all(sessionId) as Array<{
				type: string;
				data: string;
				metadata: string;
			}>,
			ends: db
				.prepare<[string], { outcome: string }>(LEDGER_ENDS_SQL)
				.all(sessionId)
				.map(({ outcome }) => ({ outcome })),
			commands: db
				.prepare(
					`SELECT o.command_id, o.run_id, o.status, r.status AS receipt_status FROM provider_command_outbox o LEFT JOIN ${COMMAND_RECEIPTS_AS_READ} r ON r.command_id = o.command_id WHERE o.session_id = ? AND o.effect_type = 'send_turn' ORDER BY o.request_sequence`,
				)
				.all(sessionId) as Array<{
				command_id: string;
				run_id: string;
				status: string;
				receipt_status: string;
			}>,
		};
	} finally {
		db.close();
	}
}

function comparable(
	events: Array<{ type: string; data: string }>,
	root: string,
) {
	const ids = new Map<string, string>();
	return JSON.parse(
		JSON.stringify(
			// A restart's reattach reports its runner's start (CONTRACT 6.1), which this
			// parity leaves to test/integration/daemon/claude-run-ledger.test.ts, and
			// confirms its tasks (8.3), which the caller counts: one per connection. A
			// Run's folder capture lands after its end, and a restart keeps none for a
			// folder outside git, so this parity leaves captures to the folder timeline's
			// tests.
			events
				.filter(
					({ type }) =>
						type !== "evidence.process_started" &&
						type !== "evidence.tasks_confirmed" &&
						type !== "run.changes_captured",
				)
				.map(({ type, data }) => ({
					type,
					data: JSON.parse(data) as unknown,
				})),
			(key, value: unknown) => {
				if (
					/^(createdAt|startedAt|completedAt|readyAt|timestamp|durationMs)$/.test(
						key,
					)
				)
					return "<clock>";
				if (typeof value !== "string") return value;
				if (key === "label") return value.replace(/^.*(?=:\d+$)/, "<runner>");
				if (key === "runnerId") {
					if (!ids.has(value)) ids.set(value, `id-${ids.size}`);
					return ids.get(value) ?? value;
				}
				return value
					.replaceAll(root, "<root>")
					.replace(
						/ses_[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
						(id) => {
							if (!ids.has(id)) ids.set(id, `id-${ids.size}`);
							return ids.get(id) ?? id;
						},
					);
			},
		),
	) as unknown;
}

function sdkProof(harness: ProcessHarness): Array<Record<string, unknown>> {
	return readAppendedText(join(harness.root, "sdk-proof.ndjson"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function settled(harness: ProcessHarness, sessionId: string) {
	await vi.waitFor(
		() => {
			const { session, events, commands } = persisted(harness, sessionId);
			expect(commands.map(({ status }) => status)).toEqual(["completed"]);
			// Conduit appends no idle status of its own (5dwwx.37): the session reads
			// idle once the Run Ledger ends its Run; the runner's own idle report must land too.
			expect(session.status).toBe("idle");
			const reported = events
				.filter(({ type }) => type === "session.status")
				.at(-1);
			expect(JSON.parse(reported?.data ?? "{}")).toMatchObject({
				status: "idle",
			});
		},
		{ timeout: 10_000 },
	);
}

describe("Claude runners survive server replacement through built dist", () => {
	const harnesses: ProcessHarness[] = [];
	const cleanupProofs: unknown[] = [];
	afterEach(async () => {
		for (const harness of harnesses) {
			await harness.dispose();
			expect(harness.remainingRunnerPids()).toEqual([]);
			cleanupProofs.push({
				root: harness.root,
				runnerPids: harness.runnerPids(),
				remainingPids: harness.remainingRunnerPids(),
			});
		}
		mkdirSync("test-results", { recursive: true });
		writeFileSync(
			"test-results/85kb-9-cleanup.json",
			JSON.stringify({ proofs: cleanupProofs }, null, 2),
		);
		harnesses.length = 0;
	});

	it("idle-exits an adopted runner and transparently respawns on the following send", async () => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
			runnerLifecycle: { nonDefaultConfigDir: true, idleDayMs: 250 },
		});
		harnesses.push(harness);
		let browser = await harness.connect();
		const sessionId = await browser.createSession("Adopted idle runner");
		await browser.setAutoSettle(null);
		await browser.send(sessionId, "before-adopted-idle");
		const runner = await harness.waitForMark(
			(mark) => mark.kind === "runner-started" && mark.sessionId === sessionId,
		);
		if (runner?.kind !== "runner-started")
			throw new Error("Missing original runner proof");
		expect(
			runner.socketPath.startsWith(
				`${join(harness.root, "active-config", "r")}/`,
			),
		).toBe(true);
		await harness.kill();
		expect(() => process.kill(runner.pid, 0)).not.toThrow();
		await harness.restart();
		browser = await harness.connect(sessionId);
		const adopted = harness.marks
			.filter((mark) => mark.kind === "runner-started")
			.at(-1);
		expect(adopted).toMatchObject({
			pid: runner.pid,
			socketPath: runner.socketPath,
		});
		await browser.preWarmSession(sessionId);
		expect(
			sdkProof(harness).filter((mark) => mark["kind"] === "query"),
		).toHaveLength(1);
		await browser.setAutoSettle(1);
		await browser.send(sessionId, "admit-adopted-idle-policy");
		await vi.waitFor(
			() => {
				expect(
					harness.marks.some(
						(mark) =>
							mark.kind === "runner-idle-exit-started" &&
							mark.pid === runner.pid,
					),
				).toBe(true);
				expect(() => process.kill(runner.pid, 0)).toThrow();
				expect(existsSync(runner.socketPath)).toBe(false);
			},
			{ timeout: 5000 },
		);
		const reply = await browser.send(sessionId, "after-adopted-idle");
		expect(reply.chunks.join("")).toBe(
			responseChunks("after-adopted-idle").join(""),
		);
		expect(reply.done["status"]).toBe("idle");
		const replacement = harness.marks
			.filter((mark) => mark.kind === "runner-started")
			.at(-1);
		if (replacement?.kind !== "runner-started")
			throw new Error("Missing replacement runner proof");
		expect(replacement.pid).not.toBe(runner.pid);
		await vi.waitFor(() => {
			const { events, commands } = persisted(harness, sessionId);
			expect(commands.map(({ status }) => status)).toEqual([
				"completed",
				"completed",
				"completed",
			]);
			expect(events.some((event) => event.type === "turn.error")).toBe(false);
		});
		mkdirSync("test-results", { recursive: true });
		writeFileSync(
			"test-results/85kb-9-adopted-idle.json",
			JSON.stringify(
				{
					originalPid: runner.pid,
					adopted,
					replacementPid: replacement.pid,
					sdk: sdkProof(harness),
					persisted: persisted(harness, sessionId),
				},
				null,
				2,
			),
		);
	}, 30_000);

	it("replays a full turn exactly once after SIGKILL, including a committed output whose ack was lost", async () => {
		const sequences: unknown[] = [];
		const proofs: unknown[] = [];
		for (const restart of [false, true]) {
			const harness = await ProcessHarness.start({
				dist: "dist",
				restartProof: true,
				holdRunnerAck: restart,
			});
			harnesses.push(harness);
			let browser = await harness.connect();
			const sessionId = await browser.createSession("Restart proof");
			const pending = browser
				.send(sessionId, "restart-stream")
				.catch(() => undefined);
			await browser.waitFor(
				(message) =>
					message["type"] === "transcript_message" &&
					message["role"] === "assistant" &&
					(message["parts"] as HistoryMessage["parts"])?.some(
						(part) => part.type === "text" && Boolean(part.text),
					) === true,
			);
			const runner = harness.marks.find(
				(mark) => mark.kind === "runner-started",
			);
			if (runner?.kind !== "runner-started")
				throw new Error("Missing verified runner");
			let spooledBytes = 0;
			if (restart) {
				await harness.kill();
				expect(() => process.kill(runner.pid, 0)).not.toThrow();
				await vi.waitFor(() =>
					expect(statSync(`${runner.socketPath}.spool`).size).toBeGreaterThan(
						0,
					),
				);
				await vi.waitFor(() =>
					expect(
						sdkProof(harness).filter((mark) => mark["kind"] === "emit"),
					).toHaveLength(3),
				);
				spooledBytes = statSync(`${runner.socketPath}.spool`).size;
				await harness.restart();
				browser = await harness.connect(sessionId);
			} else await pending;
			await settled(harness, sessionId);
			await browser.view(sessionId);
			const history = await browser.history(sessionId);
			expect(JSON.stringify(history)).toContain(
				responseChunks("restart-stream").join(""),
			);
			await vi.waitFor(() =>
				expect(statSync(`${runner.socketPath}.spool`).size).toBe(0),
			);
			expect(
				sdkProof(harness).filter(
					(mark) =>
						mark["kind"] === "enqueue" && mark["prompt"] === "restart-stream",
				),
			).toHaveLength(1);
			const stored = persisted(harness, sessionId);
			expect(
				stored.events.filter(
					({ type, data }) =>
						type === "text.delta" &&
						responseChunks("restart-stream").includes(
							String((JSON.parse(data) as { text?: string }).text),
						),
				),
			).toHaveLength(3);
			expect(
				stored.events.filter(({ type }) => type === "evidence.tasks_confirmed"),
			).toHaveLength(restart ? 2 : 1);
			sequences.push(comparable(stored.events, harness.root));
			// The runner finished the turn while the daemon was down; its journal answers finished,
			// so the restart settles the Run once as completed and never re-sends it.
			if (restart) {
				expect(stored.turns.map(({ state }) => state)).toEqual(["completed"]);
				expect(stored.ends).toEqual([{ outcome: "completed" }]);
				await proveCrashMatrixCell(
					"claude/journal/finished",
					harness.daemonStorePath(),
					sessionId,
				);
			}
			proofs.push({
				restart,
				runner,
				spooledBytes,
				spoolAfterAck: statSync(`${runner.socketPath}.spool`).size,
				sdk: sdkProof(harness),
				history,
				...stored,
				process: harness.proof(),
			});
		}
		expect(sequences[1]).toEqual(sequences[0]);
		mkdirSync("test-results", { recursive: true });
		writeFileSync(
			"test-results/85kb-9-restart.json",
			JSON.stringify({ sequences, proofs }, null, 2),
		);
	}, 60_000);

	// test-waits-allow timeout-override: a daemon restart, a new runner and the next send each take seconds.
	it("settles a send its dead runner finished from the key its successor inherits, never re-sent", async () => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
		});
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Inherited journal key");
		void browser.send(sessionId, "restart-stream").catch(() => undefined);
		await browser.waitFor(
			(message) =>
				message["type"] === "transcript_message" &&
				message["role"] === "assistant" &&
				(message["parts"] as HistoryMessage["parts"])?.some(
					(part) => part.type === "text" && Boolean(part.text),
				) === true,
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing verified runner");
		await harness.kill();
		// test-waits-allow polling: the orphaned runner's output reaches only its proof file.
		await vi.waitFor(() =>
			expect(
				sdkProof(harness).filter((mark) => mark["kind"] === "emit"),
			).toHaveLength(3),
		);
		const journal = join(dirname(runner.socketPath), "sends", sessionId);
		const finished = () =>
			readdirSync(journal).map(
				(name) =>
					JSON.parse(readFileSync(join(journal, name), "utf8")) as {
						completedAt?: number;
					},
			);
		// test-waits-allow polling: the runner's journal reaches only its directory.
		await vi.waitFor(() =>
			expect(finished()).toEqual([
				expect.objectContaining({ completedAt: expect.any(Number) }),
			]),
		);
		expect(harness.signalOwnedRunner(runner.pid, "SIGKILL")).toBe(true);
		// test-waits-allow polling: a killed runner reports only through the process table.
		await vi.waitFor(() => expect(() => process.kill(runner.pid, 0)).toThrow());
		await harness.restart();
		const after = await harness.connect(sessionId);
		const cursor = harness.marks.length;
		const next = await after.send(sessionId, "after-inherited-key");
		expect(next.chunks.join("")).toContain("after-inherited-key");
		const stored = persisted(harness, sessionId);
		// The successor runs in the dead runner's directory and inherits its finished key.
		const successor = await harness.waitForMark(
			(mark) => mark.kind === "runner-started",
			cursor,
		);
		if (successor.kind !== "runner-started")
			throw new Error("Missing successor runner");
		expect(successor.pid).not.toBe(runner.pid);
		expect(dirname(successor.socketPath)).toBe(dirname(runner.socketPath));
		// A Claude journal's finished record holds only intake, which settles nothing
		// (CONTRACT.md 1925, 2653): the Run ends once from its lost runner, never re-sent,
		// and the inherited key gains no owner.
		expect(stored.commands.map(({ status }) => status)).toEqual([
			"failed",
			"completed",
		]);
		expect(stored.ends).toEqual([
			{ outcome: "error" },
			{ outcome: "completed" },
		]);
		expect(
			sdkProof(harness).filter(
				(mark) =>
					mark["kind"] === "enqueue" && mark["prompt"] === "restart-stream",
			),
		).toHaveLength(1);
		await proveCrashMatrixCell(
			"inherited-key",
			harness.daemonStorePath(),
			sessionId,
		);
	}, 90_000);

	it.each([
		"crash",
		"graceful",
		"uncommitted-ask",
		"committed-answer",
	] as const)("restores a Session Approval across %s restart", async (scenario) => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
			...(scenario === "uncommitted-ask"
				? { holdRunnerOutput: "permission-request" as const }
				: scenario === "committed-answer"
					? { holdRunnerOutput: "resolve-permission" as const }
					: {}),
		});
		harnesses.push(harness);
		const before = await harness.connect();
		const sessionId = await before.createSession("Approval restart proof");
		const pending = before
			.send(sessionId, "approval-restart")
			.catch(() => undefined);
		const request =
			scenario === "uncommitted-ask"
				? undefined
				: await before.waitFor(
						(message) => message["type"] === "permission_pending",
					);
		const committedAnswer =
			scenario === "committed-answer" && request
				? before.answerApproval(request, "allow_always").catch(() => undefined)
				: undefined;
		if (scenario === "uncommitted-ask" || scenario === "committed-answer")
			await vi.waitFor(
				() =>
					expect(
						sdkProof(harness).some((mark) => mark["kind"] === "held-output"),
					).toBe(true),
				{ timeout: 15_000 },
			);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing verified runner");
		if (scenario === "graceful") {
			await before.restartServer();
			await harness.waitForExit();
		} else await harness.kill();
		await pending;
		await committedAnswer;
		expect(existsSync(runner.socketPath)).toBe(true);
		await harness.restart();
		const after = await harness.connect(sessionId);
		await after.view(sessionId);
		if (scenario !== "committed-answer") {
			const recovered =
				request ??
				(await after.waitFor(
					(message) => message["type"] === "permission_pending",
				));
			await after.answerApproval(recovered, "allow");
		}
		if (scenario !== "committed-answer") await after.waitForTurnEnd(sessionId);
		await settled(harness, sessionId);
		expect(JSON.stringify(await after.history(sessionId))).toContain(
			responseChunks("approval-restart").join(""),
		);
		expect(
			sdkProof(harness).filter((mark) => mark["kind"] === "enqueue"),
		).toHaveLength(1);
		const approvals = sdkProof(harness).filter(
			(mark) => mark["kind"] === "approval",
		);
		expect(approvals).toHaveLength(1);
		expect(approvals[0]).toMatchObject({
			kind: "approval",
			prompt: "approval-restart",
			behavior: "allow",
		});
		if (scenario === "committed-answer")
			expect(approvals[0]?.["updatedPermissions"]).toEqual([
				{
					type: "addRules",
					rules: [{ toolName: "Bash", ruleContent: "printf harness-approved" }],
					behavior: "allow",
					destination: "session",
				},
			]);
		const stored = persisted(harness, sessionId);
		expect(
			stored.events.filter(({ type }) => type === "permission.asked"),
		).toHaveLength(1);
		expect(
			stored.events.filter(({ type }) => type === "permission.resolved"),
		).toHaveLength(1);
		await vi.waitFor(() =>
			expect(statSync(`${runner.socketPath}.spool`).size).toBe(0),
		);
		mkdirSync("test-results", { recursive: true });
		writeFileSync(
			`test-results/85kb-9-approval-${scenario}.json`,
			JSON.stringify(
				{
					scenario,
					runner,
					...stored,
					sdk: sdkProof(harness),
					process: harness.proof(),
				},
				null,
				2,
			),
		);
	}, 60_000);

	it("drains an interrupted terminal replay independently of a cached intake acknowledgement", async () => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
		});
		harnesses.push(harness);
		const before = await harness.connect();
		const sessionId = await before.createSession("Terminal replay ordering");
		const prompt = "terminal-replay-interrupt";
		const pending = before.send(sessionId, prompt).catch(() => undefined);
		await vi.waitFor(
			() => {
				expect(existsSync(join(harness.root, "sdk-proof.ndjson"))).toBe(true);
				expect(
					sdkProof(harness).some((mark) => mark["kind"] === "assistant-held"),
				).toBe(true);
			},
			{ timeout: 15_000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing verified runner");
		const db = new Database(harness.daemonStorePath());
		const command = db
			.prepare(
				"SELECT outbox.command_id, outbox.run_id, outbox.payload_json, outbox.attempt_count, run.held_transmission FROM provider_command_outbox outbox LEFT JOIN provider_runs run ON run.id = outbox.run_id AND run.session_id = outbox.session_id WHERE outbox.session_id = ? AND outbox.effect_type = 'send_turn'",
			)
			.get(sessionId) as {
			command_id: string;
			run_id: string;
			payload_json: string;
			attempt_count: number;
			held_transmission: number | null;
		};
		const token = currentSendToken(command);
		const runBoundary =
			db.prepare(`SELECT run.status, run.completed_at, interruption.created_at AS interrupted_at
			FROM provider_command_outbox command JOIN provider_runs run
				ON run.id = command.run_id AND run.session_id = command.session_id
			JOIN events interruption ON interruption.session_id = run.session_id
				AND json_extract(interruption.metadata, '$.runId') = run.id AND interruption.type = 'turn.interrupted'
			WHERE command.session_id = ? AND command.command_id = ? AND command.effect_type = 'send_turn'
			ORDER BY command.request_sequence DESC LIMIT 1`);
		let interruptedBoundary:
			| { status: string; completed_at: number; interrupted_at: number }
			| undefined;
		const upstreamPath = `${runner.socketPath}.upstream`;
		const sockets = new Set<Socket>();
		const held: string[] = [];
		const wire: Array<{ direction: string; message: RunnerMessage }> = [];
		let cachedJournalAnswer:
			| NonNullable<RunnerHello["sendAnswers"]>[number]
			| undefined;
		let cachedReceived: (socket: Socket) => void = () => {};
		const cachedReady = new Promise<Socket>((resolve) => {
			cachedReceived = resolve;
		});
		let retriesReceived = () => {};
		const retryBarrier = new Promise<void>((resolve) => {
			retriesReceived = resolve;
		});
		let retries = 0;
		let released = false;
		const proxy = createServer((client) => {
			const upstream = createConnection(upstreamPath);
			for (const socket of [client, upstream]) {
				sockets.add(socket);
				socket.once("close", () => sockets.delete(socket));
				socket.on("error", () => {
					client.destroy();
					upstream.destroy();
				});
			}
			client.once("close", () => upstream.destroy());
			upstream.once("close", () => client.destroy());
			let incoming = "";
			client.on("data", (chunk: Buffer) => {
				incoming += chunk.toString();
				while (incoming.includes("\n")) {
					const boundary = incoming.indexOf("\n");
					const line = incoming.slice(0, boundary);
					incoming = incoming.slice(boundary + 1);
					const message = JSON.parse(line) as RunnerMessage;
					wire.push({ direction: "server-to-runner", message });
					if (released && message.type === "replay" && ++retries >= 2)
						retriesReceived();
					upstream.write(`${line}\n`);
				}
			});
			let outgoing = "";
			upstream.on("data", (chunk: Buffer) => {
				outgoing += chunk.toString();
				while (outgoing.includes("\n")) {
					const boundary = outgoing.indexOf("\n");
					const line = outgoing.slice(0, boundary);
					outgoing = outgoing.slice(boundary + 1);
					const message = JSON.parse(line) as RunnerMessage;
					wire.push({ direction: "runner-to-server", message });
					if (message.type === "hello")
						cachedJournalAnswer = message.sendAnswers?.find(
							(answer) =>
								answer.token === token &&
								answer.status === "finished" &&
								answer.result?.status === "accepted",
						);
					if (message.type === "hello" || released) client.write(`${line}\n`);
					else held.push(`${line}\n`);
					if (
						cachedJournalAnswer &&
						message.type === "output" &&
						message.output.type === "event" &&
						message.output.event.type === "turn.interrupted"
					)
						cachedReceived(client);
				}
			});
		});
		let direct: ClaudeRunnerSocket | undefined;
		let directHello: RunnerHello | undefined;
		let cachedIntake: unknown;
		let blockedState: ReturnType<typeof persisted> | undefined;
		let burst: RunnerMessage[] = [];
		try {
			await harness.kill();
			await pending;
			// Server exit does not fence the runner's socket-close callback.
			await vi.waitFor(
				() =>
					expect(
						sdkProof(harness).some(
							(mark) =>
								mark["kind"] === "runner-detached" &&
								mark["pid"] === runner.pid,
						),
					).toBe(true),
				{ timeout: 15_000 },
			);
			const detached = sdkProof(harness)
				.filter(
					(mark) =>
						mark["kind"] === "runner-detached" && mark["pid"] === runner.pid,
				)
				.at(-1);
			const socket = createConnection(runner.socketPath);
			const greeted = new Promise<{
				hello: RunnerHello;
				peer: ClaudeRunnerSocket;
			}>((resolve, reject) => {
				const peer = new ClaudeRunnerSocket(
					socket,
					(message) => {
						if (message.type === "hello") resolve({ hello: message, peer });
					},
					(failure) => reject(new Error(failure.message)),
				);
				direct = peer;
				socket.once("connect", () =>
					peer.write({
						type: "hello",
						protocolVersion: runner.protocolVersion,
						buildId: runner.buildId,
						config: {
							workspaceRoot: harness.projectDir,
							daemonConfigDir: harness.configDir,
						},
					}),
				);
			});
			const greeting = await Effect.runPromise(
				Effect.tryPromise(() => greeted).pipe(Effect.timeout("15 seconds")),
			);
			directHello = greeting.hello;
			direct = greeting.peer;
			expect(directHello).toMatchObject({
				pid: runner.pid,
				runnerId: basename(runner.socketPath),
				sessionId,
			});
			const binding = directHello.bindings?.find(
				(candidate) => candidate.token === token,
			);
			if (!binding) throw new Error("Missing original runner binding");
			// No replay attachment: the SDK's interrupted result stays spooled while
			// the send settles, reproducing a server that missed its terminal output.
			await Effect.runPromise(
				direct
					.commandEffect(randomUUID(), { type: "interrupt", sessionId })
					.pipe(Effect.timeout("15 seconds")),
			);
			// Interrupt acknowledgement alone is not a terminal. Keep the same
			// runner alive and wait for its native result to reach the replay spool.
			await vi.waitFor(() =>
				expect(
					readAppendedText(`${runner.socketPath}.spool`)
						.split("\n")
						.filter(Boolean)
						.some((line) => {
							const message = JSON.parse(line) as RunnerMessage;
							return (
								message.type === "output" &&
								message.output.type === "event" &&
								message.output.event.type === "turn.interrupted"
							);
						}),
				).toBe(true),
			);
			cachedIntake = await Effect.runPromise(
				Effect.result(
					direct.commandEffect(token, {
						type: "send-turn",
						sinkId: binding.sinkId,
						aborted: false,
						input: {
							facts: { _tag: "Claude" },
							...(JSON.parse(command.payload_json) as SessionTurn),
							runId: command.run_id,
							commandAttempt: command.attempt_count,
						},
					}),
				).pipe(Effect.timeout("15 seconds")),
			);
			expect(cachedIntake).toMatchObject({
				_tag: "Success",
				success: { status: "accepted" },
			});
			await new Promise<void>((resolve) => {
				socket.once("close", resolve);
				direct?.destroy();
			});
			await vi.waitFor(
				() =>
					expect(
						sdkProof(harness).some(
							(mark) =>
								mark["kind"] === "runner-detached" &&
								mark["pid"] === runner.pid &&
								mark["at"] !== detached?.["at"],
						),
					).toBe(true),
				{ timeout: 15_000 },
			);
			renameSync(runner.socketPath, upstreamPath);
			await new Promise<void>((resolve, reject) => {
				proxy.once("error", reject);
				proxy.listen(runner.socketPath, resolve);
			});
			db.exec(`CREATE TRIGGER hold_terminal_replay BEFORE INSERT ON events
				WHEN NEW.type = 'turn.interrupted'
				BEGIN SELECT RAISE(FAIL, 'Held terminal replay'); END`);
			await harness.restart();
			const after = await harness.connect(sessionId);
			await after.view(sessionId);
			const downstream = await Effect.runPromise(
				Effect.promise(() => cachedReady).pipe(Effect.timeout("15 seconds")),
			);
			burst = held.map((line) => JSON.parse(line) as RunnerMessage);
			const terminalIndex = burst.findIndex(
				(message) =>
					message.type === "output" &&
					message.output.type === "event" &&
					message.output.event.type === "turn.interrupted",
			);
			expect(terminalIndex).toBeGreaterThanOrEqual(0);
			// SEND-SCOPE-6 S10.1: the journal answers in hello without a send replay.
			expect(cachedJournalAnswer).toMatchObject({
				token,
				status: "finished",
				result: { status: "accepted" },
			});
			expect(
				wire.filter(
					({ direction, message }) =>
						direction === "server-to-runner" &&
						message.type === "command" &&
						message.command.type === "send-turn",
				),
			).toEqual([]);
			expect(
				harness.marks.filter((mark) => mark.kind === "runner-started").at(-1),
			).toMatchObject({ pid: runner.pid, socketPath: runner.socketPath });
			released = true;
			downstream.write(held.join(""));
			held.length = 0;
			await Effect.runPromise(
				Effect.promise(() => retryBarrier).pipe(Effect.timeout("15 seconds")),
			);
			blockedState = persisted(harness, sessionId);
			expect(
				blockedState.events.filter((event) =>
					["turn.completed", "turn.error", "turn.interrupted"].includes(
						event.type,
					),
				),
			).toEqual([]);
			expect(blockedState.turns).toMatchObject([{ state: "running" }]);
			expect(
				after.frames.filter(
					({ message }) =>
						message["type"] === "session_row" &&
						message["id"] === sessionId &&
						message["status"] === "idle",
				),
			).toEqual([]);
			const releaseCursor = after.frames.length;
			db.exec("DROP TRIGGER hold_terminal_replay");
			await vi.waitFor(
				() => {
					const state = persisted(harness, sessionId);
					expect(state).toMatchObject({
						session: { status: "idle" },
						turns: [{ state: "interrupted" }],
						commands: [
							{ status: "failed", receipt_status: "side_effect_failed" },
						],
					});
					expect(
						state.events.filter((event) => event.type === "turn.interrupted"),
					).toHaveLength(1);
					interruptedBoundary = runBoundary.get(
						sessionId,
						command.command_id,
					) as typeof interruptedBoundary;
					expect(interruptedBoundary).toMatchObject({
						status: "interrupted",
						completed_at: expect.any(Number),
					});
					expect(interruptedBoundary?.completed_at).toBe(
						interruptedBoundary?.interrupted_at,
					);
				},
				{ timeout: 15_000 },
			);
			await after.waitFor(
				(message) =>
					message["type"] === "session_row" &&
					message["id"] === sessionId &&
					message["status"] === "idle",
				releaseCursor,
			);
			await vi.waitFor(() =>
				expect(statSync(`${runner.socketPath}.spool`).size).toBe(0),
			);
			expect(
				persisted(harness, sessionId).events.filter(
					(event) => event.type === "turn.interrupted",
				),
			).toHaveLength(1);
			// Later exact failure facts cannot move the run's sole end.
			expect(runBoundary.get(sessionId, command.command_id)).toEqual(
				interruptedBoundary,
			);
			expect(
				sdkProof(harness).filter((mark) => mark["kind"] === "query"),
			).toHaveLength(1);
			expect(
				sdkProof(harness).filter((mark) => mark["kind"] === "enqueue"),
			).toHaveLength(1);
		} finally {
			const evidence = {
				runner,
				directHello,
				cachedIntake,
				cachedJournalAnswer,
				burst,
				retries,
				blockedState,
				runBoundary: runBoundary.get(sessionId, command.command_id),
				persisted: persisted(harness, sessionId),
				sdk: sdkProof(harness),
				wire,
				process: harness.proof(),
			};
			db.exec("DROP TRIGGER IF EXISTS hold_terminal_replay");
			db.close();
			direct?.destroy();
			await harness.kill();
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => proxy.close(() => resolve()));
			if (existsSync(upstreamPath)) renameSync(upstreamPath, runner.socketPath);
			await harness.dispose();
			expect(harness.remainingRunnerPids()).toEqual([]);
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/85kb-terminal-replay-interrupted.json",
				JSON.stringify({ ...evidence, cleanup: harness.proof() }, null, 2),
			);
		}
	}, 75_000);

	it("recovers an admitted command absent from runner hello with its launch environment and settings", async () => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
			shellEnvProof: true,
			holdRunnerOutput: "send-turn",
		});
		harnesses.push(harness);
		const before = await harness.connect();
		const sessionId = await before.createSession("Recovered unseen command");
		await Effect.runPromise(
			before.rpc.SetClaudeSettings({
				projectSlug: "process-test",
				overrides: { disableAllHooks: true },
				originId: before.originId,
			}),
		);
		const prompt = "approval-unseen-recovery";
		const pending = before.send(sessionId, prompt).catch(() => undefined);
		await vi.waitFor(
			() => {
				expect(existsSync(join(harness.root, "sdk-proof.ndjson"))).toBe(true);
				expect(
					sdkProof(harness).some(
						(mark) =>
							mark["kind"] === "held-output" && mark["type"] === "send-turn",
					),
				).toBe(true);
			},
			{ timeout: 15_000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing verified runner");
		const admitted = persisted(harness, sessionId);
		// Admission reserves the run; held runner output has not placed the input.
		expect(admitted).toMatchObject({
			turns: [],
			commands: [{ status: "running" }],
		});
		expect(
			sdkProof(harness).filter(
				(mark) => mark["kind"] === "query" || mark["kind"] === "enqueue",
			),
		).toEqual([]);
		await harness.kill();
		await pending;
		try {
			await harness.restart();
			const after = await harness.connect(sessionId);
			await after.view(sessionId);
			const approval = await after.waitFor(
				(message) => message["type"] === "permission_pending",
			);
			expect(
				harness.marks.filter((mark) => mark.kind === "runner-started").at(-1),
			).toMatchObject({ pid: runner.pid, socketPath: runner.socketPath });
			const queries = sdkProof(harness).filter(
				(mark) => mark["kind"] === "query",
			);
			expect(queries).toHaveLength(1);
			expect(queries[0]).toMatchObject({
				pid: runner.pid,
				options: { settings: { disableAllHooks: true } },
				env: {
					CONDUIT_ENV_PROOF: "server-cache",
					PATH: expect.stringMatching(/^\/tmp\/conduit-cached-env-bin:/),
					CLAUDE_AGENT_SDK_CLIENT_APP: "conduit",
					ENABLE_CLAUDEAI_MCP_SERVERS: "false",
				},
			});
			const env = queries[0]?.["env"] as Record<string, unknown>;
			expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
			expect(env["ANTHROPIC_MODEL"]).toBeUndefined();
			await after.answerApproval(approval, "allow");
			expect(await after.waitForTurnEnd(sessionId)).toMatchObject({
				id: sessionId,
				status: "idle",
				lastTurnEndVersion: expect.any(Number),
			});
			await settled(harness, sessionId);
			expect(persisted(harness, sessionId)).toMatchObject({
				session: { status: "idle" },
				turns: [{ state: "completed" }],
				commands: [
					{ status: "completed", receipt_status: "side_effect_completed" },
				],
			});
			expect(
				persisted(harness, sessionId).events.some(
					(event) => event.type === "turn.error",
				),
			).toBe(false);
			expect(
				sdkProof(harness).filter((mark) => mark["kind"] === "enqueue"),
			).toHaveLength(1);
		} finally {
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/85kb-w3fix-recovered-unseen-command.json",
				JSON.stringify(
					{
						runner,
						admitted,
						persisted: persisted(harness, sessionId),
						sdk: sdkProof(harness),
						process: harness.proof(),
					},
					null,
					2,
				),
			);
		}
	}, 45_000);

	it("accepts an unseen recovered command before a steer while its environment warms", async () => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
			shellEnvProof: true,
			holdRunnerOutput: "send-turn",
		});
		harnesses.push(harness);
		const before = await harness.connect();
		const sessionId = await before.createSession("Recovery before steer");
		const prompt = "approval-recovery-before-steer";
		const pending = before.send(sessionId, prompt).catch(() => undefined);
		await vi.waitFor(
			() =>
				expect(
					existsSync(join(harness.root, "sdk-proof.ndjson")) &&
						sdkProof(harness).some((mark) => mark["kind"] === "held-output"),
				).toBe(true),
			{ timeout: 15_000 },
		);
		await harness.kill();
		await pending;
		const profile = join(harness.root, "home/.zprofile");
		const release = join(harness.root, "home/release-recovery-env");
		writeFileSync(
			profile,
			'printf ready > "$ZDOTDIR/recovery-env-started"\nwhile [ ! -f "$ZDOTDIR/release-recovery-env" ]; do sleep 0.02; done\n' +
				readFileSync(profile, "utf8"),
		);
		try {
			await harness.restart();
			const after = await harness.connect(sessionId);
			await vi.waitFor(
				() =>
					expect(
						existsSync(join(harness.root, "home/recovery-env-started")),
					).toBe(true),
				{ timeout: 15_000 },
			);
			const steer = "recovery-steer";
			const submitted = Effect.runPromise(
				after.rpc["input.submit"]({
					sessionId,
					inputId: randomUUID(),
					originId: after.originId,
					delivery: "steer",
					text: steer,
				}),
			);
			await harness.waitForMark(
				(mark) => mark.kind === "receipt" && mark.prompt === steer,
			);
			// The steer reached the server while its call environment is preparing.
			expect(
				persisted(harness, sessionId).events.some(
					(event) => event.type === "run.started",
				),
			).toBe(false);
			expect(
				sdkProof(harness).filter(
					(mark) => mark["kind"] === "query" || mark["kind"] === "enqueue",
				),
			).toEqual([]);
			writeFileSync(release, "release");
			expect((await submitted).ok).toBe(true);
			await vi.waitFor(
				() =>
					expect(
						persisted(harness, sessionId).commands.map(({ status }) => status),
					).toEqual(["running", "running"]),
				{ timeout: 15_000 },
			);
			await vi.waitFor(
				() =>
					expect(
						sdkProof(harness)
							.filter((mark) => mark["kind"] === "enqueue")
							.map((mark) => mark["prompt"]),
					).toEqual([expect.stringMatching(/approval-recovery-before-steer$/)]),
				{ timeout: 15_000 },
			);
			const queries = sdkProof(harness).filter(
				(mark) => mark["kind"] === "query",
			);
			expect(queries).toHaveLength(1);
			expect(queries[0]).toMatchObject({
				env: {
					CONDUIT_ENV_PROOF: "server-cache",
					PATH: expect.stringMatching(/^\/tmp\/conduit-cached-env-bin:/),
					CLAUDE_AGENT_SDK_CLIENT_APP: "conduit",
					ENABLE_CLAUDEAI_MCP_SERVERS: "false",
				},
			});
			expect(queries[0]?.["env"]).not.toHaveProperty("ANTHROPIC_API_KEY");
			expect(queries[0]?.["env"]).not.toHaveProperty("ANTHROPIC_MODEL");
			const approval = await after.waitFor(
				(message) => message["type"] === "permission_pending",
			);
			expect(persisted(harness, sessionId).approvals).toMatchObject([
				{ status: "pending" },
			]);
			await after.answerApproval(approval, "allow");
			await vi.waitFor(
				() =>
					expect(
						sdkProof(harness)
							.filter((mark) => mark["kind"] === "enqueue")
							.map((mark) => mark["prompt"]),
					).toEqual([
						expect.stringMatching(/approval-recovery-before-steer$/),
						expect.stringMatching(/recovery-steer$/),
					]),
				{ timeout: 15_000 },
			);
			await vi.waitFor(
				() => {
					const state = persisted(harness, sessionId);
					expect(state.commands.map(({ status }) => status)).toEqual([
						"completed",
						"completed",
					]);
					expect(state.session.status).toBe("idle");
				},
				{ timeout: 10_000 },
			);
		} finally {
			writeFileSync(release, "cleanup release");
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/85kb-w3fix-recovery-steer-order.json",
				JSON.stringify(
					{
						persisted: persisted(harness, sessionId),
						sdk: sdkProof(harness),
						process: harness.proof(),
					},
					null,
					2,
				),
			);
		}
	}, 60_000);

	it("preserves an adopted approval turn through another graceful server restart", async () => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
		});
		harnesses.push(harness);
		const before = await harness.connect();
		const sessionId = await before.createSession("Repeated graceful restart");
		const pending = before
			.send(sessionId, "approval-repeated-restart")
			.catch(() => undefined);
		const approval = await before.waitFor(
			(message) => message["type"] === "permission_pending",
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing verified runner");
		await harness.kill();
		await pending;
		await harness.restart();
		const adopted = await harness.connect(sessionId);
		await adopted.view(sessionId);
		await adopted.waitFor(
			(message) =>
				message["type"] === "permission_pending" &&
				message["requestId"] === approval["requestId"],
		);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started").at(-1),
		).toMatchObject({ pid: runner.pid, socketPath: runner.socketPath });
		try {
			await adopted.restartServer();
			await harness.waitForExit();
			expect(() => process.kill(runner.pid, 0)).not.toThrow();
			expect(existsSync(runner.socketPath)).toBe(true);
			await harness.restart();
			const after = await harness.connect(sessionId);
			await after.view(sessionId);
			const recovered = await after.waitFor(
				(message) =>
					message["type"] === "permission_pending" &&
					message["requestId"] === approval["requestId"],
			);
			const attachments = harness.marks.filter(
				(mark) => mark.kind === "runner-started",
			);
			expect(attachments).toHaveLength(3);
			for (const attachment of attachments)
				expect(attachment).toMatchObject({
					pid: runner.pid,
					socketPath: runner.socketPath,
				});
			expect(persisted(harness, sessionId)).toMatchObject({
				session: { status: "busy" },
				turns: [{ state: "running" }],
				commands: [{ status: "running" }],
				approvals: [{ status: "pending" }],
			});
			await after.answerApproval(recovered, "allow");
			expect(await after.waitForTurnEnd(sessionId)).toMatchObject({
				id: sessionId,
				status: "idle",
				lastTurnEndVersion: expect.any(Number),
			});
			await settled(harness, sessionId);
			const state = persisted(harness, sessionId);
			expect(state).toMatchObject({
				session: { status: "idle" },
				turns: [{ state: "completed" }],
				commands: [
					{ status: "completed", receipt_status: "side_effect_completed" },
				],
			});
			expect(state.events.some((event) => event.type === "turn.error")).toBe(
				false,
			);
			expect(
				sdkProof(harness).filter((mark) => mark["kind"] === "enqueue"),
			).toHaveLength(1);
		} finally {
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/85kb-w3fix-repeated-graceful-restart.json",
				JSON.stringify(
					{
						runner,
						persisted: persisted(harness, sessionId),
						sdk: sdkProof(harness),
						process: harness.proof(),
					},
					null,
					2,
				),
			);
		}
	}, 75_000);

	it("terminalizes an adopted runner crash during approval and restores terminal state on reconnect", async () => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
		});
		harnesses.push(harness);
		const before = await harness.connect();
		const sessionId = await before.createSession("Adopted approval crash");
		const pending = before
			.send(sessionId, "approval-adopted-crash")
			.catch(() => undefined);
		const approval = await before.waitFor(
			(message) => message["type"] === "permission_pending",
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing verified runner");
		const active = persisted(harness, sessionId);
		expect(active).toMatchObject({
			session: { status: "busy" },
			turns: [{ state: "running" }],
			commands: [{ status: "running" }],
			approvals: [{ status: "pending" }],
		});
		expect(active.turns[0]?.assistant_message_id).toEqual(expect.any(String));
		await harness.kill();
		await pending;
		await harness.restart();
		const after = await harness.connect(sessionId);
		await after.view(sessionId);
		await after.waitFor(
			(message) =>
				message["type"] === "permission_pending" &&
				message["requestId"] === approval["requestId"],
		);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started").at(-1),
		).toMatchObject({ pid: runner.pid, socketPath: runner.socketPath });
		let reconnectProof: unknown;
		try {
			expect(harness.signalOwnedRunner(runner.pid, "SIGKILL")).toBe(true);
			await vi.waitFor(
				() => {
					const state = persisted(harness, sessionId);
					expect(state).toMatchObject({
						session: { status: "idle" },
						turns: [{ state: "error" }],
						commands: [
							{ status: "failed", receipt_status: "side_effect_failed" },
						],
						approvals: [{ status: "resolved" }],
					});
					const errors = state.events.filter(
						(event) => event.type === "turn.error",
					);
					expect(errors).toHaveLength(1);
					expect(JSON.parse(errors[0]?.metadata ?? "{}")).toMatchObject({
						runId: active.commands[0]?.run_id,
					});
					expect(JSON.parse(errors[0]?.data ?? "{}")).toMatchObject({
						error: expect.any(String),
					});
					expect(
						state.messages.find(
							(message) => message.id === active.turns[0]?.assistant_message_id,
						),
					).toMatchObject({ is_streaming: 0 });
				},
				{ timeout: 5000 },
			);
			expect(await after.waitForTurnEnd(sessionId)).toMatchObject({
				id: sessionId,
				status: "idle",
				lastTurnEndVersion: expect.any(Number),
			});
			await after.close();
			const reconnect = await harness.connect(sessionId);
			await reconnect.view(sessionId);
			const sessions = await Effect.runPromise(
				reconnect.rpc.ListDaemonSessions({ projectSlug: "process-test" }),
			);
			expect(
				sessions.sessions.find((session) => session.id === sessionId),
			).toMatchObject({ status: "idle" });
			expect(
				reconnect.frames.some(
					({ message }) => message["type"] === "permission_pending",
				),
			).toBe(false);
			reconnectProof = {
				sessions,
				history: await reconnect.history(sessionId),
			};
			expect(
				sdkProof(harness).filter((mark) => mark["kind"] === "enqueue"),
			).toHaveLength(1);
		} finally {
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/85kb-w3fix-adopted-approval-crash.json",
				JSON.stringify(
					{
						runner,
						active,
						persisted: persisted(harness, sessionId),
						reconnect: reconnectProof,
						sdk: sdkProof(harness),
						process: harness.proof(),
					},
					null,
					2,
				),
			);
		}
	}, 45_000);

	it("terminalizes the owning pending turn when the adopted SDK fails before intake", async () => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
		});
		harnesses.push(harness);
		const before = await harness.connect();
		const sessionId = await before.createSession("Adopted early SDK failure");
		const prompt = "fail-before-assistant-restart";
		const pending = before.send(sessionId, prompt).catch(() => undefined);
		await vi.waitFor(
			() => {
				expect(existsSync(join(harness.root, "sdk-proof.ndjson"))).toBe(true);
				expect(
					sdkProof(harness).some(
						(mark) => mark["kind"] === "pre-assistant-held",
					),
				).toBe(true);
			},
			{ timeout: 15_000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing verified runner");
		const active = persisted(harness, sessionId);
		expect(active.turns).toEqual([
			{
				state: "pending",
				user_message_id: expect.any(String),
				assistant_message_id: null,
			},
		]);
		expect(active.events.some((event) => event.type === "run.started")).toBe(
			false,
		);
		const db = new Database(harness.daemonStorePath(), { readonly: true });
		try {
			expect(
				db
					.prepare("SELECT started_at FROM turns WHERE session_id = ?")
					.all(sessionId),
			).toEqual([{ started_at: null }]);
		} finally {
			db.close();
		}
		expect(active.commands).toMatchObject([{ status: "running" }]);
		await harness.kill();
		await pending;
		await harness.restart();
		const after = await harness.connect(sessionId);
		await after.view(sessionId);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started").at(-1),
		).toMatchObject({ pid: runner.pid, socketPath: runner.socketPath });
		expect(persisted(harness, sessionId).turns).toEqual(active.turns);
		try {
			writeFileSync(join(harness.root, "release-before-assistant"), "release");
			await vi.waitFor(
				() => {
					const state = persisted(harness, sessionId);
					expect(state).toMatchObject({
						session: { status: "idle" },
						turns: [{ state: "error", assistant_message_id: null }],
						commands: [
							{ status: "failed", receipt_status: "side_effect_failed" },
						],
					});
					const errors = state.events.filter(
						(event) => event.type === "turn.error",
					);
					expect(errors).toHaveLength(1);
					expect(JSON.parse(errors[0]?.metadata ?? "{}")).toMatchObject({
						runId: active.commands[0]?.run_id,
					});
					expect(JSON.parse(errors[0]?.data ?? "{}")).toMatchObject({
						error: "Harness failure before assistant message",
					});
					expect(
						state.events.some(
							(event) =>
								event.type === "message.created" &&
								(JSON.parse(event.data) as { role?: string }).role ===
									"assistant",
						),
					).toBe(false);
				},
				{ timeout: 5000 },
			);
			expect(await after.waitForTurnEnd(sessionId)).toMatchObject({
				id: sessionId,
				status: "idle",
				lastTurnEndVersion: expect.any(Number),
			});
			expect(
				sdkProof(harness).filter(
					(mark) => mark["kind"] === "enqueue" && mark["prompt"] === prompt,
				),
			).toHaveLength(1);
		} finally {
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/85kb-w3fix-adopted-early-sdk-failure.json",
				JSON.stringify(
					{
						runner,
						active,
						persisted: persisted(harness, sessionId),
						sdk: sdkProof(harness),
						process: harness.proof(),
					},
					null,
					2,
				),
			);
		}
	}, 45_000);

	it("keeps the same runner, reaper and fixture Claude child alive during mid-turn daemon replacement", async () => {
		const directory =
			process.env["CONDUIT_RUNNER_EVIDENCE_DIR"] ??
			mkdtempSync(join(tmpdir(), "runner-reaper-evidence-"));
		mkdirSync(directory, { recursive: true });
		console.log(`Runner reaper evidence: ${directory}`);
		const artifactPath = join(
			directory,
			`mid-turn-adoption-${randomUUID()}.json`,
		);
		const evidence: Record<string, unknown> = {
			passed: false,
			childKind: "bounded fixture Claude child, SDK fake runs in runner",
		};
		const harness = ProcessHarness.create({
			dist: "dist",
			restartProof: true,
			deadline: performance.now() + 60_000,
		});
		const members: RunnerMember[] = [];
		const proofPath = join(harness.root, "reaper-adoption.jsonl");
		const readProof = () =>
			existsSync(proofPath)
				? readAppendedText(proofPath)
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line) as Record<string, unknown>)
				: [];
		try {
			appendFileSync(
				join(harness.root, "runner-identity-fixture.mjs"),
				`
import { RunnerSocket as ReaperProofSocket } from ${JSON.stringify(pathToFileURL(resolve("dist/src/lib/provider/runner/runner-protocol.js")).href)};
if (/claude-session-runner\\.(js|ts)$/.test(process.argv[1] ?? "")) {
  const startTime = pid => childProcess.execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
  const record = entry => fs.appendFileSync(join(root, "reaper-adoption.jsonl"), JSON.stringify({ ...entry, at: Date.now() }) + "\\n");
  setTimeout(() => process.exit(0), 90_000).unref();
  record({ kind: "fixture-runner", pid: process.pid, startTime: startTime(process.pid) });
  const child = childProcess.spawn(process.execPath, ["-e", 'setTimeout(() => process.exit(0), 85_000); setInterval(() => {}, 1000); process.send({ready:true});'], { stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env, NODE_OPTIONS: "" } });
  await new Promise(done => child.once("message", done));
  record({ kind: "fixture-child", pid: child.pid, startTime: startTime(child.pid) });
  const write = ReaperProofSocket.prototype.write;
  ReaperProofSocket.prototype.write = function(message) {
    if (message.type === "hello") record({ kind: "hello", pid: process.pid, startTime: startTime(process.pid), hello: message });
    return write.call(this, message);
  };
}
`,
			);
			await harness.restart();
			const browser = await harness.connect();
			const sessionId = await browser.createSession(
				"Reaper adoption held turn",
			);
			const prompt = "upgrade-long-turn";
			const pending = browser
				.send(sessionId, prompt, 50_000)
				.catch(() => undefined);
			await harness.waitForMark(
				(mark) => mark.kind === "assistant-held" && mark.prompt === prompt,
			);
			const runner = harness.marks.find(
				(mark) =>
					mark.kind === "runner-started" && mark.sessionId === sessionId,
			);
			assert(runner?.kind === "runner-started");
			const helloProof = readProof().find(
				(entry) => entry["kind"] === "hello" && entry["pid"] === runner.pid,
			);
			assert(
				helloProof &&
					typeof helloProof["startTime"] === "string" &&
					isRecord(helloProof["hello"]),
			);
			const hello = helloProof["hello"];
			const reaper = hello["reaper"];
			assert(
				isRecord(reaper) &&
					typeof reaper["pid"] === "number" &&
					typeof reaper["startTime"] === "string",
			);
			const child = readProof().find(
				(entry) => entry["kind"] === "fixture-child",
			);
			assert(
				child &&
					typeof child["pid"] === "number" &&
					typeof child["startTime"] === "string",
			);
			members.push(
				{ pid: runner.pid, startTime: helloProof["startTime"] },
				{ pid: reaper["pid"], startTime: reaper["startTime"] },
				{ pid: child["pid"], startTime: child["startTime"] },
			);
			const observations: unknown[] = [];
			const sample = (stage: string) => {
				const current = members.map((member) => ({
					...member,
					observation: cleanupProcesses.identify([member.pid]).get(member.pid),
				}));
				observations.push({ stage, at: Date.now(), current });
				for (const member of current)
					expect(member.observation).toMatchObject({
						state: "running",
						startTime: member.startTime,
						pgid: runner.pid,
					});
			};
			evidence["observations"] = observations;
			evidence["beforeHello"] = hello;
			sample("before daemon SIGKILL");
			await harness.kill();
			await pending;
			sample("after daemon SIGKILL, held turn still running");
			expect(persisted(harness, sessionId).turns).toMatchObject([
				{ state: "running" },
			]);
			const helloCount = readProof().filter(
				(entry) => entry["kind"] === "hello",
			).length;
			await harness.restart();
			const adopted = await harness.connect(sessionId);
			await vi.waitFor(
				() =>
					expect(
						readProof().filter((entry) => entry["kind"] === "hello").length,
					).toBeGreaterThan(helloCount),
				{ timeout: harness.remainingTimeMs(10_000) },
			);
			const adoptedHello = readProof()
				.filter((entry) => entry["kind"] === "hello")
				.at(-1)?.["hello"];
			expect(adoptedHello).toMatchObject({
				reaper,
				runnerId: hello["runnerId"],
			});
			sample("after adoption before releasing held turn");
			writeFileSync(
				join(harness.root, "release-upgrade-turn"),
				"continue adopted turn",
			);
			await settled(harness, sessionId);
			const history = await adopted.history(sessionId);
			expect(history[1]?.parts?.map((part) => part.text ?? "").join("")).toBe(
				responseChunks(prompt).join(""),
			);
			const continued = await adopted.send(
				sessionId,
				"same-session-after-reaper-adoption",
			);
			expect(continued.chunks.join("")).toBe(
				responseChunks("same-session-after-reaper-adoption").join(""),
			);
			sample("after the continued session turn");
			expect(
				new Set(
					harness.marks.flatMap((mark) =>
						mark.kind === "runner-started" && mark.sessionId === sessionId
							? [mark.pid]
							: [],
					),
				),
			).toEqual(new Set([runner.pid]));
			const queries = sdkProof(harness).filter(
				(entry) => entry["kind"] === "query",
			);
			expect(new Set(queries.map((entry) => entry["sessionId"])).size).toBe(1);
			expect(new Set(queries.map((entry) => entry["pid"]))).toEqual(
				new Set([runner.pid]),
			);
			evidence["queries"] = queries;
			evidence["nativeSessionId"] = queries[0]?.["sessionId"];
			evidence["afterHello"] = adoptedHello;
			evidence["history"] = history;
			evidence["passed"] = true;
		} catch (cause) {
			evidence["failure"] = String(cause);
			throw cause;
		} finally {
			writeFileSync(join(harness.root, "release-upgrade-turn"), "cleanup");
			for (const entry of readProof()) {
				if (
					typeof entry["pid"] === "number" &&
					typeof entry["startTime"] === "string"
				)
					members.push({ pid: entry["pid"], startTime: entry["startTime"] });
				const hello = entry["hello"];
				if (
					isRecord(hello) &&
					isRecord(hello["reaper"]) &&
					typeof hello["reaper"]["pid"] === "number" &&
					typeof hello["reaper"]["startTime"] === "string"
				)
					members.push({
						pid: hello["reaper"]["pid"],
						startTime: hello["reaper"]["startTime"],
					});
			}
			evidence["proof"] = readProof();
			try {
				for (const member of members) {
					const current = cleanupProcesses
						.identify([member.pid])
						.get(member.pid);
					if (sameProcess(member, current) === "same") {
						try {
							process.kill(member.pid, "SIGKILL");
						} catch (cause) {
							if (!isRecord(cause) || cause["code"] !== "ESRCH")
								await Promise.reject(cause);
						}
					}
				}
				await vi.waitFor(
					() => {
						const seen = cleanupProcesses.identify(
							members.map((member) => member.pid),
						);
						expect(
							members.every(
								(member) =>
									sameProcess(member, seen.get(member.pid)) === "gone",
							),
						).toBe(true);
					},
					{ timeout: 5000 },
				);
				await harness.dispose();
				evidence["cleanup"] = harness.proof();
			} catch (cause) {
				evidence["passed"] = false;
				evidence["cleanupFailure"] = String(cause);
				await Promise.reject(cause);
			} finally {
				writeFileSync(artifactPath, JSON.stringify(evidence, null, 2));
			}
		}
	}, 80_000);

	it("adopts a runner after SIGKILL and more than 60 seconds detached without losing its turn", async () => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
		});
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Long detached turn");
		const prompt = "upgrade-long-turn";
		const pending = browser.send(sessionId, prompt).catch(() => undefined);
		await browser.waitFor(
			(message) =>
				message["type"] === "transcript_message" &&
				message["role"] === "assistant" &&
				(message["parts"] as HistoryMessage["parts"])?.some(
					(part) =>
						part.type === "text" &&
						part.text?.includes(responseChunks(prompt)[0] ?? ""),
				) === true,
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing verified runner");
		const registration = JSON.parse(
			readFileSync(`${runner.socketPath}.json`, "utf8"),
		) as { runnerId: string; pid: number };
		const samples: Array<{ elapsedMs: number; alive: boolean }> = [];
		const evidence: Record<string, unknown> = {
			runner,
			registration,
			minimumDetachedMs: 61_000,
			samples,
		};
		try {
			expect(persisted(harness, sessionId).turns).toMatchObject([
				{ state: "running" },
			]);
			await harness.kill();
			await pending;
			expect(harness.generations.at(-1)?.signal).toBe("SIGKILL");
			const detachedAt = Date.now();
			writeFileSync(
				join(harness.root, "release-upgrade-turn"),
				"finish detached",
			);
			await vi.waitFor(
				() => {
					const spool = readFileSync(`${runner.socketPath}.spool`, "utf8");
					expect(spool).toContain('"type":"turn.completed"');
				},
				{ timeout: 5000 },
			);
			evidence["completedWhileDetached"] = true;
			// This is the only acceptance case with a gap exceeding the former 60s
			// grace. Sample liveness throughout, so a replacement PID cannot pass.
			do {
				const alive = harness.remainingRunnerPids().includes(runner.pid);
				samples.push({ elapsedMs: Date.now() - detachedAt, alive });
				expect(alive).toBe(true);
				expect(existsSync(`${runner.socketPath}.json`)).toBe(true);
				if (Date.now() - detachedAt >= 61_000) break;
				await new Promise<void>((done) => setTimeout(done, 250));
			} while ((samples.at(-1)?.elapsedMs ?? 0) < 61_000);
			evidence["detachedMs"] = Date.now() - detachedAt;
			expect(evidence["detachedMs"]).toBeGreaterThan(60_000);
			await harness.restart();
			const adopted = await harness.connect(sessionId);
			await settled(harness, sessionId);
			const restored = JSON.parse(
				readFileSync(`${runner.socketPath}.json`, "utf8"),
			) as { runnerId: string; pid: number };
			expect(restored).toMatchObject(registration);
			expect(
				harness.marks.filter((mark) => mark.kind === "runner-started").at(-1),
			).toMatchObject({ pid: runner.pid, socketPath: runner.socketPath });
			const history = await adopted.history(sessionId);
			expect(history.map((message) => message.role)).toEqual([
				"user",
				"assistant",
			]);
			expect(history[1]?.parts?.map((part) => part.text ?? "").join("")).toBe(
				responseChunks(prompt).join(""),
			);
			const state = persisted(harness, sessionId);
			expect(state.turns).toMatchObject([{ state: "completed" }]);
			expect(
				state.events.filter((event) => event.type === "turn.completed"),
			).toHaveLength(1);
			expect(
				state.events.some(
					(event) =>
						event.type === "turn.interrupted" || event.type === "turn.error",
				),
			).toBe(false);
			expect(
				sdkProof(harness).filter((mark) => mark["kind"] === "query"),
			).toHaveLength(1);
			evidence["adoptedRegistration"] = restored;
			evidence["history"] = history;
			evidence["persisted"] = state;
		} finally {
			writeFileSync(join(harness.root, "release-upgrade-turn"), "cleanup");
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/v4e7-long-detached-turn.json",
				JSON.stringify({ ...evidence, process: harness.proof() }, null, 2),
			);
		}
	}, 100_000);

	it("terminates a suspended runner when its test parent disconnects", async () => {
		const harness = await ProcessHarness.start({
			dist: "dist",
			restartProof: true,
		});
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Parent disconnect proof");
		await browser.send(sessionId, "parent-disconnect");
		await settled(harness, sessionId);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing verified runner");
		expect(harness.signalOwnedRunner(runner.pid, "SIGSTOP")).toBe(true);
		try {
			await harness.disconnectParent();
			// Not kill(pid, 0): on Linux that still succeeds until an ended runner is reaped.
			expect(harness.remainingRunnerPids()).toEqual([]);
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/85kb-9-parent-disconnect.json",
				JSON.stringify(
					{ runner, runnerExited: true, process: harness.proof() },
					null,
					2,
				),
			);
		} finally {
			// This PID was verified before this test suspended its runner.
			try {
				harness.signalOwnedRunner(runner.pid, "SIGKILL");
			} catch {
				/* Already exited. */
			}
		}
	}, 30_000);
});
