import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendToken } from "../../../src/lib/provider/runner/runner-protocol.js";
import type { HistoryMessage } from "../../../src/lib/shared-types.js";
import type { ProcessMark } from "../../helpers/fake-claude-process-sdk.js";
import {
	ProcessHarness,
	responseChunks,
} from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import { RUN_STATUS_OF_SESSION } from "../../helpers/run-status.js";

function persisted(harness: ProcessHarness, sessionId: string) {
	const db = new Database(harness.daemonStorePath(), {
		readonly: true,
	});
	try {
		const events = db
			.prepare(
				// A restart's reattach reports its runner's start (CONTRACT 6.1) and confirms its
				// tasks (CONTRACT 8.3), which these transcript checks leave to
				// claude-run-ledger.test.ts and process-harness.test.ts.
				"SELECT stream_version, type, data, metadata, provider FROM events WHERE session_id = ? AND type NOT IN ('evidence.process_started', 'evidence.tasks_snapshot', 'evidence.tasks_confirmed') ORDER BY sequence",
			)
			.all(sessionId) as Array<{
			stream_version: number;
			type: string;
			data: string;
			metadata: string;
			provider: string;
		}>;
		const commands = db
			.prepare(
				"SELECT command_id, status FROM provider_command_outbox WHERE session_id = ? AND effect_type = 'send_turn' ORDER BY request_sequence",
			)
			.all(sessionId) as Array<{ command_id: string; status: string }>;
		return {
			session: db.prepare(RUN_STATUS_OF_SESSION).get(sessionId) as {
				status: string;
			},
			turns: db
				.prepare(
					"SELECT state, assistant_message_id FROM turns WHERE session_id = ?",
				)
				.all(sessionId) as Array<{
				state: string;
				assistant_message_id: string | null;
			}>,
			commands,
			events: events.map((event) => ({
				...event,
				data: JSON.parse(event.data) as unknown,
				metadata: JSON.parse(event.metadata) as unknown,
			})),
		};
	} finally {
		db.close();
	}
}

function sdkProof(harness: ProcessHarness): ProcessMark[] {
	return readAppendedText(join(harness.root, "sdk-proof.ndjson"))
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as ProcessMark);
}

