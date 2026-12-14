// test/unit/persistence/session-history-adapter.test.ts

import { describe, expect, it } from "vitest";
import {
	MessageVersion,
	PartVersion,
} from "../../../src/lib/contracts/tool-wire.js";
import type {
	MessagePartRow,
	MessageWithParts,
} from "../../../src/lib/persistence/read-model-types.js";
import {
	type HistoryResult,
	messageRowsToHistory,
} from "../../../src/lib/persistence/session-history-adapter.js";

function makePartRow(
	id: string,
	messageId: string,
	overrides?: Partial<MessagePartRow>,
): MessagePartRow {
	return {
		id,
		message_id: messageId,
		type: "text",
		text: "",
		tool_name: null,
		call_id: null,
		input: null,
		result: null,
		metadata: null,
		duration: null,
		status: null,
		sort_order: 0,
		version: PartVersion.make(0),
		created_at: 1_000_000_000_000,
		updated_at: 1_000_000_000_000,
		...overrides,
	};
}

function makeMessageWithParts(
	id: string,
	overrides?: Partial<MessageWithParts>,
): MessageWithParts {
	return {
		id,
		ordinal: 1,
		session_id: "s1",
		turn_id: null,
		role: "user",
		text: "",
		cost: null,
		tokens_in: null,
		tokens_out: null,
		tokens_cache_read: null,
		tokens_cache_write: null,
		context_window: null,
		version: MessageVersion.make(0),
		is_streaming: 0,
		is_backfilled: 0,
		created_at: 1_000_000_000_000,
		updated_at: 1_000_000_000_000,
		parts: [],
		...overrides,
	};
}

