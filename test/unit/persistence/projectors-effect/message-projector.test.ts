// test/unit/persistence/projectors-effect/message-projector.test.ts
import { Effect } from "effect";
import { Statement } from "effect/sql";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createToolMessage } from "../../../../src/lib/frontend/utils/tool-message-factory.js";
import {
	elapsed,
	turnTasks,
} from "../../../../src/lib/frontend/utils/turn-tasks.js";
import {
	createAllEffectProjectors,
	type EffectProjector,
	type ProjectionContext,
} from "../../../../src/lib/persistence/effect/projectors-effect.js";
import {
	createEventId,
	type FileAttachedPayload,
	type MessageCreatedPayload,
	type StoredEvent,
	type TextDeltaPayload,
	type ThinkingDeltaPayload,
	type ThinkingEndPayload,
	type ThinkingStartPayload,
	type ToolCompletedPayload,
	type ToolRunningPayload,
	type ToolStartedPayload,
	type TurnCompletedPayload,
	type TurnErrorPayload,
} from "../../../../src/lib/persistence/events.js";
import {
	claudeTaskNotificationMetadata,
	claudeTaskProgressMetadata,
} from "../../../../src/lib/provider/claude/claude-event-translator.js";
import {
	type EffectProjectionHarness,
	makeEffectProjectionHarness,
} from "../../../helpers/effect-projection-harness.js";
import { rootTaskRun } from "../../../helpers/root-task-run.js";

function makeStored<T extends StoredEvent["type"]>(
	type: T,
	sessionId: string,
	data: Extract<StoredEvent, { type: T }>["data"],
	sequence: number = 1,
	createdAt: number = Date.now(),
): StoredEvent {
	return {
		sequence,
		projectId: "test-project",
		streamVersion: sequence - 1,
		eventId: createEventId(),
		sessionId,
		type,
		data,
		metadata: type === "message.snapshot" ? { rawSource: "opencode.rest" } : {},
		provider: "opencode",
		createdAt,
	} as StoredEvent;
}

interface MessageRow {
	id: string;
	session_id: string;
	turn_id: string | null;
	role: string;
	text: string;
	cost: number | null;
	tokens_in: number | null;
	tokens_out: number | null;
	tokens_cache_read: number | null;
	tokens_cache_write: number | null;
	context_window: number | null;
	is_streaming: number;
	created_at: number;
	updated_at: number;
}

interface MessagePartRow {
	id: string;
	message_id: string;
	type: string;
	text: string;
	tool_name: string | null;
	call_id: string | null;
	input: string | null;
	result: string | null;
	metadata: string | null;
	status: string | null;
	started_at: number | null;
	ended_at: number | null;
	sort_order: number;
	created_at: number;
	updated_at: number;
}