// Preserve payloads and ID relationships while removing opaque IDs, clocks,
// and the isolated fixture's paths from the repeatable event artifact.
function normalize(value: unknown, root: string): unknown {
	const ids = new Map<string, string>();
	return JSON.parse(
		JSON.stringify(value, (key, item: unknown) => {
			if (/^(createdAt|startedAt|completedAt|timestamp|durationMs)$/.test(key))
				return "<clock>";
			if (typeof item !== "string") return item;
			return item
				.replaceAll(root, "<root>")
				.replace(
					/ses_[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
					(id) => {
						if (!ids.has(id)) ids.set(id, `id-${ids.size}`);
						return ids.get(id) ?? id;
					},
				);
		}),
	) as unknown;
}

async function settled(
	harness: ProcessHarness,
	sessionId: string,
	turns: number,
) {
	await vi.waitFor(
		() => {
			const { commands, events } = persisted(harness, sessionId);
			expect(commands.map((command) => command.status)).toEqual(
				Array.from({ length: turns }, () => "completed"),
			);
			expect(harness.uncapturedRuns(sessionId)).toEqual([]);
			// The handoff receipt and the run's file capture are recorded once the turn has settled.
			const last = events
				.map((event) => event.type)
				.lastIndexOf("session.status");
			expect(events[last]?.data).toMatchObject({ status: "idle" });
			expect(
				events
					.slice(last + 1)
					.filter(
						(event) =>
							event.type !== "session.handoff_delivered" &&
							event.type !== "run.changes_captured",
					),
			).toEqual([]);
		},
		{ timeout: 5000 },
	);
}

describe("Claude session process runner", () => {
	const harnesses: ProcessHarness[] = [];
	afterEach(async (context) => {
		for (const harness of harnesses) await harness.dispose();
		mkdirSync("test-results/process-harness", { recursive: true });
		writeFileSync(
			`test-results/process-harness/${context.task.name.replace(/\W+/g, "-")}.json`,
			JSON.stringify(
				harnesses.map((harness) => harness.proof()),
				null,
				2,
			),
		);
		harnesses.length = 0;
	});

	it.each([
		"allow",
		"deny",
	] as const)("persists send, stream and Session Approval through the default runner with decision %s", async (decision) => {
		const harness = await ProcessHarness.start({ shellEnvProof: true });
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Runner parity");
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(0);
		for (const prompt of ["stream-parity", "warm-parity"]) {
			const turn = await browser.send(sessionId, prompt);
			expect(turn.chunks.join("")).toBe(responseChunks(prompt).join(""));
			expect(turn.done["status"]).toBe("idle");
			await settled(harness, sessionId, prompt === "stream-parity" ? 1 : 2);
		}
		// A denied call's tool_result is is_error, which ends it failed (ADR-0017).
		const ended = decision === "allow" ? "completed" : "error";
		const cursor = browser.frames.length;
		const pending = browser.send(sessionId, "approval-parity");
		const request = await browser.waitFor(
			(message) => message["type"] === "permission_pending",
			cursor,
		);
		expect(request["toolName"]).toBe("Bash");
		expect(request["toolInput"]).toEqual({
			command: "printf harness-approved",
		});
		expect(
			browser.frames
				.slice(cursor)
				.some(
					({ message }) =>
						message["type"] === "transcript_message" &&
						(message["parts"] as HistoryMessage["parts"])?.some(
							(part) => part.type === "tool" && part.state?.status === ended,
						) === true,
				),
		).toBe(false);
		await browser.answerApproval(request, decision);
		expect((await pending).chunks.join("")).toBe(
			responseChunks("approval-parity").join(""),
		);
		await browser.waitFor(
			(message) =>
				message["type"] === "approval_removed" &&
				message["id"] === request["requestId"],
			cursor,
		);
		const result = await browser.waitFor(
			(message) =>
				message["type"] === "transcript_message" &&
				(message["parts"] as HistoryMessage["parts"])?.some(
					(part) => part.type === "tool" && part.state?.status === ended,
				) === true,
			cursor,
		);
		expect(result["parts"]).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "tool",
					state: expect.objectContaining({
						status: ended,
						output: {
							_tag: "whole",
							text:
								decision === "allow" ? "harness-approved" : "harness-denied",
						},
					}),
				}),
			]),
		);
		await vi.waitFor(() =>
			expect(
				harness.marks.filter((mark) => mark.kind === "query"),
			).toHaveLength(1),
		);
		const query = harness.marks.find((mark) => mark.kind === "query");
		if (query?.kind !== "query") throw new Error("Missing SDK query proof");
		expect(query.env["CONDUIT_ENV_PROOF"]).toBe("server-cache");
		expect(query.env["PATH"]).toMatch(/^\/tmp\/conduit-cached-env-bin:/);
		expect(query.env["ANTHROPIC_API_KEY"]).toBeUndefined();
		expect(query.env["ANTHROPIC_MODEL"]).toBeUndefined();
		expect(query.env["CLAUDE_AGENT_SDK_CLIENT_APP"]).toBe("conduit");
		expect(query.env["ENABLE_CLAUDEAI_MCP_SERVERS"]).toBe("false");
		expect(query.pid).not.toBe(harness.generations[0]?.pid);
		expect(query.pid).not.toBe(process.pid);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing runner proof");
		expect(runner.pid).toBe(query.pid);
		expect(runner.sessionId).toBe(sessionId);
		expect(runner.socketPath.startsWith(join(harness.root, "config"))).toBe(
			true,
		);
		expect(Buffer.byteLength(runner.socketPath)).toBeLessThan(104);
		expect(existsSync(runner.socketPath)).toBe(true);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(1);
		await settled(harness, sessionId, 3);
		const { events, commands } = persisted(harness, sessionId);
		// A send's frame id is its Send Token: each send is held once (4.11).
		expect(
			harness.marks
				.filter(
					(mark) => mark.kind === "runner-command" && mark.type === "send-turn",
				)
				.map((mark) => (mark.kind === "runner-command" ? mark.commandId : "")),
		).toEqual(
			commands.map((command) => sendToken("hold", command.command_id, 1)),
		);
		expect(
			harness.marks.some(
				(mark) =>
					mark.kind === "runner-command" && mark.type === "resolve-permission",
			),
		).toBe(true);
		const history = await browser.history(sessionId);
		expect(
			history
				.filter((message) => message.role === "user")
				.map((message) => message.text),
		).toEqual(["stream-parity", "warm-parity", "approval-parity"]);
		expect(
			history
				.filter((message) => message.role === "assistant")
				.map((message) =>
					message.parts?.map((part) => part.text ?? "").join(""),
				),
		).toEqual([
			responseChunks("stream-parity").join(""),
			responseChunks("warm-parity").join(""),
			responseChunks("approval-parity").join(""),
		]);
		mkdirSync("test-results/process-harness", { recursive: true });
		writeFileSync(
			`test-results/process-harness/85kb-8-${decision}-process-events.json`,
			JSON.stringify(
				{
					events,
					commands,
					normalized: normalize(events, harness.root),
					environment: normalize(query.env, harness.root),
				},
				null,
				2,
			),
		);
		await harness.dispose();
		await vi.waitFor(() => expect(() => process.kill(query.pid, 0)).toThrow(), {
			timeout: 5000,
		});
	}, 60_000);

	it("keeps prior replies out of the next turn when detail frames lag", async () => {
		const harness = await ProcessHarness.start();
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Delayed detail frames");
		const first = "before-detail-lag";
		const second = "after-detail-lag";
		expect((await browser.send(sessionId, first)).chunks.join("")).toBe(
			responseChunks(first).join(""),
		);
		await settled(harness, sessionId, 1);
		const previous = new Set(
			(await browser.history(sessionId))
				.filter((message) => message.role === "assistant")
				.map((message) => message.id),
		);
		// Shell completion and history can arrive before these detail frames.
		const isDelayed = (frame: (typeof browser.frames)[number]) =>
			frame.message["type"] === "transcript_message" &&
			previous.has(String(frame.message["id"]));
		browser.frames.splice(
			0,
			browser.frames.length,
			...browser.frames.filter((frame) => !isDelayed(frame)),
		);
		const record = browser.frames.push.bind(browser.frames);
		const withheld = vi
			.spyOn(browser.frames, "push")
			.mockImplementation((...frames) =>
				record(...frames.filter((frame) => !isDelayed(frame))),
			);
		try {
			expect((await browser.send(sessionId, second)).chunks.join("")).toBe(
				responseChunks(second).join(""),
			);
			await settled(harness, sessionId, 2);
			expect(
				(await browser.history(sessionId))
					.filter((message) => message.role === "assistant")
					.map((message) =>
						(message.parts ?? []).map((part) => part.text ?? "").join(""),
					),
			).toEqual([
				responseChunks(first).join(""),
				responseChunks(second).join(""),
			]);
			await vi.waitFor(() =>
				expect(
					harness.marks
						.filter((mark) => mark.kind === "enqueue")
						.map((mark) => mark.prompt),
				).toEqual([first, second]),
			);
		} finally {
			withheld.mockRestore();
		}
	});

	it("preserves history in a hidden handoff on an agent change in the default runner", async () => {
		const harness = await ProcessHarness.start();
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Agent change proof");
		await browser.send(sessionId, "history-before-agent-change");
		await settled(harness, sessionId, 1);
		await browser.switchAgent(sessionId, "reviewer");
		const turn = await browser.send(sessionId, "after-agent-change");
		expect(turn.chunks.join("")).toBe(
			responseChunks("after-agent-change").join(""),
		);
		await settled(harness, sessionId, 2);
		const events = persisted(harness, sessionId).events;
		const prompts = harness.marks
			.filter((mark) => mark.kind === "enqueue")
			.map((mark) => (mark.kind === "enqueue" ? mark.prompt : ""));
		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toBe("history-before-agent-change");
		expect(prompts[1]).toContain("history-before-agent-change");
		expect(prompts[1]).toContain(
			responseChunks("history-before-agent-change").join(""),
		);
		expect(prompts[1]?.startsWith("[Conduit context handoff]")).toBe(true);
		expect(
			prompts[1]?.endsWith(
				"[End conduit context handoff]\n\nafter-agent-change",
			),
		).toBe(true);
		const queries = harness.marks.filter((mark) => mark.kind === "query");
		expect(queries).toHaveLength(2);
		const changedQuery = queries[1];
		if (!changedQuery) throw new Error("Missing changed-agent SDK query");
		const changedOptions: unknown = JSON.parse(changedQuery.optionsJson);
		expect(changedOptions).not.toHaveProperty("resume");
		expect(queries[1]?.sessionId).not.toBe(queries[0]?.sessionId);
		expect(
			(await browser.history(sessionId))
				.filter((message) => message.role === "user")
				.map((message) => message.text),
		).toEqual(["history-before-agent-change", "after-agent-change"]);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(1);
		await harness.dispose();
		mkdirSync("test-results/process-harness", { recursive: true });
		writeFileSync(
			"test-results/process-harness/85kb-8-agent-change-events.json",
			JSON.stringify(
				{
					events,
					normalized: normalize(events, harness.root),
					prompts,
					queries,
				},
				null,
				2,
			),
		);
	}, 60_000);

	it("bounds server shutdown when its runner is SIGSTOPped", async () => {
		const harness = await ProcessHarness.start();
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Stopped runner shutdown");
		await browser.send(sessionId, "before-runner-stop");
		await settled(harness, sessionId, 1);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		const server = harness.generations.at(-1);
		if (runner?.kind !== "runner-started" || !server)
			throw new Error("Missing runner/server proof");
		const boundMs = 15_000;
		const started = performance.now();
		expect(harness.signalOwnedRunner(runner.pid, "SIGSTOP")).toBe(true);
		try {
			await browser.shutdown();
			await vi.waitFor(
				() => {
					expect(server.exitCode).toBe(0);
					expect(() => process.kill(server.pid, 0)).toThrow();
					expect(() => process.kill(runner.pid, 0)).toThrow();
				},
				{ timeout: boundMs },
			);
			expect(performance.now() - started).toBeLessThan(boundMs);
			expect(existsSync(runner.socketPath)).toBe(false);
		} finally {
			mkdirSync("test-results/process-harness", { recursive: true });
			writeFileSync(
				"test-results/process-harness/85kb-8-stopped-runner-shutdown.json",
				JSON.stringify(
					{ runner, server, boundMs, elapsedMs: performance.now() - started },
					null,
					2,
				),
			);
			// A failing regression must not leave a stopped child behind.
			try {
				harness.signalOwnedRunner(runner.pid, "SIGKILL");
			} catch {
				// Successful shutdown already reaped the child.
			}
		}
	}, 45_000);

	it("respawns a runner killed between turns and completes the next send", async () => {
		const harness = await ProcessHarness.start();
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Runner respawn proof");
		await browser.send(sessionId, "before-runner-exit");
		await settled(harness, sessionId, 1);
		const first = harness.marks.find((mark) => mark.kind === "runner-started");
		if (first?.kind !== "runner-started")
			throw new Error("Missing runner proof");
		expect(harness.signalOwnedRunner(first.pid, "SIGKILL")).toBe(true);
		await vi.waitFor(
			() => {
				expect(() => process.kill(first.pid, 0)).toThrow();
				// The daemon removes the socket after observing the child exit.
				expect(existsSync(first.socketPath)).toBe(false);
			},
			{ timeout: 5000 },
		);
		try {
			const result = await browser.send(sessionId, "after-runner-exit");
			expect(result.chunks.join("")).toBe(
				responseChunks("after-runner-exit").join(""),
			);
			await settled(harness, sessionId, 2);
			const runners = harness.marks.filter(
				(mark) => mark.kind === "runner-started",
			);
			expect(runners).toHaveLength(2);
			const second = runners.at(-1);
			if (second?.kind !== "runner-started")
				throw new Error("Missing replacement runner proof");
			expect(second.pid).not.toBe(first.pid);
			expect(existsSync(first.socketPath)).toBe(false);
			expect(
				harness.marks.filter((mark) => mark.kind === "query").at(-1),
			).toMatchObject({ pid: second.pid });
		} finally {
			mkdirSync("test-results/process-harness", { recursive: true });
			writeFileSync(
				"test-results/process-harness/85kb-8-runner-respawn.json",
				JSON.stringify(
					{
						runners: harness.marks.filter(
							(mark) => mark.kind === "runner-started",
						),
						...persisted(harness, sessionId),
					},
					null,
					2,
				),
			);
		}
	}, 45_000);

	it.each([
		"turn",
		"prewarm",
	] as const)("terminates the runner and removes its socket when a session is deleted after %s", async (activity) => {
		const harness = await ProcessHarness.start();
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Runner deletion proof");
		if (activity === "turn") {
			await browser.send(sessionId, "before-session-delete");
			await settled(harness, sessionId, 1);
		} else {
			await browser.preWarmSession(sessionId);
			await vi.waitFor(() =>
				expect(
					harness.marks.some((mark) => mark.kind === "runner-started"),
				).toBe(true),
			);
		}
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing runner proof");
		const started = performance.now();
		try {
			await browser.deleteSession(sessionId);
			await vi.waitFor(
				() => expect(() => process.kill(runner.pid, 0)).toThrow(),
				{ timeout: 5000 },
			);
			expect(existsSync(runner.socketPath)).toBe(false);
			// A Gone runner settles and its retirement row is removed (6.5, 6.6).
			await vi.waitFor(() => {
				const db = new Database(harness.daemonStorePath(), { readonly: true });
				try {
					expect(
						db
							.prepare(
								"SELECT runner_id FROM claude_runner_cursors WHERE session_id = ?",
							)
							.all(sessionId),
					).toEqual([]);
				} finally {
					db.close();
				}
			});
			expect(harness.generations.at(-1)?.exitCode).toBeUndefined();
		} finally {
			mkdirSync("test-results/process-harness", { recursive: true });
			writeFileSync(
				`test-results/process-harness/82tn-10-1-runner-deletion-${activity}.json`,
				JSON.stringify(
					{
						runner,
						elapsedMs: performance.now() - started,
						...persisted(harness, sessionId),
					},
					null,
					2,
				),
			);
		}
	}, 45_000);

	it("queues a send during a wake-up turn and answers after it ends", async () => {
		const harness = await ProcessHarness.start({ restartProof: true });
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Wake-up queue");
		const inputId = randomUUID();
		const text = "queued-during-wake-up";
		const report: Record<string, unknown> = {
			bead: "conduit-test-s7zo",
			sessionId,
			inputId,
			assertionsPassed: false,
		};
		const inbox = () => {
			const db = new Database(harness.daemonStorePath(), { readonly: true });
			try {
				return {
					runs: db
						.prepare(
							"SELECT status FROM provider_runs WHERE session_id = ? ORDER BY requested_at, rowid",
						)
						.all(sessionId),
					input: db
						.prepare("SELECT state FROM pending_inputs WHERE input_id = ?")
						.get(inputId),
				};
			} finally {
				db.close();
			}
		};
		try {
			await browser.send(sessionId, "notification-parent-turn");
			await settled(harness, sessionId, 1);
			writeFileSync(
				join(harness.root, "release-notification-parent"),
				"release",
			);
			await vi.waitFor(async () => {
				expect(
					(await browser.history(sessionId)).some(
						(message) => message.text === "Notification parent message.",
					),
				).toBe(true);
			});
			report["wakeUp"] = inbox();
			expect(inbox().runs).toEqual([{ status: "completed" }]);
			expect(
				await Effect.runPromise(
					browser.rpc["input.submit"]({
						sessionId,
						originId: browser.originId,
						inputId,
						text,
						delivery: "queue",
					}),
				),
			).toMatchObject({ ok: true });
			report["queued"] = inbox();
			expect(inbox()).toEqual({
				runs: [{ status: "completed" }],
				input: { state: "queued" },
			});
			await vi.waitFor(() =>
				expect(browser.frames.map(({ message }) => message)).toContainEqual(
					expect.objectContaining({
						type: "session_detail",
						sessionId,
						_tag: "upsert",
						item: {
							_tag: "pendingInput",
							input: expect.objectContaining({
								inputId,
								state: "queued",
								request: expect.objectContaining({ text }),
							}),
						},
					}),
				),
			);
			report["queuedBrowserFrames"] = browser.frames
				.map(({ message }) => message)
				.filter(
					(frame) =>
						frame["type"] === "session_detail" && frame["_tag"] === "upsert",
				);
			expect(
				(await browser.history(sessionId)).filter(
					(message) => message.text === text,
				),
			).toEqual([]);
			writeFileSync(
				join(harness.root, "release-notification-result"),
				"release",
			);
			await vi.waitFor(
				async () => {
					const transcript = await browser.history(sessionId);
					expect(
						transcript.filter((message) => message.text === text),
					).toHaveLength(1);
					expect(
						transcript.filter(
							(message) => message.text === responseChunks(text).join(""),
						),
					).toHaveLength(1);
				},
				{ timeout: 10_000 },
			);
			await settled(harness, sessionId, 2);
			expect(inbox()).toEqual({
				runs: [{ status: "completed" }, { status: "completed" }],
				input: { state: "removed" },
			});
			report["answered"] = {
				...inbox(),
				transcript: await browser.history(sessionId),
				persisted: persisted(harness, sessionId),
			};
			report["assertionsPassed"] = true;
		} finally {
			mkdirSync("test-results/process-harness", { recursive: true });
			writeFileSync(
				"test-results/process-harness/s7zo-wake-up-inbox.json",
				JSON.stringify(report, null, 2),
			);
		}
	}, 45_000);

	it.each([
		"interrupt",
		"interrupt-before-snapshot",
	] as const)("stops notification activity without reopening its completed turn on %s", async (action) => {
		const harness = await ProcessHarness.start({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			restartProof: true,
		});
		harnesses.push(harness);
		const browser = await harness.connect();
		await browser.setAutoSettle(null);
		const sessionId = await browser.createSession("Notification interrupt");
		const prompt =
			action === "interrupt-before-snapshot"
				? "notification-parent-turn-before-snapshot"
				: "notification-parent-turn";
		expect((await browser.send(sessionId, prompt)).chunks.join("")).toBe(
			responseChunks(prompt).join(""),
		);
		await settled(harness, sessionId, 1);
		const runner = harness.marks.find(
			(mark) => mark.kind === "runner-started" && mark.sessionId === sessionId,
		);
		if (runner?.kind !== "runner-started")
			throw new Error("Missing notification runner proof");
		writeFileSync(join(harness.root, "release-notification-parent"), "release");
		await vi.waitFor(() => {
			const state = persisted(harness, sessionId);
			// 4d3d157b keeps wake-up activity busy without reopening its ended run.
			expect(state.session.status).toBe("busy");
			expect(state.turns).toMatchObject([{ state: "completed" }]);
			expect(
				state.events.some(
					(event) =>
						event.type === "text.delta" &&
						typeof event.data === "object" &&
						event.data !== null &&
						"text" in event.data &&
						event.data.text === "Notification parent message.",
				),
			).toBe(true);
		});
		const held = persisted(harness, sessionId);
		const notification = held.events.find(
			(event) =>
				event.type === "text.delta" &&
				typeof event.data === "object" &&
				event.data !== null &&
				"text" in event.data &&
				event.data.text === "Notification parent message.",
		);
		if (
			!notification ||
			typeof notification.data !== "object" ||
			notification.data === null ||
			!("messageId" in notification.data)
		)
			throw new Error("Missing notification message");
		const notificationMessageId = notification.data.messageId;
		const heldPhase =
			action === "interrupt-before-snapshot" ? "stream-held" : "held";
		await vi.waitFor(() =>
			expect(
				sdkProof(harness).some(
					(mark) =>
						mark.kind === "notification-turn" &&
						mark.phase === heldPhase &&
						mark.messageId === notificationMessageId,
				),
			).toBe(true),
		);
		const activity = sdkProof(harness).find(
			(mark) =>
				mark.kind === "notification-turn" &&
				mark.phase === heldPhase &&
				mark.messageId === notificationMessageId,
		);
		if (activity?.kind !== "notification-turn")
			throw new Error("Missing held notification proof");
		expect(
			sdkProof(harness).some(
				(mark) =>
					mark.kind === "query-closed" && mark.queryId === activity.queryId,
			),
		).toBe(false);
		if (action === "interrupt-before-snapshot") {
			expect(activity.snapshotUuid).toEqual(expect.any(String));
			expect(activity.snapshotUuid).not.toBe(activity.messageId);
			expect(notificationMessageId).toBe(activity.messageId);
			expect(
				sdkProof(harness).filter(
					(mark) =>
						mark.kind === "notification-turn" && mark.phase === "snapshot",
				),
			).toEqual([]);
			expect(
				existsSync(join(harness.root, "release-notification-snapshot")),
			).toBe(false);
		}
		expect(held.commands).toEqual([
			{ command_id: expect.any(String), status: "completed" },
		]);
		const cancelCommandIds = [randomUUID(), randomUUID()];
		try {
			expect(new Set(cancelCommandIds).size).toBe(2);
			await Promise.all(
				cancelCommandIds.map((commandId) =>
					Effect.runPromise(
						browser.rpc.CancelSession({
							sessionId,
							commandId,
						}),
					),
				),
			);
			await vi.waitFor(
				() => {
					const state = persisted(harness, sessionId);
					expect(state.session.status).toBe("idle");
					expect(
						state.events
							.slice(held.events.length)
							.filter((event) => event.type === "session.status"),
					).toEqual([
						expect.objectContaining({
							data: { sessionId, status: "idle" },
							metadata: notification.metadata,
						}),
					]);
					expect(
						sdkProof(harness).filter(
							(mark) =>
								mark.kind === "query-closed" &&
								mark.queryId === activity.queryId,
						),
					).toHaveLength(1);
					expect(state.turns).toMatchObject([{ state: "completed" }]);
					expect(state.turns[0]?.assistant_message_id).toBe(
						held.turns[0]?.assistant_message_id,
					);
					expect(state.commands).toEqual(held.commands);
					expect(
						state.events.filter((event) => event.type === "turn.interrupted"),
					).toEqual([]);
					expect(
						state.events.filter((event) => event.type === "turn.completed"),
					).toHaveLength(1);
					expect(
						state.events.filter((event) => event.type === "turn.error"),
					).toEqual([]);
				},
				{ timeout: 10_000 },
			);
			// Repeated browser cancellation cannot interrupt the completed first
			// turn or add another terminal event after notification cleanup.
			await Effect.runPromise(
				browser.rpc.CancelSession({
					sessionId,
					commandId: randomUUID(),
				}),
			);
			expect(
				persisted(harness, sessionId).events.filter(
					(event) => event.type === "turn.interrupted",
				),
			).toHaveLength(0);
			const terminal = persisted(harness, sessionId);
			await harness.kill();
			await harness.restart();
			await harness.connect(sessionId);
			expect(persisted(harness, sessionId)).toEqual(terminal);
		} finally {
			mkdirSync("test-results/process-harness", { recursive: true });
			writeFileSync(
				`test-results/process-harness/nzjt-notification-${action}.json`,
				JSON.stringify(
					{
						action,
						cancelCommandIds,
						runner,
						held: normalize(held, harness.root),
						terminal: normalize(persisted(harness, sessionId), harness.root),
						process: harness.proof(),
						sdk: sdkProof(harness),
					},
					null,
					2,
				),
			);
		}
	}, 40_000);

	it("stops a runner waiting for approval and settles its unowned turn on restart", async () => {
		const harness = await ProcessHarness.start();
		harnesses.push(harness);
		const browser = await harness.connect();
		const sessionId = await browser.createSession("Shutdown proof");
		const pending = browser
			.send(sessionId, "approval-shutdown")
			.catch(() => undefined);
		await browser.waitFor(
			(message) => message["type"] === "permission_pending",
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing runner proof");
		await browser.shutdown();
		await harness.waitForExit();
		await pending;
		await vi.waitFor(
			() => expect(() => process.kill(runner.pid, 0)).toThrow(),
			{ timeout: 5000 },
		);
		expect(existsSync(`${runner.socketPath}.json`)).toBe(false);
		// The stopped server cannot acknowledge shutdown output. With the runner
		// gone, the next startup settles this turn through the ownership check.
		await harness.restart();
		const after = await harness.connect(sessionId);
		await vi
			.waitFor(
				() => {
					const { session, events, commands } = persisted(harness, sessionId);
					expect(commands.map((command) => command.status)).toEqual(["failed"]);
					expect(
						events.filter(
							(event) =>
								event.type === "turn.error" ||
								event.type === "turn.interrupted",
						),
					).toHaveLength(1);
					// Conduit appends no idle status of its own (5dwwx.37): the session
					// reads idle once the Run Ledger ends its Run.
					expect(session.status).toBe("idle");
				},
				{ timeout: 15_000 },
			)
			.finally(() => {
				mkdirSync("test-results/process-harness", { recursive: true });
				writeFileSync(
					"test-results/process-harness/85kb-8-shutdown-events.json",
					JSON.stringify(persisted(harness, sessionId), null, 2),
				);
			});
		const result = await after.send(sessionId, "after-explicit-approval-stop");
		expect(result.chunks.join("")).toBe(
			responseChunks("after-explicit-approval-stop").join(""),
		);
	}, 60_000);
});