describe("messageRowsToHistory", () => {
	// A tool row's recorded changes share the cap, and canonical fallback must
	// run on the full input before that input is previewed.
	it.each([
		true,
		false,
	])("caps a tool row's file changes and legacy fallback, recorded=%s", (recorded) => {
		const after = "😀".repeat(2_500);
		const fileChanges = [{ path: "a.ts", kind: "add", before: "", after }];
		const input = { tool: "Write", filePath: "a.ts", content: after };
		const [message] = messageRowsToHistory(
			[
				makeMessageWithParts("m", {
					role: "assistant",
					parts: [
						makePartRow("p", "m", {
							type: "tool",
							tool_name: "Write",
							status: "completed",
							ended_at: 1_000_000_000_500,
							input: JSON.stringify(input),
							...(recorded && { metadata: JSON.stringify({ fileChanges }) }),
						}),
					],
				}),
			],
			{ pageSize: 50 },
		).messages;
		expect(message?.parts?.[0]?.state).toMatchObject({
			fileChanges: [{ ...fileChanges[0], after: "😀".repeat(2_000) }],
			fileChangesBytes: Buffer.byteLength(after),
		});
	});
	it.each([
		true,
		false,
	])("serves typed file changes and legacy canonical fallback, recorded=%s", (recorded) => {
		const fileChanges = [
			{ path: "a.ts", kind: "update", before: "old", after: "new" },
		];
		const result = messageRowsToHistory(
			[
				makeMessageWithParts("m1", {
					role: "assistant",
					parts: [
						makePartRow("p1", "m1", {
							type: "tool",
							tool_name: "Edit",
							status: "completed",
							ended_at: 1_000_000_000_500,
							input: JSON.stringify({
								tool: "Edit",
								filePath: "a.ts",
								oldString: "old",
								newString: "new",
							}),
							metadata: recorded ? JSON.stringify({ fileChanges }) : null,
						}),
					],
				}),
			],
			{ pageSize: 50 },
		);
		expect(result.messages[0]?.parts?.[0]?.state?.fileChanges).toEqual(
			fileChanges,
		);
	});
	it("keeps failed tools free of inferred changes and moves presentation decoding out of cards", () => {
		const result = messageRowsToHistory(
			[
				makeMessageWithParts("m1", {
					role: "assistant",
					parts: [
						makePartRow("p1", "m1", {
							type: "tool",
							tool_name: "Write",
							status: "error",
							ended_at: 1_000_000_000_500,
							input: JSON.stringify({
								tool: "Write",
								filePath: "a.ts",
								content: "new",
							}),
							metadata: JSON.stringify({
								cursorToolType: "write",
								plan: { content: "Plan text" },
								fileChange: { filePath: "wrong.ts" },
							}),
						}),
					],
				}),
			],
			{ pageSize: 50 },
		);
		const state = result.messages[0]?.parts?.[0]?.state;
		expect(state?.fileChanges).toBeUndefined();
		expect(state?.presentation).toEqual({ plan: { content: "Plan text" } });
	});
	// conduit-test-819ve.3 failure ways: an open tool reads pending, or reads its stored status; an
	// ended tool with no outcome reads running or failed; endedBy is lost or shipped for an Outcome;
	// metadata reinterprets the outcome; the card's end comes from updated_at, or shows while open.
	it.each([
		{ row: {}, end: { status: "running" } },
		{ row: { status: "completed" }, end: { status: "running" } },
		{
			row: { ended_at: 1500, status: "completed" },
			end: { status: "completed" },
		},
		{ row: { ended_at: 1500, status: "error" }, end: { status: "error" } },
		{ row: { ended_at: 1500, status: "stopped" }, end: { status: "stopped" } },
		{ row: { ended_at: 1500, ended_by: "run" }, end: { endedBy: "run" } },
		{
			row: { ended_at: 1500, ended_by: "delisted" },
			end: { endedBy: "delisted" },
		},
		{ row: { ended_at: 1500, ended_by: "lost" }, end: { endedBy: "lost" } },
		{
			row: { ended_at: 1500, ended_by: "run", status: "error" },
			end: { status: "error", endedBy: "run" },
		},
		{ row: { ended_at: 1500, status: "pending" }, end: {} },
	] satisfies {
		row: Partial<MessagePartRow>;
		end: Record<string, string>;
	}[])("reads a tool row's end from its end time and outcome: %j", ({
		row,
		end,
	}) => {
		const part = messageRowsToHistory(
			[
				makeMessageWithParts("m1", {
					role: "assistant",
					parts: [
						makePartRow("tool1", "m1", {
							type: "tool",
							tool_name: "Bash",
							started_at: 1200,
							updated_at: 9000,
							result: JSON.stringify("output"),
							metadata: JSON.stringify({
								cursorToolType: "shellToolCall",
								isError: true,
							}),
							...row,
						}),
					],
				}),
			],
			{ pageSize: 10 },
		).messages[0]?.parts?.[0];
		expect({
			status: part?.state?.status,
			endedBy: part?.state?.endedBy,
		}).toEqual({ status: undefined, endedBy: undefined, ...end });
		expect(part?.time).toEqual(
			row.ended_at == null ? { start: 1200 } : { start: 1200, end: 1500 },
		);
		expect(part?.state?.["metadata"] ?? {}).not.toHaveProperty("isError");
	});

	it.each([
		false,
		true,
	])("uses the canonical completion instead of a late revision timestamp (snapshot: %s)", (snapshot) => {
		const row = {
			...makeMessageWithParts("m1", {
				role: "assistant",
				created_at: 1000,
				updated_at: 9000,
				...(snapshot
					? {
							rest_payload: JSON.stringify({
								id: "m1",
								role: "assistant",
								time: { created: 1000, completed: 9000 },
								parts: [],
							}),
						}
					: {}),
			}),
			completed_at: 2000,
		};
		expect(
			messageRowsToHistory([row], { pageSize: 50 }).messages[0]?.time,
		).toEqual({ created: 1000, completed: 2000 });
	});

	it("converts message rows to HistoryMessage format", () => {
		const rows: MessageWithParts[] = [
			makeMessageWithParts("m1", {
				role: "user",
				text: "Hello",
				parts: [makePartRow("p1", "m1", { text: "Hello", created_at: 1000 })],
				created_at: 1000,
			}),
			makeMessageWithParts("m2", {
				role: "assistant",
				text: "Hi there",
				parts: [
					makePartRow("p2", "m2", { text: "Hi there", created_at: 2000 }),
				],
				created_at: 2000,
				cost: 0.01,
				tokens_in: 10,
				tokens_out: 20,
				context_window: 1_000_000,
			}),
		];

		const result: HistoryResult = messageRowsToHistory(rows, { pageSize: 50 });
		expect(result.messages).toHaveLength(2);

		const [first, second] = result.messages;
		expect(first?.id).toBe("m1");
		expect(first?.role).toBe("user");
		expect(second?.id).toBe("m2");
		expect(second?.role).toBe("assistant");
		expect(second?.tokens?.context_window).toBe(1_000_000);
		expect(result.hasMore).toBe(false);
	});

	it("sets hasMore=true when rows exceed pageSize", () => {
		const rows = [
			makeMessageWithParts("m1"),
			makeMessageWithParts("m2"),
			makeMessageWithParts("m3"),
		];

		const result = messageRowsToHistory(rows, { pageSize: 2 });
		expect(result.hasMore).toBe(true);
		expect(result.messages).toHaveLength(2);
		expect(result.messages.map((message) => message.id)).toEqual(["m2", "m3"]);
	});

	it("sets hasMore=false at the exact page-size boundary", () => {
		const rows = [makeMessageWithParts("m1"), makeMessageWithParts("m2")];

		const result = messageRowsToHistory(rows, { pageSize: 2 });

		expect(result.hasMore).toBe(false);
		expect(result.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
	});

	it("handles empty result", () => {
		const result = messageRowsToHistory([], { pageSize: 50 });
		expect(result.messages).toEqual([]);
		expect(result.hasMore).toBe(false);
	});

	it("exposes model drift only on the turn's user message", () => {
		const modelExecution = {
			requestedModel: "sonnet",
			expectedModel: "claude-sonnet-5",
			actualModel: "claude-fable-4-0",
		};
		const rows = [
			makeMessageWithParts("user", {
				role: "user",
				modelExecution,
			}),
			makeMessageWithParts("assistant", {
				role: "assistant",
				modelExecution,
			}),
		];

		const result = messageRowsToHistory(rows, { pageSize: 50 });

		expect(result.messages[0]?.modelExecution).toEqual({
			...modelExecution,
			drifted: true,
		});
		expect(result.messages[1]).not.toHaveProperty("modelExecution");
	});

	it("does not call a context-window suffix drift", () => {
		// `init` echoes conduit's outbound id, the assistant message reports the
		// bare API model. Same model, so no drift.
		const modelExecution = {
			requestedModel: "opus[1m]",
			expectedModel: "claude-opus-5[1m]",
			actualModel: "claude-opus-5",
		};
		const rows = [
			makeMessageWithParts("user", { role: "user", modelExecution }),
		];

		const result = messageRowsToHistory(rows, { pageSize: 50 });

		expect(result.messages[0]?.modelExecution).toEqual({
			...modelExecution,
			drifted: false,
		});
	});

	it("omits drift for historical and partial turn evidence", () => {
		const historical = makeMessageWithParts("historical", { role: "user" });
		const partial = makeMessageWithParts("partial", {
			role: "user",
			modelExecution: {
				requestedModel: "sonnet",
				actualModel: "claude-sonnet-5",
			},
		});

		const result = messageRowsToHistory([historical, partial], {
			pageSize: 50,
		});

		expect(result.messages[0]).not.toHaveProperty("modelExecution");
		expect(result.messages[1]?.modelExecution).toEqual({
			requestedModel: "sonnet",
			actualModel: "claude-sonnet-5",
		});
	});

	it("maps parts from MessagePartRow to HistoryMessagePart", () => {
		const rows: MessageWithParts[] = [
			makeMessageWithParts("m1", {
				parts: [
					makePartRow("p1", "m1", { type: "text", text: "Hello" }),
					makePartRow("p2", "m1", {
						type: "tool",
						text: "",
						tool_name: "bash",
						call_id: "c1",
						input: JSON.stringify({ command: "ls" }),
						result: JSON.stringify("file.txt"),
						status: "completed",
						ended_at: 1_000_000_000_500,
						sort_order: 1,
					}),
				],
			}),
		];

		const result = messageRowsToHistory(rows, { pageSize: 50 });
		const [msg] = result.messages;
		const parts = msg?.parts ?? [];
		expect(parts).toHaveLength(2);

		const [textPart, toolPart] = parts;
		expect(textPart).toMatchObject({ id: "p1", type: "text", text: "Hello" });
		expect(toolPart).toMatchObject({
			id: "p2",
			type: "tool",
			tool: "bash",
			callID: "c1",
		});
		expect(toolPart?.state?.status).toBe("completed");
		expect(toolPart?.state?.input).toEqual({
			_tag: "whole",
			value: { command: "ls" },
		});
		expect(toolPart?.state?.output).toEqual({
			_tag: "whole",
			text: "file.txt",
		});
	});

	it("handles invalid JSON in tool input gracefully", () => {
		const rows: MessageWithParts[] = [
			makeMessageWithParts("m1", {
				parts: [
					makePartRow("p1", "m1", {
						type: "tool",
						input: "not-json",
						status: "running",
					}),
				],
			}),
		];

		const result = messageRowsToHistory(rows, { pageSize: 50 });
		const [msg] = result.messages;
		const [part] = msg?.parts ?? [];
		// Invalid JSON falls back to the raw string
		expect(part?.state?.input).toEqual({ _tag: "whole", value: "not-json" });
	});

	// An OpenCode edit's metadata holds the whole file twice over (diff,
	// filediff.before/after); none of it may reach the browser, row or snapshot.
	it("ships no tool metadata the browser does not read", () => {
		const file = "x".repeat(300_000);
		const metadata = {
			diff: file,
			filediff: { before: file, after: file },
			providerTaskId: "task-1",
			childSessionId: "claude-subagent-abc",
			status: "completed",
		};
		const rows: MessageWithParts[] = [
			makeMessageWithParts("m1", {
				role: "assistant",
				parts: [
					makePartRow("p1", "m1", {
						type: "tool",
						tool_name: "edit",
						call_id: "c1",
						status: "completed",
						ended_at: 1_000_000_000_500,
						metadata: JSON.stringify(metadata),
					}),
					makePartRow("p2", "m1", {
						type: "tool",
						tool_name: "edit",
						metadata: JSON.stringify({ diff: file }),
					}),
				],
			}),
		];

		const [row] = messageRowsToHistory(rows, {
			pageSize: 50,
		}).messages;
		const kept = {
			providerTaskId: "task-1",
			childSessionId: "claude-subagent-abc",
			status: "completed",
		};
		expect(row?.parts?.[0]?.state?.["metadata"]).toEqual(kept);
		expect(row?.parts?.[1]?.state).toEqual({ status: "running" });
		expect(JSON.stringify(row).length).toBeLessThan(2_000);
	});

	it.each([
		{
			name: "provider-neutral running output",
			status: "running",
			metadata: {
				output: "first line\n",
				codexItemType: "commandExecution",
				fileChange: { filePath: "/private.txt", diff: "private" },
			},
			expected: { output: "first line\n" },
		},
		{
			name: "Cursor running output and presentation",
			status: "running",
			metadata: {
				cursorToolType: "shellToolCall",
				output: "first line\n",
				truncated: true,
				fileChange: { filePath: "a.ts", diff: "x".repeat(100_000) },
			},
			expected: {
				cursorToolType: "shellToolCall",
				output: "first line\n",
				truncated: true,
			},
		},
		{
			name: "settled output omitted from metadata",
			status: "completed",
			metadata: { output: "stale live output" },
			expected: undefined,
		},
		{
			name: "non-string output omitted from metadata",
			status: "running",
			metadata: { output: 42 },
			expected: undefined,
		},
	])("filters $name from a tool row's metadata", ({
		status,
		metadata,
		expected,
	}) => {
		const [row] = messageRowsToHistory(
			[
				makeMessageWithParts("row", {
					role: "assistant",
					parts: [
						makePartRow("row-tool", "row", {
							type: "tool",
							tool_name: "Bash",
							status,
							...(status === "completed"
								? { ended_at: 1_000_000_000_500 }
								: {}),
							metadata: JSON.stringify(metadata),
						}),
					],
				}),
			],
			{ pageSize: 50 },
		).messages;
		expect(row?.parts?.[0]?.state?.["metadata"]).toEqual(expected);
	});

	// conduit-test-819ve.3 failure ways 15-16: the payload's status, time or metadata outcome reaches
	// a snapshot tool part; its error text leaks onto a row that did not fail; a payload tool part
	// with no row renders; a tool row missing from the payload is dropped.
	it.each([
		{
			name: "an open launch receipt runs with no end",
			row: { status: null },
			payloadState: { status: "completed", time: { start: 1100, end: 1400 } },
			error: undefined,
		},
		{
			name: "an error keeps the payload's error text",
			row: { status: "error", ended_at: 1500 },
			payloadState: { status: "error", error: "boom" },
			error: "boom",
		},
		{
			name: "a completed row takes no error text",
			row: { status: "completed", ended_at: 1500 },
			payloadState: { status: "error", error: "boom" },
			error: undefined,
		},
	])("renders a snapshot tool part from its row: $name", ({
		row,
		payloadState,
		error,
	}) => {
		const tool = makePartRow("tool", "m", {
			type: "tool",
			tool_name: "Agent",
			call_id: "call",
			input: JSON.stringify({ prompt: "go" }),
			metadata: JSON.stringify({ backgrounded: true }),
			started_at: 1200,
			updated_at: 1400,
			...row,
		});
		const late = makePartRow("late", "m", {
			type: "tool",
			tool_name: "Bash",
			started_at: 1300,
			sort_order: 2,
		});
		const message = (rest_payload?: string) =>
			makeMessageWithParts("m", {
				role: "assistant",
				parts: [tool, late],
				...(rest_payload === undefined ? {} : { rest_payload }),
			});
		const [fromEvents, fromSnapshot] = messageRowsToHistory(
			[
				message(),
				message(
					JSON.stringify({
						id: "m",
						role: "assistant",
						parts: [
							{
								id: "tool",
								type: "tool",
								tool: "Agent",
								callID: "call",
								time: { start: 1100, end: 1400 },
								state: {
									...payloadState,
									input: { prompt: "other" },
									title: "payload title",
									metadata: { outcome: "stopped", status: "completed" },
								},
							},
							{ id: "orphan", type: "tool", state: { status: "running" } },
						],
					}),
				),
			],
			{ pageSize: 50 },
		).messages;
		const [expected, lateTool] = fromEvents?.parts ?? [];
		expect(fromSnapshot?.parts).toEqual([
			{
				...expected,
				state: {
					...expected?.state,
					...(error === undefined ? {} : { error }),
				},
			},
			lateTool,
		]);
	});

	// A tool runs while it has no end, whatever an older projector stored as its
	// status; read as anything else, the browser would show a pending question as answered.
	it("reads an open tool as running, never pending", () => {
		const rows: MessageWithParts[] = [
			makeMessageWithParts("m1", {
				role: "assistant",
				parts: [
					makePartRow("p1", "m1", {
						type: "tool",
						tool_name: "AskUserQuestion",
						call_id: "q1",
						input: JSON.stringify({ questions: [] }),
						status: "started",
					}),
				],
			}),
		];

		const [message] = messageRowsToHistory(rows, { pageSize: 50 }).messages;
		expect(message?.parts?.[0]?.state?.status).toBe("running");
	});

	it("lifts file metadata to top-level file part fields", () => {
		const rows: MessageWithParts[] = [
			makeMessageWithParts("m1", {
				parts: [
					makePartRow("file1", "m1", {
						type: "file",
						metadata: JSON.stringify({
							mime: "image/png",
							filename: "screenshot.png",
							source: { url: "https://example.com/screenshot.png" },
						}),
					}),
				],
			}),
		];

		const result = messageRowsToHistory(rows, { pageSize: 50 });
		const file = result.messages[0]?.parts?.[0];

		expect(file).toEqual({
			id: "file1",
			type: "file",
			mime: "image/png",
			filename: "screenshot.png",
			source: { url: "https://example.com/screenshot.png" },
		});
		expect(file).not.toHaveProperty("state");
	});

	it("reads a tool with malformed metadata by its end alone", () => {
		const rows: MessageWithParts[] = [
			makeMessageWithParts("m1", {
				parts: [
					makePartRow("p1", "m1", {
						type: "tool",
						tool_name: "Task",
						metadata: "{not json",
					}),
				],
			}),
		];

		const result = messageRowsToHistory(rows, { pageSize: 50 });
		const [msg] = result.messages;
		const [part] = msg?.parts ?? [];

		expect(part?.state).toEqual({ status: "running" });
	});

	it("includes cost and token fields on assistant messages", () => {
		const rows: MessageWithParts[] = [
			makeMessageWithParts("m1", {
				role: "assistant",
				cost: 0.05,
				tokens_in: 100,
				tokens_out: 200,
				tokens_cache_read: 50,
				tokens_cache_write: 10,
			}),
		];

		const result = messageRowsToHistory(rows, { pageSize: 50 });
		const [msg] = result.messages;
		expect(msg?.cost).toBe(0.05);
		expect(msg?.tokens?.input).toBe(100);
		expect(msg?.tokens?.output).toBe(200);
		expect(msg?.tokens?.cache?.read).toBe(50);
		expect(msg?.tokens?.cache?.write).toBe(10);
	});

	it("omits cost and tokens fields when null", () => {
		const rows = [makeMessageWithParts("m1", { cost: null, tokens_in: null })];
		const result = messageRowsToHistory(rows, { pageSize: 50 });
		const [msg] = result.messages;
		expect(msg?.cost).toBeUndefined();
		expect(msg?.tokens).toBeUndefined();
	});

	it("includes time fields from created_at and updated_at", () => {
		const rows = [
			makeMessageWithParts("m1", { created_at: 1000, updated_at: 2000 }),
		];
		const result = messageRowsToHistory(rows, { pageSize: 50 });
		const [msg] = result.messages;
		expect(msg?.time).toEqual({ created: 1000, completed: 2000 });
	});

	it("lifts compaction token metadata to top-level part fields", () => {
		const rows: MessageWithParts[] = [
			makeMessageWithParts("compaction-7", {
				role: "assistant",
				parts: [
					makePartRow("compaction-part-7", "compaction-7", {
						type: "compaction",
						text: "Context compacted · 195k → 96k",
						metadata: JSON.stringify({ preTokens: 194925, postTokens: 96000 }),
					}),
				],
			}),
		];

		const result = messageRowsToHistory(rows, { pageSize: 50 });
		const part = result.messages[0]?.parts?.[0];

		expect(part).toEqual({
			id: "compaction-part-7",
			type: "compaction",
			text: "Context compacted · 195k → 96k",
			preTokens: 194925,
			postTokens: 96000,
		});
		expect(part).not.toHaveProperty("state");
	});

	it("does not set state on text parts with no status/input/result", () => {
		const rows: MessageWithParts[] = [
			makeMessageWithParts("m1", {
				parts: [
					makePartRow("p1", "m1", {
						type: "text",
						text: "hello",
						status: null,
						input: null,
						result: null,
					}),
				],
			}),
		];
		const result = messageRowsToHistory(rows, { pageSize: 50 });
		const [msg] = result.messages;
		const [part] = msg?.parts ?? [];
		expect(part?.state).toBeUndefined();
	});
});
