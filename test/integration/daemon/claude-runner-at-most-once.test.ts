import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeRunnerSocket } from "../../../src/lib/provider/claude/claude-runner-protocol.js";
import { COMMAND_RECEIPTS_AS_READ } from "../../../src/lib/provider/orchestration-read-model.js";
import { currentSendToken } from "../../../src/lib/provider/runner/runner-protocol.js";
import type { SessionTurn } from "../../../src/lib/provider/runner/session-runner.js";
import { proveCrashMatrixCell } from "../../helpers/crash-matrix-cell.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import { LEDGER_ENDS_SQL } from "../../helpers/run-ledger-log.js";

const TIMEOUT = 120_000;

function sdkProof(harness: ProcessHarness) {
	return readAppendedText(join(harness.root, "sdk-proof.ndjson"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function stored(harness: ProcessHarness, sessionId: string) {
	const db = new Database(harness.daemonStorePath(), { readonly: true });
	try {
		return {
			commands: db
				.prepare(
					"SELECT outbox.command_id, outbox.run_id, outbox.payload_json, outbox.attempt_count, outbox.status, run.held_transmission FROM provider_command_outbox outbox LEFT JOIN provider_runs run ON run.id = outbox.run_id AND run.session_id = outbox.session_id WHERE outbox.session_id = ? AND outbox.effect_type = 'send_turn' ORDER BY outbox.request_sequence",
				)
				.all(sessionId) as Array<{
				command_id: string;
				run_id: string;
				payload_json: string;
				attempt_count: number;
				status: string;
				held_transmission: number | null;
			}>,
			turns: db
				.prepare(
					"SELECT state, run_id, started_at FROM turns WHERE session_id = ? ORDER BY requested_at",
				)
				.all(sessionId) as Array<{
				state: string;
				run_id: string;
				started_at: number | null;
			}>,
			runs: db
				.prepare(
					"SELECT id, status, started_at FROM provider_runs WHERE session_id = ? ORDER BY requested_at",
				)
				.all(sessionId) as Array<{
				id: string;
				status: string;
				started_at: number | null;
			}>,
			receipts: db
				.prepare(
					`SELECT receipt.status FROM ${COMMAND_RECEIPTS_AS_READ} receipt JOIN provider_command_outbox outbox ON outbox.command_id = receipt.command_id AND outbox.project_key = receipt.project_key WHERE outbox.session_id = ? AND outbox.effect_type = 'send_turn' ORDER BY outbox.request_sequence`,
				)
				.all(sessionId) as Array<{ status: string }>,
			indeterminate: db
				.prepare(
					"SELECT error_code FROM provider_command_outbox WHERE session_id = ? AND effect_type = 'send_turn'",
				)
				.all(sessionId) as Array<{ error_code: string | null }>,
			ends: db
				.prepare<[string], { outcome: string }>(LEDGER_ENDS_SQL)
				.all(sessionId)
				.map(({ outcome }) => ({ outcome })),
			errors: db
				.prepare(
					"SELECT data, json_extract(metadata, '$.runId') AS run_id FROM events WHERE session_id = ? AND type = 'turn.error'",
				)
				.all(sessionId) as Array<{ data: string; run_id: string }>,
		};
	} finally {
		db.close();
	}
}

describe("runner host at-most-once delivery through Claude's process seam", () => {
	const harnesses: ProcessHarness[] = [];
	afterEach(async () => {
		for (const harness of harnesses) {
			await harness.dispose();
			expect(harness.remainingRunnerPids()).toEqual([]);
		}
		harnesses.length = 0;
	});

	it.each([false, true])(
		"does not resend a command after a crash during send, even when replayed to a new runner (partial journal: %s)",
		async (partialJournal) => {
			const harness = ProcessHarness.create({
				dist: "dist",
				restartProof: true,
			});
			harnesses.push(harness);
			await harness.restart({
				startupTimeoutMs: TIMEOUT,
				runnerStartupTimeoutMs: TIMEOUT,
			});
			const browser = await harness.connect();
			const sessionId = await browser.createSession("Crash during Claude send");
			const prompt = "fail-before-assistant-restart";
			const pending = browser
				.send(sessionId, prompt, TIMEOUT)
				.catch(() => undefined);
			await vi.waitFor(
				() => {
					expect(
						sdkProof(harness).some(
							(mark) => mark["kind"] === "pre-assistant-held",
						),
					).toBe(true);
				},
				{ timeout: TIMEOUT },
			);
			const original = harness.marks.find(
				(mark) => mark.kind === "runner-started",
			);
			if (original?.kind !== "runner-started")
				throw new Error("Missing owned runner");
			const command = stored(harness, sessionId).commands[0];
			if (!command) throw new Error("Missing admitted command");
			const token = currentSendToken(command);
			const journalDirectory = join(
				dirname(original.socketPath),
				"sends",
				sessionId,
			);
			let journal: Record<string, unknown> | undefined;
			await vi.waitFor(() => {
				journal = readdirSync(journalDirectory)
					.map(
						(filename) =>
							JSON.parse(
								readFileSync(join(journalDirectory, filename), "utf8"),
							) as Record<string, unknown>,
					)
					.find((record) => record["token"] === token);
				expect(journal).toMatchObject({
					token,
					runnerPid: original.pid,
					startedAt: expect.any(Number),
				});
			});
			// This SDK gate precedes command_lifecycle.started; handoff is not intake.
			expect(journal).not.toHaveProperty("completedAt");
			expect(journal).not.toHaveProperty("result");
			expect(journal).not.toHaveProperty("failure");
			expect(stored(harness, sessionId).commands[0]?.status).toBe("running");
			expect(stored(harness, sessionId).turns).toEqual([
				{ state: "pending", run_id: command.run_id, started_at: null },
			]);
			expect(stored(harness, sessionId).runs).toEqual([
				{ id: command.run_id, status: "pending", started_at: null },
			]);
			await harness.kill();
			await pending;
			expect(harness.signalOwnedRunner(original.pid, "SIGKILL")).toBe(true);
			await vi.waitFor(
				() => expect(() => process.kill(original.pid, 0)).toThrow(),
				{ timeout: 10_000 },
			);
			if (partialJournal) {
				const filename = readdirSync(journalDirectory).find(
					(file) =>
						(
							JSON.parse(
								readFileSync(join(journalDirectory, file), "utf8"),
							) as Record<string, unknown>
						)["token"] === token,
				);
				if (!filename) throw new Error("Missing admission fence");
				writeFileSync(join(journalDirectory, filename), "{");
			}
			await harness.restart({
				startupTimeoutMs: TIMEOUT,
				runnerStartupTimeoutMs: TIMEOUT,
			});
			const recovered = await harness.connect(sessionId);
			await vi.waitFor(
				() => {
					const state = stored(harness, sessionId);
					expect(state.commands.map(({ status }) => status)).toEqual([
						"failed",
					]);
					expect(state.turns).toEqual([
						{ state: "error", run_id: command.run_id, started_at: null },
					]);
					expect(state.runs).toEqual([
						{ id: command.run_id, status: "error", started_at: null },
					]);
					expect(state.receipts).toEqual([{ status: "side_effect_failed" }]);
					expect(state.errors).toHaveLength(1);
					expect(state.errors[0]?.run_id).toBe(command.run_id);
				},
				{ timeout: 20_000 },
			);
			expect(
				sdkProof(harness).filter(
					(mark) => mark["kind"] === "enqueue" && mark["prompt"] === prompt,
				),
			).toHaveLength(1);
			// The dead runner's journal keeps the send with no outcome (uncertain): Settle codes it
			// delivery_indeterminate and the Run ends once, never re-sent (CONTRACT.md 1926).
			const settledState = stored(harness, sessionId);
			expect(settledState.indeterminate).toEqual([
				{ error_code: "delivery_indeterminate" },
			]);
			expect(
				settledState.errors.map(
					({ data }) => (JSON.parse(data) as { code?: string }).code,
				),
			).toEqual(["delivery_indeterminate"]);
			expect(settledState.ends).toEqual([{ outcome: "error" }]);
			if (!partialJournal)
				await proveCrashMatrixCell(
					"claude/journal/uncertain",
					harness.daemonStorePath(),
					sessionId,
				);
			await recovered.send(sessionId, "explicit-next-message", TIMEOUT);
			await vi.waitFor(
				() =>
					expect(
						harness.marks.some(
							(mark) =>
								mark.kind === "runner-started" && mark.pid !== original.pid,
						),
					).toBe(true),
				{ timeout: 20_000 },
			);
			const replacement = harness.marks
				.filter((mark) => mark.kind === "runner-started")
				.at(-1);
			if (replacement?.kind !== "runner-started")
				throw new Error("Missing replacement runner");
			expect(replacement.pid).not.toBe(original.pid);
			await harness.kill();
			// Server exit does not fence the runner's socket-close callback; until it runs,
			// the runner still holds the dead daemon's socket and resets any new connection.
			await vi.waitFor(
				() =>
					expect(
						sdkProof(harness).some(
							(mark) =>
								mark["kind"] === "runner-detached" &&
								mark["pid"] === replacement.pid,
						),
					).toBe(true),
				{ timeout: 15_000 },
			);
			let direct: ClaudeRunnerSocket | undefined;
			try {
				const greeted = new Promise<ClaudeRunnerSocket>((resolve, reject) => {
					const socket = createConnection(replacement.socketPath);
					const peer = new ClaudeRunnerSocket(
						socket,
						(message) => {
							if (message.type === "hello") resolve(peer);
						},
						(failure) => reject(new Error(failure.message)),
					);
					direct = peer;
					socket.once("connect", () =>
						peer.write({
							type: "hello",
							protocolVersion: replacement.protocolVersion,
							buildId: replacement.buildId,
							config: {
								workspaceRoot: harness.projectDir,
								daemonConfigDir: harness.configDir,
							},
						}),
					);
				});
				direct = await Effect.runPromise(
					Effect.tryPromise(() => greeted).pipe(Effect.timeout("15 seconds")),
				);
				const failures = [];
				for (let replay = 0; replay < 2; replay++) {
					const result = await Effect.runPromise(
						direct
							.commandEffect(token, {
								type: "send-turn",
								sinkId: `${command.command_id}:${command.attempt_count}`,
								aborted: false,
								input: {
									facts: { _tag: "Claude" },
									...(JSON.parse(command.payload_json) as SessionTurn),
									runId: command.run_id,
									commandAttempt: command.attempt_count,
								},
							})
							.pipe(Effect.result, Effect.timeout("15 seconds")),
					);
					expect(result).toMatchObject({
						_tag: "Failure",
						failure: { code: "runner_send_uncertain", retryable: false },
					});
					failures.push(result);
				}
				expect(
					sdkProof(harness).filter(
						(mark) => mark["kind"] === "enqueue" && mark["prompt"] === prompt,
					),
				).toHaveLength(1);
				mkdirSync("test-results", { recursive: true });
				writeFileSync(
					partialJournal
						? "test-results/xqsg-6-claude-at-most-once-partial.json"
						: "test-results/xqsg-6-claude-at-most-once.json",
					JSON.stringify(
						{
							original,
							replacement,
							command,
							token,
							journal,
							partialJournal,
							failures,
							stored: stored(harness, sessionId),
							sdk: sdkProof(harness),
						},
						null,
						2,
					),
				);
			} finally {
				direct?.destroy();
			}
		},
		TIMEOUT * 3,
	);
});