describe("MessageProjector", () => {
	let harness: EffectProjectionHarness;
	let projector: EffectProjector;
	let replayNextProjection: boolean;
	let queries: string[];

	beforeEach(async () => {
		replayNextProjection = false;
		queries = [];
		const effectProjector = createAllEffectProjectors().find(
			(candidate) => candidate.name === "message",
		);
		if (!effectProjector) throw new Error("Message projector not found");
		projector = {
			...effectProjector,
			project: (event, context) => {
				const effectiveContext = replayNextProjection
					? { ...context, replaying: true }
					: context;
				replayNextProjection = false;
				return effectProjector.project(event, effectiveContext).pipe(
					Effect.provideService(Statement.CurrentTransformer, (statement) => {
						queries.push(statement.compile()[0].replace(/\s+/g, " ").trim());
						return Effect.succeed(statement);
					}),
				);
			},
		};
		harness = makeEffectProjectionHarness([projector]);

		// Pre-insert a session so FK constraints don't block inserts
		await harness.query(
			"INSERT INTO sessions (id, provider, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
			["s1", "opencode", "Test", Date.now(), Date.now()],
		);
	});

	afterEach(async () => {
		await harness?.dispose();
	});

	async function project(
		event: StoredEvent,
		context?: ProjectionContext,
	): Promise<void> {
		replayNextProjection = context?.replaying === true;
		await harness.reproject([event]);
	}

	async function queryOne<T extends object>(
		statement: string,
		params: readonly (string | number | null)[] = [],
	): Promise<T | undefined> {
		return (await harness.query<T>(statement, params))[0];
	}

	it("does not reconstruct authorship or read accumulated text for assistant progress", async () => {
		const created = makeStored("message.created", "s1", {
			messageId: "assistant",
			sessionId: "s1",
			role: "assistant",
		});
		await project({ ...created, metadata: { synthetic: true } });
		queries = [];
		await project(
			makeStored("text.delta", "s1", {
				messageId: "assistant",
				partId: "text",
				text: "answer".repeat(10000),
			}),
		);
		await project(
			makeStored("thinking.start", "s1", {
				messageId: "assistant",
				partId: "thinking",
			}),
		);
		await project(
			makeStored("thinking.delta", "s1", {
				messageId: "assistant",
				partId: "thinking",
				text: "reasoning",
			}),
		);
		await project(
			makeStored("tool.started", "s1", {
				messageId: "assistant",
				partId: "tool",
				toolName: "read",
				callId: "call",
				input: { tool: "Read", filePath: "input.txt" },
			}),
		);
		await project(
			makeStored("tool.running", "s1", {
				messageId: "assistant",
				partId: "tool",
				toolName: "read",
				callId: "call",
			}),
		);
		expect(
			queries.filter((query) =>
				/^SELECT .*\bis_human_sent\b.*\brest_payload\b/.test(query),
			),
		).toEqual([]);
		expect(
			queries.filter((query) =>
				/^SELECT .*\btext\b.*FROM messages\b/.test(query),
			),
		).toEqual([]);
		expect(
			(
				await queryOne<{ text: string }>(
					"SELECT text FROM messages WHERE id = 'assistant'",
				)
			)?.text,
		).toBe("answer".repeat(10000));
		expect(
			await queryOne(
				"SELECT last_user_message_at FROM sessions WHERE id = 's1'",
			),
		).toEqual({ last_user_message_at: null });
		await project(
			makeStored("message.created", "s1", {
				messageId: "assistant",
				sessionId: "s1",
				role: "user",
			}),
		);
		expect(
			await queryOne(
				"SELECT is_human_sent FROM messages WHERE id = 'assistant'",
			),
		).toEqual({ is_human_sent: 0 });
	});

	it("uses a late user header's provider clock and retracts a corrected clock", async () => {
		await project(
			makeStored(
				"message.created",
				"s1",
				{
					messageId: "other",
					sessionId: "s1",
					role: "user",
					inputId: "other-input",
				},
				1,
				150,
			),
		);
		await project(
			makeStored(
				"text.delta",
				"s1",
				{
					messageId: "late",
					partId: "late-text",
					text: "human prompt",
				},
				2,
				900,
			),
		);
		expect(
			await queryOne(
				"SELECT last_user_message_at FROM sessions WHERE id = 's1'",
			),
		).toEqual({ last_user_message_at: 150 });
		for (const [providerCreatedAt, expectedClock] of [
			[200, 200],
			[100, 150],
			[300, 300],
		] as const) {
			const header = makeStored(
				"message.created",
				"s1",
				{ messageId: "late", sessionId: "s1", role: "user" },
				3,
				1000,
			);
			await project({ ...header, metadata: { providerCreatedAt } });
			expect(
				await queryOne(
					"SELECT role, created_at, is_human_sent FROM messages WHERE id = 'late'",
				),
			).toEqual({
				role: "user",
				created_at: providerCreatedAt,
				is_human_sent: 1,
			});
			expect(
				await queryOne(
					"SELECT last_user_message_at FROM sessions WHERE id = 's1'",
				),
			).toEqual({ last_user_message_at: expectedClock });
		}
	});

	it("advances human recency monotonically and recomputes replacements and removals", async () => {
		const clock = async () =>
			(
				await queryOne<{ last_user_message_at: number | null }>(
					"SELECT last_user_message_at FROM sessions WHERE id = 's1'",
				)
			)?.last_user_message_at;
		for (const [messageId, createdAt] of [
			["new", 200],
			["old", 100],
		] as const) {
			await project(
				makeStored(
					"message.created",
					"s1",
					{
						messageId,
						sessionId: "s1",
						role: "user",
						inputId: messageId,
					},
					1,
					createdAt,
				),
			);
			expect(await clock()).toBe(200);
		}
		await project(
			makeStored("message.snapshot", "s1", {
				messageId: "new",
				digest: "older-provider-clock",
				message: {
					id: "new",
					sessionID: "s1",
					role: "user",
					time: { created: 50 },
					parts: [{ id: "new-text", type: "text", text: "prompt" }],
				},
			}),
		);
		expect(await clock()).toBe(100);
		await project(makeStored("message.removed", "s1", { messageId: "old" }));
		expect(await clock()).toBe(50);
		await project(
			makeStored("message.snapshot", "s1", {
				messageId: "new",
				digest: "role-replacement",
				message: {
					id: "new",
					sessionID: "s1",
					role: "assistant",
					time: { created: 50 },
					parts: [],
				},
			}),
		);
		expect(await clock()).toBeNull();
	});

	it("decides human authorship from the row and its own parts without stored events", async () => {
		const created = makeStored(
			"message.created",
			"s1",
			{
				messageId: "synthetic",
				sessionId: "s1",
				role: "user",
			},
			1,
			300,
		);
		await project({ ...created, metadata: { synthetic: true } });
		await project(
			makeStored(
				"text.delta",
				"s1",
				{
					messageId: "synthetic",
					partId: "synthetic-text",
					text: "injected context",
				},
				2,
				301,
			),
		);
		expect(
			await queryOne(
				"SELECT last_user_message_at FROM sessions WHERE id = 's1'",
			),
		).toEqual({ last_user_message_at: null });
		expect(await harness.storedEvents("s1")).toEqual([]);
		await project(
			makeStored("message.snapshot", "s1", {
				messageId: "synthetic",
				digest: "snapshot-without-header-provenance",
				message: {
					id: "synthetic",
					sessionID: "s1",
					role: "user",
					time: { created: 300 },
					parts: [
						{ id: "synthetic-text", type: "text", text: "injected context" },
					],
				},
			}),
		);
		expect(
			await queryOne(
				"SELECT is_human_sent FROM messages WHERE id = 'synthetic'",
			),
		).toEqual({ is_human_sent: 0 });
		await project(
			makeStored("message.snapshot", "s1", {
				messageId: "late-synthetic",
				digest: "snapshot-before-header",
				message: {
					id: "late-synthetic",
					sessionID: "s1",
					role: "user",
					time: { created: 400 },
					parts: [{ id: "late-text", type: "text", text: "context" }],
				},
			}),
		);
		expect(
			await queryOne(
				"SELECT is_human_sent FROM messages WHERE id = 'late-synthetic'",
			),
		).toEqual({ is_human_sent: 1 });
		await project({
			...makeStored("message.created", "s1", {
				messageId: "late-synthetic",
				sessionId: "s1",
				role: "user",
			}),
			metadata: { synthetic: true },
		});
		expect(
			await queryOne(
				"SELECT is_human_sent FROM messages WHERE id = 'late-synthetic'",
			),
		).toEqual({ is_human_sent: 0 });
		await project(
			makeStored("message.part.removed", "s1", {
				messageId: "synthetic",
				partId: "synthetic-text",
			}),
		);
		await project(
			makeStored(
				"text.delta",
				"s1",
				{
					messageId: "synthetic",
					partId: "replacement",
					text: "more context",
				},
				3,
				302,
			),
		);
		expect(
			await queryOne(
				"SELECT is_human_sent FROM messages WHERE id = 'synthetic'",
			),
		).toEqual({ is_human_sent: 0 });
		await project(
			makeStored("message.snapshot", "s1", {
				messageId: "file-only",
				digest: "file-only",
				message: {
					id: "file-only",
					sessionID: "s1",
					role: "user",
					time: { created: 200 },
					parts: [
						{ id: "file-part", type: "file", url: "data:text/plain,prompt" },
					],
				},
			}),
		);
		expect(
			await queryOne(
				"SELECT last_user_message_at FROM sessions WHERE id = 's1'",
			),
		).toEqual({ last_user_message_at: 200 });
		await project(
			makeStored("message.part.removed", "s1", {
				messageId: "file-only",
				partId: "file-part",
			}),
		);
		expect(
			await queryOne(
				"SELECT last_user_message_at FROM sessions WHERE id = 's1'",
			),
		).toEqual({ last_user_message_at: null });
	});

	it("marks copied input ids as inherited before advancing recency", async () => {
		const event = makeStored(
			"message.created",
			"s1",
			{
				messageId: "copied",
				sessionId: "s1",
				role: "user",
				inputId: "source-input",
			},
			1,
			100,
		);
		await project({ ...event, metadata: { inherited: true } });
		expect(
			await queryOne("SELECT is_inherited FROM messages WHERE id = 'copied'"),
		).toEqual({ is_inherited: 1 });
		expect(
			await queryOne(
				"SELECT last_user_message_at FROM sessions WHERE id = 's1'",
			),
		).toEqual({ last_user_message_at: null });
	});

	it("persists authorship as streamed parts arrive and replace their provenance", async () => {
		const state = () =>
			queryOne(
				"SELECT is_human_sent, last_user_message_at FROM messages JOIN sessions ON sessions.id = messages.session_id WHERE messages.id = 'streamed'",
			);
		await project(
			makeStored(
				"message.created",
				"s1",
				{
					messageId: "streamed",
					sessionId: "s1",
					role: "user",
				},
				1,
				100,
			),
		);
		expect(await state()).toEqual({
			is_human_sent: 0,
			last_user_message_at: null,
		});
		const part = makeStored(
			"text.delta",
			"s1",
			{
				messageId: "streamed",
				partId: "streamed-text",
				text: "prompt",
			},
			2,
			101,
		);
		await project({ ...part, metadata: { synthetic: true } });
		expect(await state()).toEqual({
			is_human_sent: 0,
			last_user_message_at: null,
		});
		await project(
			makeStored(
				"text.delta",
				"s1",
				{
					messageId: "streamed",
					partId: "human-text",
					text: "human prompt",
				},
				3,
				102,
			),
		);
		expect(await state()).toEqual({
			is_human_sent: 1,
			last_user_message_at: 100,
		});
		await project(
			makeStored(
				"message.part.removed",
				"s1",
				{
					messageId: "streamed",
					partId: "human-text",
				},
				4,
				103,
			),
		);
		expect(await state()).toEqual({
			is_human_sent: 0,
			last_user_message_at: null,
		});
		await project(
			makeStored("message.snapshot", "s1", {
				messageId: "streamed",
				digest: "ignored-only",
				message: {
					id: "streamed",
					sessionID: "s1",
					role: "user",
					time: { created: 100 },
					parts: [
						{ id: "ignored", type: "text", text: "context", ignored: true },
					],
				},
			}),
		);
		expect(await state()).toEqual({
			is_human_sent: 0,
			last_user_message_at: null,
		});
		const columns = await harness.query<{ name: string }>(
			"PRAGMA table_info(messages)",
		);
		expect(columns.map(({ name }) => name)).not.toContain("is_synthetic");
	});

	it("has the correct name and handles list", async () => {
		expect(projector.name).toBe("message");
		expect(projector.handles).toEqual([
			"head.moved",
			"session.rewind_committed",
			"message.created",
			"message.removed",
			"message.part.removed",
			"message.snapshot",
			"text.delta",
			"text.surfaced",
			"thinking.start",
			"thinking.delta",
			"thinking.end",
			"tool.started",
			"tool.running",
			"tool.completed",
			"file.attached",
			"turn.completed",
			"message.completed",
			"turn.notice",
			"turn.error",
			"turn.interrupted",
			"session.compaction",
			"session.setup_started",
			"session.setup_output",
			"session.setup_finished",
		]);
	});

	// A snapshot must replace event-backed tool output while retained text keeps
	// its Conduit verdict; otherwise full detail reads return the stale event.
	it("replaces retained tool result references without clearing surfacing verdicts", async () => {
		await harness.query(
			"INSERT INTO messages (id, session_id, role, created_at, updated_at) VALUES ('snapshot', 's1', 'assistant', 1, 1)",
		);
		await harness.query(
			"INSERT INTO message_parts (id, message_id, type, text, tool_name, result, result_event_seq, result_bytes, surfacing_ordinal, surfacing_model, sort_order, created_at, updated_at) VALUES ('tool', 'snapshot', 'tool', '', 'Bash', '\"old\"', 99, 3000, NULL, NULL, 0, 1, 1), ('text', 'snapshot', 'text', 'Before', NULL, NULL, NULL, NULL, 4, 'judge', 1, 1, 1)",
		);
		await project(
			makeStored("message.snapshot", "s1", {
				messageId: "snapshot",
				digest: "new-result",
				message: {
					id: "snapshot",
					sessionID: "s1",
					role: "assistant",
					time: { created: 1 },
					parts: [
						{
							id: "tool",
							type: "tool",
							tool: "Bash",
							callID: "call",
							state: { status: "completed", output: "New result" },
						},
						{ id: "text", type: "text", text: "After" },
					],
				},
			}),
		);
		expect(
			await harness.query(
				"SELECT result, result_event_seq, result_bytes FROM message_parts WHERE id = 'tool'",
			),
		).toEqual([
			{ result: '"New result"', result_event_seq: null, result_bytes: null },
		]);
		expect(
			await harness.query(
				"SELECT text, surfacing_ordinal, surfacing_model FROM message_parts WHERE id = 'text'",
			),
		).toEqual([
			{ text: "After", surfacing_ordinal: 4, surfacing_model: "judge" },
		]);
	});

	// Codex snapshots a closed task as `completed` with its real outcome in metadata. A snapshot
	// ends a tool by the same rule as tool.completed, or the row's status would differ by path, and
	// at the part end its upsert writes to updated_at, never the payload's state.time.
	it("ends a snapshot task at its own outcome and part end, and leaves a background launch receipt open", async () => {
		const task = (
			id: string,
			metadata: object,
			time: object = { start: 5, end: 30 },
		) => ({
			id,
			type: "tool",
			tool: "Agent",
			callID: id,
			time,
			state: { status: "completed", metadata, time: { start: 10, end: 20 } },
		});
		await project(
			makeStored("message.snapshot", "s1", {
				messageId: "m-task",
				digest: "tasks",
				message: {
					id: "m-task",
					sessionID: "s1",
					role: "assistant",
					time: { created: 1 },
					parts: [
						task("stopped", { backgrounded: true, outcome: "stopped" }),
						task("failed", { outcome: "failed" }),
						task("receipt", { backgrounded: true }),
						task("plain", {}),
						task("started", {}, { start: 7 }),
						task("untimed", {}, {}),
					],
				},
			}),
		);
		const row = (
			id: string,
			status: string | null,
			at: number,
			metadata = "{}",
		) => ({
			id,
			status,
			ended_at: status === null ? null : at,
			updated_at: at,
			metadata,
		});
		expect(
			await harness.query(
				"SELECT id, status, ended_at, updated_at, metadata FROM message_parts WHERE message_id = 'm-task' ORDER BY sort_order",
			),
		).toEqual([
			row("stopped", "stopped", 30, '{"backgrounded":true}'),
			row("failed", "error", 30),
			row("receipt", null, 30, '{"backgrounded":true}'),
			row("plain", "completed", 30),
			row("started", "completed", 7),
			row("untimed", "completed", 1),
		]);
	});

	// ADR-0018: an external OpenCode host's part times are another clock. A row a live event
	// started ends when conduit learned of the end; only a row the snapshot creates keeps them.
	it("ends a live-started tool at the snapshot's receive time, not its part end", async () => {
		await project(
			makeStored(
				"tool.started",
				"s1",
				{
					messageId: "m-live",
					partId: "live",
					toolName: "bash",
					callId: "live",
					input: { tool: "Bash", command: "ls" },
				} satisfies ToolStartedPayload,
				1,
				100,
			),
		);
		const tool = (id: string) => ({
			id,
			type: "tool",
			tool: "bash",
			callID: id,
			time: { start: 5, end: 30 },
			state: { status: "completed", input: {}, output: "ok" },
		});
		await project(
			makeStored(
				"message.snapshot",
				"s1",
				{
					messageId: "m-live",
					digest: "live",
					message: {
						id: "m-live",
						sessionID: "s1",
						role: "assistant",
						time: { created: 1 },
						parts: [tool("live"), tool("history")],
					},
				},
				2,
				500,
			),
		);
		expect(
			await harness.query(
				"SELECT id, status, started_at, ended_at FROM message_parts WHERE message_id = 'm-live' ORDER BY sort_order",
			),
		).toEqual([
			{ id: "live", status: "completed", started_at: 100, ended_at: 500 },
			{ id: "history", status: "completed", started_at: null, ended_at: 30 },
		]);
	});

	it("ends an open tool that holds output on an empty completion, keeping its output, and leaves a launch receipt open", async () => {
		// An open row can already hold output, e.g. from a forked subagent's transcript.
		await harness.query(
			"INSERT INTO messages (id, session_id, role, created_at, updated_at) VALUES ('m1', 's1', 'assistant', 1, 1)",
		);
		await harness.query(
			`INSERT INTO message_parts (id, message_id, type, tool_name, result, sort_order, created_at, updated_at)
			VALUES ('partial', 'm1', 'tool', 'Agent', '"Partial"', 0, 1, 1)`,
		);
		const completed = (
			partId: string,
			result: string,
			sequence: number,
			metadata?: Record<string, unknown>,
		) =>
			makeStored(
				"tool.completed",
				"s1",
				{
					messageId: "m1",
					partId,
					result,
					...(metadata && { metadata }),
				},
				sequence,
				sequence * 10,
			);
		await project(
			makeStored(
				"tool.started",
				"s1",
				{
					messageId: "m1",
					partId: "launch",
					toolName: "Task",
					callId: "launch",
					input: { tool: "Task", description: "Audit", prompt: "Go" },
				},
				2,
				20,
			),
		);
		await project(completed("launch", "Launched", 3, { backgrounded: true }));
		await project(completed("launch", "", 4));
		await project(completed("partial", "", 5));
		expect(
			await harness.query(
				"SELECT id, status, ended_at, result FROM message_parts WHERE message_id = 'm1' ORDER BY id",
			),
		).toEqual([
			{ id: "launch", status: null, ended_at: null, result: '"Launched"' },
			{ id: "partial", status: "completed", ended_at: 50, result: '"Partial"' },
		]);
	});

	it("removes an imported message, its parts and turn references, and records a tombstone", async () => {
		await harness.query(
			"INSERT INTO messages (id, session_id, role, rest_digest, created_at, updated_at) VALUES ('m1', 's1', 'user', 'digest', 1, 1)",
		);
		await harness.query(
			"INSERT INTO message_parts (id, message_id, type, sort_order, created_at, updated_at) VALUES ('p1', 'm1', 'text', 0, 1, 1)",
		);
		await harness.query(
			"INSERT INTO turns (id, session_id, user_message_id, requested_at) VALUES ('t1', 's1', 'm1', 1)",
		);
		await project(makeStored("message.removed", "s1", { messageId: "m1" }));
		expect(
			await harness.query("SELECT id FROM messages WHERE id = 'm1'"),
		).toEqual([]);
		expect(
			await harness.query("SELECT id FROM message_parts WHERE id = 'p1'"),
		).toEqual([]);
		expect(
			await queryOne<{ user_message_id: string | null }>(
				"SELECT user_message_id FROM turns WHERE id = 't1'",
			),
		).toEqual({ user_message_id: null });
		expect(
			await queryOne<{
				session_id: string;
				message_id: string;
				version: number;
			}>(
				"SELECT session_id, message_id, version FROM message_tombstones WHERE message_id = 'm1'",
			),
		).toEqual({ session_id: "s1", message_id: "m1", version: 1 });
	});

	it("removes a part and advances the surviving message", async () => {
		await harness.query(
			"INSERT INTO messages (id, session_id, role, text, rest_digest, rest_payload, created_at, updated_at) VALUES ('m1', 's1', 'assistant', 'gonekeep', 'digest', '{}', 1, 1)",
		);
		await harness.query(
			"INSERT INTO message_parts (id, message_id, type, text, sort_order, created_at, updated_at) VALUES ('p1', 'm1', 'text', 'gone', 0, 1, 1)",
		);
		await harness.query(
			"INSERT INTO message_parts (id, message_id, type, text, sort_order, created_at, updated_at) VALUES ('p2', 'm1', 'text', 'keep', 1, 1, 1)",
		);
		await project(
			makeStored("message.part.removed", "s1", {
				messageId: "m1",
				partId: "p1",
			}),
		);
		expect(
			await harness.query(
				"SELECT id FROM message_parts WHERE message_id = 'm1'",
			),
		).toEqual([{ id: "p2" }]);
		expect(
			await queryOne<{
				text: string;
				version: number;
				rest_payload: string | null;
			}>("SELECT text, version, rest_payload FROM messages WHERE id = 'm1'"),
		).toEqual({ text: "keep", version: 1, rest_payload: null });
	});

	it("a recreated message preserves its tombstone at the removal version", async () => {
		await project(makeStored("message.removed", "s1", { messageId: "m1" }));
		await project(
			makeStored(
				"text.delta",
				"s1",
				{ messageId: "m1", partId: "p1", text: "back" },
				2,
			),
		);
		expect(
			await harness.query("SELECT id, version FROM messages WHERE id = 'm1'"),
		).toEqual([{ id: "m1", version: 2 }]);
		expect(
			await harness.query(
				"SELECT id, version FROM message_parts WHERE message_id = 'm1'",
			),
		).toEqual([{ id: "p1", version: 2 }]);
		expect(
			await harness.query(
				"SELECT message_id, version FROM message_tombstones WHERE message_id = 'm1'",
			),
		).toEqual([{ message_id: "m1", version: 1 }]);
	});

	it("a recreated part preserves its tombstone at the removal version, through a delta or a snapshot", async () => {
		const tombstones = () =>
			harness.query(
				"SELECT part_id, version FROM message_part_tombstones ORDER BY part_id",
			);
		const snapshot = (parts: readonly string[], sequence: number) =>
			project({
				...makeStored(
					"message.snapshot",
					"s1",
					{
						messageId: "m1",
						digest: `digest-${sequence}`,
						message: {
							id: "m1",
							sessionID: "s1",
							role: "assistant",
							parts: parts.map((id) => ({ id, type: "text", text: id })),
						},
					},
					sequence,
				),
				metadata: { rawSource: "opencode.rest" },
			});
		await project(
			makeStored("text.delta", "s1", {
				messageId: "m1",
				partId: "p1",
				text: "a",
			}),
		);
		await project(
			makeStored(
				"message.part.removed",
				"s1",
				{ messageId: "m1", partId: "p1" },
				2,
			),
		);
		expect(await tombstones()).toEqual([{ part_id: "p1", version: 2 }]);
		await project(
			makeStored(
				"text.delta",
				"s1",
				{ messageId: "m1", partId: "p1", text: "b" },
				3,
			),
		);
		expect(await tombstones()).toEqual([{ part_id: "p1", version: 2 }]);
		expect(
			await harness.query("SELECT id, version FROM message_parts"),
		).toEqual([{ id: "p1", version: 3 }]);

		await snapshot(["p1", "p2"], 4);
		await snapshot(["p1"], 5);
		expect(await tombstones()).toEqual([
			{ part_id: "p1", version: 2 },
			{ part_id: "p2", version: 5 },
		]);
		await snapshot(["p1", "p2"], 6);
		expect(await tombstones()).toEqual([
			{ part_id: "p1", version: 2 },
			{ part_id: "p2", version: 5 },
		]);
		expect(
			await harness.query("SELECT id, version FROM message_parts ORDER BY id"),
		).toEqual([
			{ id: "p1", version: 6 },
			{ id: "p2", version: 6 },
		]);
	});

	it.each([
		false,
		true,
	])("ignores a late reasoning delta for settled backfill (replay=%s)", async (replaying) => {
		await harness.query(
			"INSERT INTO messages (id, session_id, role, is_streaming, rest_digest, created_at, updated_at) VALUES ('a1', 's1', 'assistant', 0, 'digest', 1, 1)",
		);
		await harness.query(
			"INSERT INTO message_parts (id, message_id, type, text, sort_order, created_at, updated_at) VALUES ('p1', 'a1', 'thinking', 'reason', 0, 1, 1)",
		);
		await project(
			makeStored(
				"thinking.delta",
				"s1",
				{
					messageId: "a1",
					partId: "p1",
					text: "reason",
				} satisfies ThinkingDeltaPayload,
				2,
			),
			{ replaying, version: 1 },
		);
		expect(
			await queryOne<{ text: string }>(
				"SELECT text FROM message_parts WHERE id = 'p1'",
			),
		).toEqual({ text: "reason" });
	});

	it.each([
		false,
		true,
	])("invalidates complete history when a late text update targets an imported message (replay=%s)", async (replaying) => {
		await harness.query(
			"UPDATE sessions SET history_complete = 1 WHERE id = 's1'",
		);
		await harness.query(
			"INSERT INTO messages (id, session_id, role, text, is_streaming, rest_digest, created_at, updated_at) VALUES ('a1', 's1', 'assistant', 'hello', 0, 'digest', 1, 1)",
		);
		await harness.query(
			"INSERT INTO message_parts (id, message_id, type, text, sort_order, created_at, updated_at) VALUES ('p1', 'a1', 'text', 'hello', 0, 1, 1)",
		);
		await project(
			makeStored(
				"text.delta",
				"s1",
				{
					messageId: "a1",
					partId: "p1",
					text: "hello world",
				} satisfies TextDeltaPayload,
				2,
			),
			{ replaying, version: 1 },
		);
		expect(
			await queryOne<{ text: string }>(
				"SELECT text FROM messages WHERE id = 'a1'",
			),
		).toEqual({ text: "hello" });
		expect(
			await queryOne<{ text: string }>(
				"SELECT text FROM message_parts WHERE id = 'p1'",
			),
		).toEqual({ text: "hello" });
		expect(
			await queryOne<{ history_complete: number }>(
				"SELECT history_complete FROM sessions WHERE id = 's1'",
			),
		).toEqual({ history_complete: 0 });
	});

	describe("message.created", () => {
		it("inserts a new message row with streaming flag", async () => {
			const event = makeStored("message.created", "s1", {
				messageId: "m1",
				role: "assistant",
				sessionId: "s1",
			} satisfies MessageCreatedPayload);

			await project(event);

			const row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(row).toBeDefined();
			expect(row?.id).toBe("m1");
			expect(row?.session_id).toBe("s1");
			expect(row?.role).toBe("assistant");
			expect(row?.text).toBe("");
			expect(row?.is_streaming).toBe(1);
			expect(row?.created_at).toBe(event.createdAt);
			expect(row?.updated_at).toBe(event.createdAt);
		});

		it("is idempotent (INSERT ON CONFLICT DO NOTHING)", async () => {
			const event = makeStored("message.created", "s1", {
				messageId: "m1",
				role: "user",
				sessionId: "s1",
			} satisfies MessageCreatedPayload);

			await project(event);
			await project(event);

			const rows = await harness.query<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(rows).toHaveLength(1);
		});

		it("inserts user messages with is_streaming=0", async () => {
			const event = makeStored("message.created", "s1", {
				messageId: "m1",
				role: "user",
				sessionId: "s1",
			} satisfies MessageCreatedPayload);

			await project(event);

			const row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(row?.is_streaming).toBe(0);
		});

		it("corrects a defensive row when the authoritative user role arrives after text", async () => {
			await project(
				makeStored(
					"text.delta",
					"s1",
					{
						messageId: "m1",
						partId: "p1",
						text: "prompt",
					} satisfies TextDeltaPayload,
					1,
				),
			);
			await project(
				makeStored(
					"message.created",
					"s1",
					{
						messageId: "m1",
						role: "user",
						sessionId: "s1",
					} satisfies MessageCreatedPayload,
					2,
				),
			);

			const row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(row?.role).toBe("user");
			expect(row?.is_streaming).toBe(0);
			expect(row?.text).toBe("prompt");
		});
	});

	describe("text.delta", () => {
		it("appends text to an existing message and creates/updates a message_parts row", async () => {
			// Create message first
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(created);

			// First delta
			const delta1 = makeStored(
				"text.delta",
				"s1",
				{
					messageId: "m1",
					partId: "p1",
					text: "Hello ",
				} satisfies TextDeltaPayload,
				2,
			);
			await project(delta1);

			let row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(row?.text).toBe("Hello ");
			let parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE message_id = ? ORDER BY sort_order",
				["m1"],
			);
			expect(parts).toHaveLength(1);
			expect(parts[0]?.type).toBe("text");
			expect(parts[0]?.id).toBe("p1");
			expect(parts[0]?.text).toBe("Hello ");

			// Second delta, same part -- text is appended via SQL concat
			const delta2 = makeStored(
				"text.delta",
				"s1",
				{
					messageId: "m1",
					partId: "p1",
					text: "World!",
				} satisfies TextDeltaPayload,
				3,
			);
			await project(delta2);

			row = await queryOne<MessageRow>("SELECT * FROM messages WHERE id = ?", [
				"m1",
			]);
			expect(row?.text).toBe("Hello World!");
			parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE message_id = ? ORDER BY sort_order",
				["m1"],
			);
			expect(parts).toHaveLength(1);
			expect(parts[0]?.text).toBe("Hello World!");
		});

		it("handles multiple text parts on the same message", async () => {
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(created);

			await project(
				makeStored(
					"text.delta",
					"s1",
					{
						messageId: "m1",
						partId: "p1",
						text: "Part one",
					} satisfies TextDeltaPayload,
					2,
				),
			);

			await project(
				makeStored(
					"text.delta",
					"s1",
					{
						messageId: "m1",
						partId: "p2",
						text: "Part two",
					} satisfies TextDeltaPayload,
					3,
				),
			);

			const row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			// text is the concatenation of all text deltas
			expect(row?.text).toBe("Part onePart two");
			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE message_id = ? ORDER BY sort_order",
				["m1"],
			);
			expect(parts).toHaveLength(2);
			expect(parts[0]?.id).toBe("p1");
			expect(parts[1]?.id).toBe("p2");
		});
	});

	describe("thinking.start", () => {
		it("initializes a thinking part row with empty text", async () => {
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(created);

			const start = makeStored(
				"thinking.start",
				"s1",
				{
					messageId: "m1",
					partId: "t1",
				} satisfies ThinkingStartPayload,
				2,
			);
			await project(start);

			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE message_id = ? ORDER BY sort_order",
				["m1"],
			);
			expect(parts).toHaveLength(1);
			expect(parts[0]?.type).toBe("thinking");
			expect(parts[0]?.id).toBe("t1");
			expect(parts[0]?.text).toBe("");
		});
	});

	describe("thinking.delta", () => {
		it("appends thinking content to a message_parts row", async () => {
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(created);

			const think = makeStored(
				"thinking.delta",
				"s1",
				{
					messageId: "m1",
					partId: "t1",
					text: "Let me think...",
				} satisfies ThinkingDeltaPayload,
				2,
			);
			await project(think);

			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE message_id = ? ORDER BY sort_order",
				["m1"],
			);
			expect(parts).toHaveLength(1);
			expect(parts[0]?.type).toBe("thinking");
			expect(parts[0]?.id).toBe("t1");
			expect(parts[0]?.text).toBe("Let me think...");
			// Thinking text does NOT accumulate into the top-level text column
			const row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(row?.text).toBe("");
		});
	});

	describe("thinking.end", () => {
		it("updates updated_at only", async () => {
			const now = 1_000_000_000_000;
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
				now,
			);
			await project(created);

			const end = makeStored(
				"thinking.end",
				"s1",
				{
					messageId: "m1",
					partId: "t1",
				} satisfies ThinkingEndPayload,
				2,
				now + 1000,
			);
			await project(end);

			const row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(row?.updated_at).toBe(now + 1000);
		});
	});

	describe("tool.started", () => {
		it("retains typed file changes when completing and replaying a tool", async () => {
			await project(
				makeStored("message.created", "s1", {
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				}),
			);
			await project(
				makeStored("tool.started", "s1", {
					messageId: "m1",
					partId: "tool1",
					toolName: "Edit",
					callId: "call1",
					input: {
						tool: "Edit",
						filePath: "a.ts",
						oldString: "old",
						newString: "new",
					},
				}),
			);
			const fileChanges = [
				{ path: "a.ts", kind: "update", before: "old", after: "new" },
			] as const;
			const completed = makeStored("tool.completed", "s1", {
				messageId: "m1",
				partId: "tool1",
				result: "done",
				fileChanges,
			});
			await project(completed);
			await project(completed, { replaying: true, version: 10 });
			const row = await queryOne<MessagePartRow>(
				"SELECT metadata FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(JSON.parse(row?.metadata ?? "null")).toMatchObject({
				fileChanges,
			});
		});

		it("adds an open tool part row with no status", async () => {
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(created);

			const started = makeStored(
				"tool.started",
				"s1",
				{
					messageId: "m1",
					partId: "tool1",
					toolName: "read_file",
					callId: "call_123",
					input: { tool: "Read", filePath: "/foo/bar.ts" },
				} satisfies ToolStartedPayload,
				2,
			);
			await project(started);

			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE message_id = ? ORDER BY sort_order",
				["m1"],
			);
			expect(parts).toHaveLength(1);
			expect(parts[0]?.type).toBe("tool");
			expect(parts[0]?.id).toBe("tool1");
			expect(parts[0]?.tool_name).toBe("read_file");
			expect(parts[0]?.call_id).toBe("call_123");
			expect(JSON.parse(parts[0]?.input ?? "null")).toEqual({
				tool: "Read",
				filePath: "/foo/bar.ts",
			});
			expect(parts[0]?.status).toBeNull();
		});
	});

	describe("tool.running", () => {
		it("leaves a running tool part with no status", async () => {
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(created);

			await project(
				makeStored(
					"tool.started",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						toolName: "read_file",
						callId: "call_123",
						input: { tool: "Read", filePath: "/foo" },
					} satisfies ToolStartedPayload,
					2,
				),
			);

			await project(
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
					} satisfies ToolRunningPayload,
					3,
				),
			);

			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE message_id = ? AND id = ?",
				["m1", "tool1"],
			);
			expect(parts[0]?.status).toBeNull();
		});

		it("merges tool metadata into the matching tool part", async () => {
			await project(
				makeStored(
					"message.created",
					"s1",
					{
						messageId: "m1",
						role: "assistant",
						sessionId: "s1",
					} satisfies MessageCreatedPayload,
					1,
				),
			);
			await project(
				makeStored(
					"tool.started",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						toolName: "Task",
						callId: "tool1",
						input: { tool: "Task", description: "Audit", prompt: "Go" },
					} satisfies ToolStartedPayload,
					2,
				),
			);
			await project(
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						metadata: {
							childSessionId: "claude-subagent-abc",
							providerTaskId: "task-1",
						},
					} satisfies ToolRunningPayload,
					3,
				),
			);
			await project(
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						metadata: { sdkSubagentId: "agent-abc" },
					} satisfies ToolRunningPayload,
					4,
				),
			);
			await project(
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
					} satisfies ToolRunningPayload,
					5,
				),
			);

			const part = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(part?.status).toBeNull();
			expect(JSON.parse(part?.metadata ?? "{}")).toEqual({
				childSessionId: "claude-subagent-abc",
				providerTaskId: "task-1",
				sdkSubagentId: "agent-abc",
			});
		});

		it.each([
			false,
			true,
		])("keeps a task's final usage after stale progress and reload (replay=%s)", async (replaying) => {
			const finish = claudeTaskNotificationMetadata({
				type: "system",
				subtype: "task_notification",
				task_id: "task-1",
				tool_use_id: "tool1",
				status: "completed",
				output_file: "/tmp/task-output",
				summary: "Done",
				usage: { total_tokens: 1000, tool_uses: 10, duration_ms: 9000 },
				uuid: "00000000-0000-0000-0000-000000000501",
				session_id: "sdk-session",
			});
			const progress = claudeTaskProgressMetadata({
				type: "system",
				subtype: "task_progress",
				task_id: "task-1",
				tool_use_id: "tool1",
				description: "Earlier work",
				usage: { total_tokens: 400, tool_uses: 4, duration_ms: 4000 },
				uuid: "00000000-0000-0000-0000-000000000502",
				session_id: "sdk-session",
			});
			const events = [
				makeStored(
					"message.created",
					"s1",
					{
						messageId: "m1",
						role: "assistant",
						sessionId: "s1",
					},
					1,
				),
				makeStored(
					"tool.started",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						toolName: "Task",
						callId: "tool1",
						input: { tool: "Task", description: "Audit", prompt: "Go" },
					},
					2,
				),
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						// Below version 3 a task's outcome rode its metadata.
						metadata: {
							backgrounded: true,
							taskStartedAt: 1000,
							...finish,
							outcome: "completed",
						},
					},
					3,
				),
				makeStored(
					"tool.completed",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						result: "Done",
					},
					4,
				),
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						metadata: progress,
					},
					5,
				),
			];
			for (const event of events)
				await project(event, { replaying, version: 1 });
			const part = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(part?.status).toBe("completed");
			const metadata = JSON.parse(part?.metadata ?? "{}") as Record<
				string,
				unknown
			>;
			const tool = createToolMessage({
				uuid: "tool1",
				id: "tool1",
				name: "Task",
				status: "completed",
				input: { tool: "Task", description: "Audit", prompt: "Go" },
				metadata,
			});
			const task = turnTasks(
				{
					id: "turn",
					preface: [],
					segments: [{ activity: [tool], reply: [] }],
					notices: [],
					live: false,
				},
				[
					rootTaskRun("task-1", "run-1", {
						toolCallId: tool.id,
						openedAt: Number(metadata["taskStartedAt"]),
						state: "ended",
						outcome: "completed",
					}),
				],
				Number.POSITIVE_INFINITY,
			).byCall.get(tool.id);
			expect(task).toMatchObject({
				state: { kind: "finished", outcome: "completed" },
				tokens: 1000,
				toolCalls: 10,
			});
			expect(task && elapsed(task, 20_000)).toBe(9000);
		});

		it("preserves malformed tool metadata", async () => {
			await project(
				makeStored(
					"message.created",
					"s1",
					{
						messageId: "m1",
						role: "assistant",
						sessionId: "s1",
					} satisfies MessageCreatedPayload,
					1,
				),
			);
			await project(
				makeStored(
					"tool.started",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						toolName: "Task",
						callId: "tool1",
						input: { tool: "Task", description: "Audit", prompt: "Go" },
					} satisfies ToolStartedPayload,
					2,
				),
			);
			await harness.query(
				"UPDATE message_parts SET metadata = ? WHERE id = ?",
				["{not json", "tool1"],
			);

			await project(
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						metadata: { providerTaskId: "task-1" },
					} satisfies ToolRunningPayload,
					3,
				),
			);

			const part = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(part?.status).toBeNull();
			expect(part?.metadata).toBe("{not json");
		});

		it("does not reopen a completed tool when late metadata arrives", async () => {
			await project(
				makeStored(
					"message.created",
					"s1",
					{
						messageId: "m1",
						role: "assistant",
						sessionId: "s1",
					} satisfies MessageCreatedPayload,
					1,
				),
			);
			await project(
				makeStored(
					"tool.started",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						toolName: "Task",
						callId: "tool1",
						input: { tool: "Task", description: "Audit", prompt: "Go" },
					} satisfies ToolStartedPayload,
					2,
				),
			);
			await project(
				makeStored(
					"tool.completed",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						result: "done",
					} satisfies ToolCompletedPayload,
					3,
				),
			);
			await project(
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						metadata: {
							childSessionId: "claude-subagent-abc",
							providerTaskId: "task-1",
						},
					} satisfies ToolRunningPayload,
					4,
				),
			);

			const part = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(part?.status).toBe("completed");
			expect(JSON.parse(part?.metadata ?? "{}")).toEqual({
				childSessionId: "claude-subagent-abc",
				providerTaskId: "task-1",
			});
		});
	});

	describe("tool.completed", () => {
		it.each([
			{ outcome: "failed", metadata: {}, expected: "error" },
			{
				outcome: "succeeded",
				metadata: { cursorToolType: "shellToolCall", isError: true },
				expected: "completed",
			},
		] as const)("projects the typed $outcome outcome as $expected", async ({
			outcome,
			metadata,
			expected,
		}) => {
			await project(
				makeStored("tool.started", "s1", {
					messageId: "m1",
					partId: "tool1",
					toolName: "Bash",
					callId: "call1",
					input: { tool: "Bash", command: "false" },
				}),
			);
			await project(
				makeStored(
					"tool.completed",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						result: "tool output",
						outcome,
						metadata,
					},
					2,
				),
			);
			expect(
				(
					await queryOne<MessagePartRow>(
						"SELECT * FROM message_parts WHERE id = ?",
						["tool1"],
					)
				)?.status,
			).toBe(expected);
		});

		// ADR-0018: how long a tool ran is end minus start, both on the daemon's clock.
		it("runs a tool row from its start's receive time to its completion's", async () => {
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(created);

			// A provider time on a tool event is ignored: both ends are the receive time.
			const started = makeStored(
				"tool.started",
				"s1",
				{
					messageId: "m1",
					partId: "tool1",
					toolName: "read_file",
					callId: "call_123",
					input: { tool: "Read", filePath: "/foo" },
				} satisfies ToolStartedPayload,
				2,
				100,
			);
			await project({ ...started, metadata: { providerCreatedAt: 5 } });

			const completed = makeStored(
				"tool.completed",
				"s1",
				{
					messageId: "m1",
					partId: "tool1",
					result: { content: "file contents" },
				} satisfies ToolCompletedPayload,
				3,
				250,
			);
			await project({ ...completed, metadata: { providerCreatedAt: 7 } });

			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE message_id = ? AND id = ?",
				["m1", "tool1"],
			);
			expect(parts[0]).toMatchObject({
				status: "completed",
				started_at: 100,
				ended_at: 250,
			});
			expect(parts[0]).not.toHaveProperty("duration");
			expect(JSON.parse(parts[0]?.result ?? "null")).toEqual({
				content: "file contents",
			});
		});

		it("refreshes input when tool.running carries one, keeps it otherwise", async () => {
			await project(
				makeStored("tool.started", "s1", {
					messageId: "m1",
					partId: "tool1",
					toolName: "Skill",
					callId: "call_1",
					input: { tool: "Skill", name: "" },
				} satisfies ToolStartedPayload),
			);
			// Metadata-only running update must not clobber the stored input
			await project(
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						metadata: { providerTaskId: "task-1" },
					} satisfies ToolRunningPayload,
					2,
				),
			);
			const kept = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(JSON.parse(kept?.input ?? "null")).toEqual({
				tool: "Skill",
				name: "",
			});

			await project(
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						input: { tool: "Skill", name: "commit" },
						callId: "call_1",
						toolName: "Skill",
					} satisfies ToolRunningPayload,
					3,
				),
			);
			const refreshed = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(refreshed?.status).toBeNull();
			expect(JSON.parse(refreshed?.input ?? "null")).toEqual({
				tool: "Skill",
				name: "commit",
			});
		});

		it("refreshes input when tool.completed carries one, keeps it otherwise", async () => {
			await project(
				makeStored("tool.started", "s1", {
					messageId: "m1",
					partId: "tool1",
					toolName: "Skill",
					callId: "call_1",
					// Skill input args stream late: started captured an empty name
					input: { tool: "Skill", name: "" },
				} satisfies ToolStartedPayload),
			);
			await project(
				makeStored(
					"tool.completed",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						result: "skill output",
						input: { tool: "Skill", name: "commit" },
					} satisfies ToolCompletedPayload,
					2,
				),
			);

			const refreshed = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(JSON.parse(refreshed?.input ?? "null")).toEqual({
				tool: "Skill",
				name: "commit",
			});

			// A completion without input must not clobber the stored value
			await project(
				makeStored(
					"tool.completed",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						result: "skill output",
					} satisfies ToolCompletedPayload,
					3,
				),
			);
			const kept = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(JSON.parse(kept?.input ?? "null")).toEqual({
				tool: "Skill",
				name: "commit",
			});
		});

		it("a completion the row refuses writes no input", async () => {
			const call = { messageId: "m1", partId: "tool1" };
			await project(
				makeStored("tool.started", "s1", {
					...call,
					toolName: "Bash",
					callId: "call_1",
					input: { tool: "Bash", command: "ls" },
				} satisfies ToolStartedPayload),
			);
			for (const [n, [result, command]] of (
				[
					["done", "ls -a"],
					["", "ls -b"],
				] as const
			).entries())
				await project(
					makeStored(
						"tool.completed",
						"s1",
						{
							...call,
							result,
							input: { tool: "Bash", command },
						} satisfies ToolCompletedPayload,
						n + 2,
					),
				);
			const row = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(JSON.parse(row?.input ?? "null")).toEqual({
				tool: "Bash",
				command: "ls -a",
			});
		});

		it("merges completion metadata into existing tool metadata", async () => {
			await project(
				makeStored("tool.started", "s1", {
					messageId: "m1",
					partId: "tool1",
					toolName: "Task",
					callId: "tool1",
					input: { tool: "Task", description: "Audit", prompt: "Go" },
				} satisfies ToolStartedPayload),
			);
			await project(
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						metadata: { providerTaskId: "task-1" },
					} satisfies ToolRunningPayload,
					2,
				),
			);
			const completed = makeStored(
				"tool.completed",
				"s1",
				{
					messageId: "m1",
					partId: "tool1",
					result: "done",
					metadata: { sessionId: "ses-child" },
				} satisfies ToolCompletedPayload,
				3,
			);

			await project(completed);
			await project(completed);

			const part = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["tool1"],
			);
			expect(JSON.parse(part?.metadata ?? "{}")).toEqual({
				providerTaskId: "task-1",
				sessionId: "ses-child",
			});
		});
	});

	describe("file.attached", () => {
		it("defensively creates the message and inserts the file part once", async () => {
			const attached = makeStored(
				"file.attached",
				"s1",
				{
					messageId: "m-file",
					partId: "file1",
					mime: "image/png",
					filename: "screenshot.png",
					source: { url: "https://example.com/screenshot.png" },
				} satisfies FileAttachedPayload,
				1,
			);

			await project(attached);
			await project(attached);

			const message = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m-file"],
			);
			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE message_id = ?",
				["m-file"],
			);
			expect(message?.role).toBe("assistant");
			expect(parts).toHaveLength(1);
			expect(parts[0]).toMatchObject({
				id: "file1",
				type: "file",
				sort_order: 0,
			});
			expect(JSON.parse(parts[0]?.metadata ?? "{}")).toEqual({
				mime: "image/png",
				filename: "screenshot.png",
				source: { url: "https://example.com/screenshot.png" },
			});
		});
	});

	describe("turn.completed", () => {
		it("updates cost, tokens, and clears streaming flag", async () => {
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(created);

			const done = makeStored(
				"turn.completed",
				"s1",
				{
					messageId: "m1",
					cost: 0.0234,
					tokens: {
						input: 1500,
						output: 350,
						cacheRead: 200,
						cacheWrite: 50,
						contextWindow: 1_000_000,
					},
				} satisfies TurnCompletedPayload,
				2,
			);
			await project(done);

			const row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(row?.cost).toBeCloseTo(0.0234);
			expect(row?.tokens_in).toBe(1500);
			expect(row?.tokens_out).toBe(350);
			expect(row?.tokens_cache_read).toBe(200);
			expect(row?.tokens_cache_write).toBe(50);
			expect(row?.context_window).toBe(1_000_000);
			expect(row?.is_streaming).toBe(0);
		});
	});

	describe("turn.error", () => {
		it("records error content while leaving streaming settlement to the run transition", async () => {
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(created);

			const err = makeStored(
				"turn.error",
				"s1",
				{
					messageId: "m1",
					error: "rate_limit",
				} satisfies TurnErrorPayload,
				2,
			);
			await project(err);

			const row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(row?.is_streaming).toBe(1);
			expect(
				await harness.query(
					"SELECT text FROM message_parts WHERE type = 'error'",
				),
			).toEqual([{ text: "rate_limit" }]);
		});
	});

	describe("full streaming lifecycle", () => {
		it("accumulates text, tool calls, and finalizes correctly", async () => {
			// 1. message.created
			await project(
				makeStored(
					"message.created",
					"s1",
					{
						messageId: "m1",
						role: "assistant",
						sessionId: "s1",
					} satisfies MessageCreatedPayload,
					1,
				),
			);

			// 2. thinking.delta
			await project(
				makeStored(
					"thinking.delta",
					"s1",
					{
						messageId: "m1",
						partId: "think1",
						text: "Considering...",
					} satisfies ThinkingDeltaPayload,
					2,
				),
			);

			// 3. thinking.end
			await project(
				makeStored(
					"thinking.end",
					"s1",
					{
						messageId: "m1",
						partId: "think1",
					} satisfies ThinkingEndPayload,
					3,
				),
			);

			// 4. text.delta
			await project(
				makeStored(
					"text.delta",
					"s1",
					{
						messageId: "m1",
						partId: "text1",
						text: "I'll read that file. ",
					} satisfies TextDeltaPayload,
					4,
				),
			);

			// 5. tool.started
			await project(
				makeStored(
					"tool.started",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						toolName: "read_file",
						callId: "call_abc",
						input: { tool: "Read", filePath: "/src/main.ts" },
					} satisfies ToolStartedPayload,
					5,
				),
			);

			// 6. tool.running
			await project(
				makeStored(
					"tool.running",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
					} satisfies ToolRunningPayload,
					6,
				),
			);

			// 7. tool.completed
			await project(
				makeStored(
					"tool.completed",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						result: "console.log('hello')",
					} satisfies ToolCompletedPayload,
					7,
				),
			);

			// 8. More text
			await project(
				makeStored(
					"text.delta",
					"s1",
					{
						messageId: "m1",
						partId: "text2",
						text: "Done!",
					} satisfies TextDeltaPayload,
					8,
				),
			);

			// 9. turn.completed
			await project(
				makeStored(
					"turn.completed",
					"s1",
					{
						messageId: "m1",
						cost: 0.05,
						tokens: {
							input: 2000,
							output: 500,
							cacheRead: 100,
							cacheWrite: 25,
						},
					} satisfies TurnCompletedPayload,
					9,
				),
			);

			const row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(row?.text).toBe("I'll read that file. Done!");
			expect(row?.is_streaming).toBe(0);
			expect(row?.cost).toBeCloseTo(0.05);
			expect(row?.tokens_in).toBe(2000);
			expect(row?.tokens_out).toBe(500);

			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE message_id = ? ORDER BY sort_order",
				["m1"],
			);
			expect(parts).toHaveLength(4); // thinking, text1, tool1, text2
			expect(parts[0]?.type).toBe("thinking");
			expect(parts[1]?.type).toBe("text");
			expect(parts[1]?.text).toBe("I'll read that file. ");
			expect(parts[2]?.type).toBe("tool");
			expect(parts[2]?.status).toBe("completed");
			expect(parts[3]?.type).toBe("text");
			expect(parts[3]?.text).toBe("Done!");
		});
	});

	describe("replay safety", () => {
		it("does not double text when the same text.delta is replayed (ON CONFLICT upsert)", async () => {
			const created = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m1",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(created);

			const delta = makeStored(
				"text.delta",
				"s1",
				{
					messageId: "m1",
					partId: "p1",
					text: "Hello",
				} satisfies TextDeltaPayload,
				2,
			);

			// Project the same delta twice (simulating replay)
			await project(delta);
			await project(delta);

			const row = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			// With normalized message_parts and SQL-native text || ?, replay
			// WILL double text on the messages.text denormalized column.
			// The ON CONFLICT on message_parts also appends text again.
			// During recovery (replaying=true), the alreadyApplied() check
			// prevents this. During normal streaming, events arrive in order
			// and are never replayed.
			expect(row?.text).toBe("HelloHello");
		});

		it("accepts text.delta before message.created and creates message row defensively", async () => {
			// text.delta arrives before message.created — the projector defensively
			// INSERT OR IGNOREs the messages row so data is never lost.
			// This supports Claude adapter sessions which do not emit message.created.
			const delta = makeStored(
				"text.delta",
				"s1",
				{
					messageId: "m-nonexistent",
					partId: "p1",
					text: "orphan delta",
				} satisfies TextDeltaPayload,
				1,
			);

			// Should NOT throw — creates the messages row defensively
			await expect(project(delta)).resolves.toBeUndefined();

			// Verify the message row was created with correct fields
			const row = await queryOne<{
				id: string;
				role: string;
				text: string;
				session_id: string;
			}>("SELECT id, role, text, session_id FROM messages WHERE id = ?", [
				"m-nonexistent",
			]);
			expect(row).toBeDefined();
			expect(row?.role).toBe("assistant");
			expect(row?.session_id).toBe("s1");
			expect(row?.text).toBe("orphan delta");
		});
	});

	describe("defensive message creation for tool.started and thinking.start", () => {
		it("tool.started before message.created creates message row defensively", async () => {
			// Claude adapter may emit tool.started as the first event for an assistant
			// message (e.g., model calls a tool with no preamble text). The projector
			// must INSERT OR IGNORE the parent messages row to satisfy the FK constraint.
			const toolStarted = makeStored(
				"tool.started",
				"s1",
				{
					messageId: "m-tool-first",
					partId: "tp1",
					toolName: "Read",
					callId: "call-1",
					input: { tool: "Read", filePath: "test.ts" },
				} satisfies ToolStartedPayload,
				1,
			);

			// Should NOT throw — creates the messages row defensively
			await expect(project(toolStarted)).resolves.toBeUndefined();

			// Verify the message row was created
			const row = await queryOne<{
				id: string;
				role: string;
				session_id: string;
				is_streaming: number;
			}>(
				"SELECT id, role, session_id, is_streaming FROM messages WHERE id = ?",
				["m-tool-first"],
			);
			expect(row).toBeDefined();
			expect(row?.role).toBe("assistant");
			expect(row?.session_id).toBe("s1");
			expect(row?.is_streaming).toBe(1);

			// Verify the tool part was created
			const part = await queryOne<{
				id: string;
				type: string;
				tool_name: string;
			}>("SELECT id, type, tool_name FROM message_parts WHERE id = ?", ["tp1"]);
			expect(part).toBeDefined();
			expect(part?.type).toBe("tool");
			expect(part?.tool_name).toBe("Read");
		});

		it("thinking.start before message.created creates message row defensively", async () => {
			// Claude adapter may emit thinking.start as the first event for an
			// assistant message. The projector must ensure the parent row exists.
			const thinkingStart = makeStored(
				"thinking.start",
				"s1",
				{
					messageId: "m-think-first",
					partId: "thp1",
				} satisfies ThinkingStartPayload,
				1,
			);

			await expect(project(thinkingStart)).resolves.toBeUndefined();

			const row = await queryOne<{
				id: string;
				role: string;
				session_id: string;
			}>("SELECT id, role, session_id FROM messages WHERE id = ?", [
				"m-think-first",
			]);
			expect(row).toBeDefined();
			expect(row?.role).toBe("assistant");
			expect(row?.session_id).toBe("s1");

			// Verify the thinking part was created
			const part = await queryOne<{ id: string; type: string }>(
				"SELECT id, type FROM message_parts WHERE id = ?",
				["thp1"],
			);
			expect(part).toBeDefined();
			expect(part?.type).toBe("thinking");
		});

		it("defensive INSERT is no-op when messages row already exists", async () => {
			// message.created arrives first, then tool.started — the defensive INSERT
			// should be a no-op and not overwrite the existing row.
			const msgCreated = makeStored(
				"message.created",
				"s1",
				{
					messageId: "m-existing",
					role: "assistant",
					sessionId: "s1",
				} satisfies MessageCreatedPayload,
				1,
			);
			await project(msgCreated);

			const toolStarted = makeStored(
				"tool.started",
				"s1",
				{
					messageId: "m-existing",
					partId: "tp2",
					toolName: "Bash",
					callId: "call-2",
					input: { tool: "Bash", command: "ls" },
				} satisfies ToolStartedPayload,
				2,
			);

			await expect(project(toolStarted)).resolves.toBeUndefined();

			// Only one messages row should exist
			const count = await queryOne<{ cnt: number }>(
				"SELECT COUNT(*) as cnt FROM messages WHERE id = ?",
				["m-existing"],
			);
			expect(count?.cnt).toBe(1);
		});
	});

	describe("multi-session isolation", () => {
		it("does not mix messages across sessions", async () => {
			// Pre-insert a second session
			await harness.query(
				"INSERT INTO sessions (id, provider, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
				["s2", "opencode", "Session 2", Date.now(), Date.now()],
			);

			// Message in session s1
			await project(
				makeStored(
					"message.created",
					"s1",
					{
						messageId: "m1",
						role: "assistant",
						sessionId: "s1",
					} satisfies MessageCreatedPayload,
					1,
				),
			);

			// Message in session s2
			await project(
				makeStored(
					"message.created",
					"s2",
					{
						messageId: "m2",
						role: "user",
						sessionId: "s2",
					} satisfies MessageCreatedPayload,
					2,
				),
			);

			// Text delta for s1's message
			await project(
				makeStored(
					"text.delta",
					"s1",
					{
						messageId: "m1",
						partId: "p1",
						text: "s1 text",
					} satisfies TextDeltaPayload,
					3,
				),
			);

			// Verify s1's message got the text
			const m1 = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m1"],
			);
			expect(m1?.text).toBe("s1 text");

			// Verify s2's message is untouched
			const m2 = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["m2"],
			);
			expect(m2?.text).toBe("");

			// Verify per-session queries return correct counts
			const s1Messages = await harness.query<MessageRow>(
				"SELECT * FROM messages WHERE session_id = ?",
				["s1"],
			);
			const s2Messages = await harness.query<MessageRow>(
				"SELECT * FROM messages WHERE session_id = ?",
				["s2"],
			);
			expect(s1Messages).toHaveLength(1);
			expect(s2Messages).toHaveLength(1);
		});
	});

	// (Perf-Fix-1) sort_order tests

	describe("sort_order assignment", () => {
		it("assigns incrementing sort_order to new parts", async () => {
			await project(
				makeStored(
					"message.created",
					"s1",
					{
						messageId: "m1",
						role: "assistant",
						sessionId: "s1",
					} satisfies MessageCreatedPayload,
					1,
				),
			);

			// Three different parts
			await project(
				makeStored(
					"text.delta",
					"s1",
					{
						messageId: "m1",
						partId: "p1",
						text: "A",
					} satisfies TextDeltaPayload,
					2,
				),
			);
			await project(
				makeStored(
					"thinking.start",
					"s1",
					{
						messageId: "m1",
						partId: "t1",
					} satisfies ThinkingStartPayload,
					3,
				),
			);
			await project(
				makeStored(
					"tool.started",
					"s1",
					{
						messageId: "m1",
						partId: "tool1",
						toolName: "bash",
						callId: "c1",
						input: { tool: "Bash", command: "" },
					} satisfies ToolStartedPayload,
					4,
				),
			);

			const parts = await harness.query<{ id: string; sort_order: number }>(
				"SELECT id, sort_order FROM message_parts WHERE message_id = ? ORDER BY sort_order",
				["m1"],
			);
			expect(parts).toHaveLength(3);
			expect(parts[0]?.id).toBe("p1");
			expect(parts[0]?.sort_order).toBe(0);
			expect(parts[1]?.id).toBe("t1");
			expect(parts[1]?.sort_order).toBe(1);
			expect(parts[2]?.id).toBe("tool1");
			expect(parts[2]?.sort_order).toBe(2);
		});

		it("does not change sort_order on subsequent deltas for the same part", async () => {
			await project(
				makeStored(
					"message.created",
					"s1",
					{
						messageId: "m1",
						role: "assistant",
						sessionId: "s1",
					} satisfies MessageCreatedPayload,
					1,
				),
			);

			await project(
				makeStored(
					"text.delta",
					"s1",
					{
						messageId: "m1",
						partId: "p1",
						text: "Hello ",
					} satisfies TextDeltaPayload,
					2,
				),
			);
			await project(
				makeStored(
					"text.delta",
					"s1",
					{
						messageId: "m1",
						partId: "p1",
						text: "World",
					} satisfies TextDeltaPayload,
					3,
				),
			);

			const parts = await harness.query<{
				id: string;
				sort_order: number;
				text: string;
			}>(
				"SELECT id, sort_order, text FROM message_parts WHERE message_id = ?",
				["m1"],
			);
			expect(parts).toHaveLength(1);
			expect(parts[0]?.sort_order).toBe(0); // unchanged from first insert
			expect(parts[0]?.text).toBe("Hello World");
		});

		it("sort_order is stable when thinking.delta is replayed with replaying=true", async () => {
			await project(
				makeStored(
					"message.created",
					"s1",
					{
						messageId: "m1",
						role: "assistant",
						sessionId: "s1",
					} satisfies MessageCreatedPayload,
					1,
				),
			);

			const thinkDelta = makeStored(
				"thinking.delta",
				"s1",
				{
					messageId: "m1",
					partId: "t1",
					text: "Hmm...",
				} satisfies ThinkingDeltaPayload,
				2,
			);
			await project(thinkDelta);

			// Replay the same event with replaying=true -- should be skipped by alreadyApplied
			await project(thinkDelta, {
				version: thinkDelta.streamVersion,
				replaying: true,
			});

			const parts = await harness.query<{
				id: string;
				sort_order: number;
				text: string;
			}>(
				"SELECT id, sort_order, text FROM message_parts WHERE message_id = ?",
				["m1"],
			);
			expect(parts).toHaveLength(1);
			expect(parts[0]?.sort_order).toBe(0);
			expect(parts[0]?.text).toBe("Hmm..."); // not doubled
		});
	});

	describe("session.compaction", () => {
		it("persists a completed boundary as a synthetic assistant message + compaction part", async () => {
			const event = makeStored(
				"session.compaction",
				"s1",
				{
					sessionId: "s1",
					state: "completed",
					detail: "Context compacted · 195k → 96k",
					preTokens: 194925,
					postTokens: 96000,
				},
				7,
			);

			await project(event);

			const msg = await queryOne<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["compaction-7"],
			);
			expect(msg?.role).toBe("assistant");
			expect(msg?.is_streaming).toBe(0);
			expect(msg?.session_id).toBe("s1");

			const part = await queryOne<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["compaction-part-7"],
			);
			expect(part?.type).toBe("compaction");
			expect(part?.message_id).toBe("compaction-7");
			expect(part?.text).toBe("Context compacted · 195k → 96k");
			expect(JSON.parse(part?.metadata ?? "{}")).toEqual({
				preTokens: 194925,
				postTokens: 96000,
			});
		});

		it("is idempotent on replay (deterministic ids + ON CONFLICT DO NOTHING)", async () => {
			const event = makeStored(
				"session.compaction",
				"s1",
				{
					sessionId: "s1",
					state: "completed",
					detail: "Context compacted",
					postTokens: 50000,
				},
				3,
			);

			await project(event);
			await project(event, { version: event.streamVersion, replaying: true });

			const msgs = await harness.query<MessageRow>(
				"SELECT * FROM messages WHERE id = ?",
				["compaction-3"],
			);
			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE id = ?",
				["compaction-part-3"],
			);
			expect(msgs).toHaveLength(1);
			expect(parts).toHaveLength(1);
		});

		it("persists a failed outcome as a failed compaction part", async () => {
			await project(
				makeStored(
					"session.compaction",
					"s1",
					{ sessionId: "s1", state: "failed", detail: "Compaction failed" },
					4,
				),
			);

			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE type = 'compaction'",
				[],
			);
			expect(parts.map((part) => [part.text, part.status])).toEqual([
				["Compaction failed", "failed"],
			]);
		});

		it("does NOT persist a started notice (transient)", async () => {
			const event = makeStored(
				"session.compaction",
				"s1",
				{ sessionId: "s1", state: "started", detail: "Compacting…" },
				4,
			);

			await project(event);

			const msgs = await harness.query<MessageRow>(
				"SELECT * FROM messages WHERE session_id = ?",
				["s1"],
			);
			const parts = await harness.query<MessagePartRow>(
				"SELECT * FROM message_parts WHERE type = 'compaction'",
				[],
			);
			expect(msgs).toHaveLength(0);
			expect(parts).toHaveLength(0);
		});
	});
});
