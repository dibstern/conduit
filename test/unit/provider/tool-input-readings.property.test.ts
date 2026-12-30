// hyx7k.5: a call's stored row holds the last usable value of every field, whoever reads the call
// and however often its runner restarts. Every reading crosses the provider's own adapter and the
// event store; the child half of the Claude adapter is in claude-subagent-transcript-resume.test.ts,
// whose restarts read the store. The ways it can fail:
// 1. A blank, partial or wrong-typed later reading wipes or replaces a usable value, at any depth.
// 2. A blank first value refuses the first usable one because their types differ.
// 3. Readings of two tools mix, or a blank reading of another tool replaces the row.
// 4. One kind of event writes by another rule than the rest.
// 5. After a restart the call is started again, the store refuses it, and its input is lost.
// 6. The Claude main thread sends an input before its call has a row, or never sends it.
import { Effect } from "effect";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CanonicalToolInput } from "../../../src/lib/contracts/stored-event.js";
import { messageRowsToHistory } from "../../../src/lib/persistence/session-history-adapter.js";
import { ClaudeEventTranslator } from "../../../src/lib/provider/claude/claude-event-translator.js";
import { configuredClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import { stageSessionMessagesToEvents } from "../../../src/lib/provider/claude/claude-subagent-materializer.js";
import { normalizeToolInput as claudeInput } from "../../../src/lib/provider/claude/normalize-tool-input.js";
import type {
	ClaudeSessionContext,
	SDKMessage,
} from "../../../src/lib/provider/claude/types.js";
import { decodeNotification } from "../../../src/lib/provider/codex/app-server/protocol.js";
import {
	type CodexItemState,
	mapCodexItem,
} from "../../../src/lib/provider/codex/codex-item-mapper.js";
import {
	cursorToolCall,
	cursorToolInput,
} from "../../../src/lib/provider/cursor/cursor-tool-events.js";
import { CursorTurnEvents } from "../../../src/lib/provider/cursor/cursor-turn-events.js";
import { normalizeToolInput as openCodeInput } from "../../../src/lib/provider/opencode/normalize-tool-input.js";
import { OpenCodeRuntimeEventTranslator } from "../../../src/lib/provider/opencode/opencode-runtime-event-translator.js";
import { makeRunnerTaskTable } from "../../../src/lib/provider/runner/runner-task-table.js";
import {
	type EffectProjectionHarness,
	makeEffectProjectionHarness,
} from "../../helpers/effect-projection-harness.js";
import { createMockEventSink } from "../../helpers/mock-sdk.js";
import { partialFake } from "../../helpers/partial-fake.js";
import { makeSSEEvent } from "../../helpers/sse-factories.js";
import {
	callOf,
	inputAfter,
	type ToolReading,
} from "../../helpers/tool-input-readings.js";

describe("a call's row after any readings of it", () => {
	let store: EffectProjectionHarness;
	let calls = 0;
	beforeAll(() => {
		store = makeEffectProjectionHarness();
	});
	afterAll(() => store.dispose());

	const session = async (provider: string, id = `call-${calls++}`) => {
		await store.query(
			"INSERT OR IGNORE INTO sessions (id, provider, title, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
			[id, provider, "Test"],
		);
		return id;
	};
	const sink = () => ({
		...createMockEventSink(),
		push: (event: Parameters<EffectProjectionHarness["ingest"]>[0]) =>
			store.ingestion.ingest(event).pipe(Effect.asVoid),
	});
	const holds = async (
		partId: string,
		accepted: readonly CanonicalToolInput[],
	) => {
		const [row] = await store.query<{ input: string }>(
			"SELECT input FROM message_parts WHERE id = ?",
			[partId],
		);
		expect(row && JSON.parse(row.input)).toEqual(inputAfter(accepted));
	};
	/** Claude's main thread, as one runner after another reads it. */
	const mainThread = (id: string) => {
		const fresh = () => ({
			ctx: partialFake<ClaudeSessionContext>({
				sessionId: id,
				workspaceRoot: "/tmp/ws",
				configDir: configuredClaudeConfigDir("/tmp/claude-account"),
				inFlightTools: new Map(),
				currentTurnId: "turn-1",
				currentModel: "claude-sonnet-5",
				lastAssistantUuid: undefined,
				turnCount: 0,
				stopped: false,
				tasks: makeRunnerTaskTable().session(id),
			}),
			translator: new ClaudeEventTranslator({ getSink: sink }),
		});
		let runner = fresh();
		const send = (fields: object) =>
			Effect.runPromise(
				runner.translator.translate(
					runner.ctx,
					partialFake<SDKMessage>({
						parent_tool_use_id: null,
						uuid: "00000000-0000-0000-0000-000000000003",
						session_id: "sdk-main",
						...fields,
					} as never),
				),
			);
		return {
			send,
			stream: (event: object) => send({ type: "stream_event", event }),
			flush: () =>
				Effect.runPromise(runner.translator.flushPendingTools(runner.ctx)),
			restart: () => {
				runner = fresh();
			},
		};
	};
	const always = <Story>(
		stories: fc.Arbitrary<Story>,
		told: (story: Story) => Promise<void>,
	) => fc.assert(fc.asyncProperty(stories, told), { numRuns: 150 });

	it("from Claude's main thread", () => {
		const DESCRIPTION = "Run the dev server";
		type Step =
			| { readonly whole: ToolReading }
			| { readonly streamedAgain: ToolReading }
			| "restart"
			| "result"
			| "task"
			| "turn ends";
		return always(
			callOf((reading) =>
				fc.record({
					// A stream can break, and a call can reach us as a task alone.
					streamed: fc.option(fc.record({ reading, broken: fc.boolean() }), {
						freq: 6,
					}),
					early: fc.array(reading, { maxLength: 2 }),
					startedBy: fc.constantFrom(
						"its stop",
						"its stop",
						"turn ends",
						"no one",
					),
					later: fc.array(
						fc.oneof(
							{ weight: 4, arbitrary: fc.record({ whole: reading }) },
							{ weight: 1, arbitrary: fc.record({ streamedAgain: reading }) },
							{
								weight: 3,
								arbitrary: fc.constantFrom(
									"restart" as const,
									"result" as const,
									"task" as const,
									"turn ends" as const,
								),
							},
						) satisfies fc.Arbitrary<Step>,
						{ maxLength: 6 },
					),
				}),
			),
			async ({ streamed, early, startedBy, later }) => {
				const id = await session("claude");
				const toolId = `${id}-tool`;
				const { send, stream, flush, restart } = mainThread(id);
				const whole = ({ name, args }: ToolReading) =>
					send({
						type: "assistant",
						message: {
							id: `${id}-reply`,
							type: "message",
							role: "assistant",
							content: [{ type: "tool_use", id: toolId, name, input: args }],
							model: "claude-sonnet-5",
						},
					});
				const read = ({ name, args }: ToolReading) => claudeInput(name, args);
				const streamCall = async (name: string, json: string) => {
					await stream({
						type: "message_start",
						message: { id: `${id}-reply`, type: "message", role: "assistant" },
					});
					await stream({
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: toolId, name, input: {} },
					});
					await stream({
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: json },
					});
				};

				const accepted: CanonicalToolInput[] = [];
				if (streamed) {
					const { name, args } = streamed.reading;
					const json = JSON.stringify(args);
					await streamCall(name, streamed.broken ? json.slice(0, -1) : json);
					for (const one of early) await whole(one);
					if (startedBy === "its stop")
						await stream({ type: "content_block_stop", index: 0 });
					else if (startedBy === "turn ends") await flush();
					else restart();
					if (startedBy !== "no one")
						accepted.push(
							claudeInput(name, streamed.broken ? {} : args),
							...early.map(read),
						);
				}
				for (const step of later) {
					if (step === "restart") restart();
					else if (step === "turn ends") await flush();
					else if (step === "result")
						await send({
							type: "user",
							message: {
								role: "user",
								content: [
									{ type: "tool_result", tool_use_id: toolId, content: "ok" },
								],
							},
						});
					else if (step === "task") {
						await send({
							type: "system",
							subtype: "task_started",
							task_id: `${id}-task`,
							tool_use_id: toolId,
							description: DESCRIPTION,
							task_type: "local_bash",
							subagent_type: "local_bash",
						});
						// The guess stands only where the call has no row.
						if (accepted.length === 0)
							accepted.push(claudeInput("Bash", { command: DESCRIPTION }));
					} else if ("streamedAgain" in step) {
						// By a new runner, which cannot know that the call has a row.
						restart();
						const { name, args } = step.streamedAgain;
						await streamCall(name, JSON.stringify(args));
						await stream({ type: "content_block_stop", index: 0 });
						accepted.push(read(step.streamedAgain));
					} else {
						await whole(step.whole);
						if (accepted.length > 0) accepted.push(read(step.whole));
					}
				}
				await holds(toolId, accepted);
			},
		);
	});

	it("from OpenCode", () =>
		always(
			callOf((reading) =>
				fc.array(
					fc.record({
						reading,
						status: fc.constantFrom("pending", "running", "completed", "error"),
						restarted: fc.boolean(),
					}),
					{ minLength: 1, maxLength: 6 },
				),
			),
			async (updates) => {
				const id = await session("opencode");
				let translator = new OpenCodeRuntimeEventTranslator();
				for (const { reading, status, restarted } of updates) {
					if (restarted) translator = new OpenCodeRuntimeEventTranslator();
					const events = translator.translate(
						makeSSEEvent("message.part.updated", {
							part: {
								id: `${id}-tool`,
								messageID: `${id}-message`,
								sessionID: id,
								type: "tool",
								tool: reading.name,
								callID: `${id}-call`,
								state: { status, input: reading.args, output: "ok" },
							},
						}),
						id,
					);
					await store.ingestBatch(events ?? []);
				}
				await holds(
					`${id}-tool`,
					updates.map(({ reading: { name, args } }) =>
						openCodeInput(name, args),
					),
				);
			},
		));

	it("from Codex", () => {
		const text = (value: unknown) => (typeof value === "string" ? value : "");
		const item = ({ name, args }: ToolReading, background: boolean) => {
			if (name === "Bash")
				return {
					type: "commandExecution",
					command: text(args["command"]),
					cwd: text(args["description"]),
					status: "completed",
					...(background ? { processId: "terminal-1" } : {}),
				};
			if (name === "Edit")
				return {
					type: "fileChange",
					status: "completed",
					changes: [args["oldString"], args["newString"]].flatMap((diff) =>
						typeof diff === "string"
							? [
									{
										path: text(args["filePath"]),
										diff,
										kind: { type: "update", move_path: null },
									},
								]
							: [],
					),
				};
			return {
				type: "mcpToolCall",
				server: "db",
				tool: name,
				arguments: args,
				status: "completed",
			};
		};
		return always(
			callOf((reading) =>
				fc.array(
					fc.record({
						started: fc.option(reading),
						background: fc.boolean(),
						completed: fc.option(reading),
						// The reply's text is corrected, so the whole message is stated again.
						snapshot: fc.boolean(),
					}),
					{ minLength: 1, maxLength: 3 },
				),
			),
			async (lives) => {
				const id = await session("codex");
				const accepted: CanonicalToolInput[] = [];
				for (const [life, story] of lives.entries()) {
					// A new process numbers its events afresh; the store must not take them for the old ones.
					let state: CodexItemState = {
						sessionId: id,
						turnId: "turn",
						messageId: `${id}-message`,
						providerId: "codex",
						threadId: "thread",
						now: 1,
						sequence: life * 1000,
						parts: [],
						tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					};
					const apply = async (method: string, params: object) => {
						const decoded = decodeNotification({
							method,
							params: { threadId: "thread", turnId: "turn", ...params },
						});
						if (decoded._tag !== "known")
							throw new Error(`Invalid ${method} fixture`);
						const [next, events] = mapCodexItem(state, decoded);
						state = next;
						await store.ingestBatch(events);
					};
					const held = () => {
						const part = state.parts.find(({ kind }) => kind === "tool");
						if (part?.kind !== "tool") throw new Error("The call was not read");
						return part.input;
					};
					if (story.started) {
						const started = item(story.started, story.background);
						await apply("item/started", { item: { id: "call", ...started } });
						if (accepted.length === 0 || "processId" in started)
							accepted.push(held());
					}
					if (story.completed) {
						await apply("item/completed", {
							item: { id: "call", ...item(story.completed, false) },
						});
						accepted.push(held());
					}
					if (story.snapshot) {
						await apply("item/agentMessage/delta", {
							itemId: "reply",
							delta: "draft",
						});
						await apply("item/completed", {
							item: { id: "reply", type: "agentMessage", text: "final" },
						});
						if (state.parts.some(({ kind }) => kind === "tool"))
							accepted.push(held());
						// A whole message without the call takes its row away.
						else accepted.length = 0;
					}
				}
				if (accepted.length > 0)
					await holds(`${id}-message:tool:call`, accepted);
			},
		);
	});

	it("from Cursor", () => {
		const call = ({ name, args }: ToolReading) => {
			if (name === "Bash")
				return {
					type: "shell",
					args: {
						command: args["command"],
						workingDirectory: args["description"],
						timeout: args["timeout"],
					},
				};
			if (name === "Edit")
				return { type: "edit", args: { path: args["filePath"] } };
			return { type: name, args };
		};
		const read = (reading: ToolReading) =>
			cursorToolInput(cursorToolCall(call(reading) as never)).input;
		return always(
			callOf((reading) =>
				fc.record({
					// A subagent's calls come nested in its Task, and its end states them all once more.
					nested: fc.boolean(),
					lives: fc.array(
						fc.record({
							progress: fc.boolean(),
							started: reading,
							partials: fc.array(reading, { maxLength: 2 }),
							completed: fc.option(reading),
						}),
						{ minLength: 1, maxLength: 3 },
					),
				}),
			),
			async ({ nested, lives }) => {
				const id = await session("cursor");
				let owner = id;
				const accepted: CanonicalToolInput[] = [];
				// A subagent's reply takes a new id in a new process, so its rows never meet a restart.
				for (const life of nested ? lives.slice(0, 1) : lives) {
					const events = new CursorTurnEvents(
						id,
						`${id}-message`,
						sink(),
						process.cwd(),
						{
							ensure: ({ childSessionId }) =>
								Effect.promise(async () => {
									owner = await session("cursor", childSessionId);
								}),
						},
					);
					const delta = (update: object) =>
						Effect.runPromise(
							events.delta(
								nested
									? {
											type: "tool-call-delta",
											callId: "task",
											taskUpdate: update,
										}
									: update,
							),
						);
					const task = (type: string, result?: object) =>
						Effect.runPromise(
							events.delta({
								type,
								callId: "task",
								toolCall: {
									type: "task",
									args: {},
									...(result ? { result } : {}),
								},
							}),
						);
					if (nested) await task("tool-call-started");
					if (life.progress)
						await delta({ type: "tool-requests-listed", callCount: 2 });
					const update = (
						type: string,
						reading: ToolReading,
						result?: object,
					) =>
						delta({
							type,
							callId: "call",
							toolCall: { ...call(reading), ...(result ? { result } : {}) },
						});
					await update("tool-call-started", life.started);
					if (accepted.length === 0 || life.progress)
						accepted.push(read(life.started));
					for (const partial of life.partials) {
						await update("partial-tool-call", partial);
						accepted.push(read(partial));
					}
					if (life.completed) {
						await update("tool-call-completed", life.completed, {
							status: "success",
							value: {},
						});
						accepted.push(read(life.completed));
					}
					if (nested) {
						const step = { command: "echo hi" };
						await task("tool-call-completed", {
							status: "success",
							value: {
								isBackground: false,
								conversationSteps: [
									{
										toolCall: {
											toolCallId: "call",
											shellToolCall: { args: step, result: { success: {} } },
										},
									},
									{ assistantMessage: { text: "Done" } },
								],
							},
						});
						// Its end completes a call still open.
						if (!life.completed)
							accepted.push({ tool: "Bash", command: step.command });
					}
				}
				const [row] = await store.query<{ id: string }>(
					`SELECT mp.id FROM message_parts mp JOIN messages m ON m.id = mp.message_id
					WHERE m.session_id = ? AND mp.call_id = 'call'`,
					[owner],
				);
				await holds(row?.id ?? "", accepted);
			},
		);
	});

	// The row's changes follow from its input unless the result states them.
	const EDIT = {
		file_path: "/tmp/ws/a.ts",
		old_string: "old",
		new_string: "new",
	};
	const CHANGES = [
		{ path: "/tmp/ws/a.ts", kind: "update", before: "old", after: "new" },
	];
	const shown = async (id: string, partIds: readonly string[]) => {
		const { messages } = await store.transcriptPage(id, {
			limit: 50,
			previewTools: true,
		});
		const parts = messageRowsToHistory(messages, {
			pageSize: 50,
		}).messages.flatMap((message) => message.parts ?? []);
		return partIds.map((partId) => {
			const state = parts.find((part) => part.id === partId)?.state;
			return { status: state?.status, changes: state?.fileChanges };
		});
	};
	const edit = (id: string, input: object) => ({
		type: "tool_use",
		id,
		name: "Edit",
		input,
	});
	const ended = (id: string, failed = false) => ({
		type: "tool_result",
		tool_use_id: id,
		content: failed ? "no" : "done",
		is_error: failed,
	});

	it("shows the changes of a child's Edit first read empty, and none for a failed one", async () => {
		const id = await session("claude");
		const [good, bad] = [`${id}-good`, `${id}-bad`];
		const says = (
			type: "user" | "assistant",
			uuid: string,
			content: readonly object[],
		) => ({
			type,
			uuid: `${id}-${uuid}`,
			session_id: "sdk-child",
			parent_tool_use_id: null,
			parent_agent_id: null,
			message: { role: type, content },
		});
		const { events } = stageSessionMessagesToEvents({
			childSessionId: id,
			messages: [
				says("assistant", "1", [edit(good, {}), edit(bad, {})]),
				says("assistant", "2", [edit(good, EDIT), edit(bad, EDIT)]),
				says("user", "3", [ended(good), ended(bad, true)]),
			],
			cursor: {
				messageRoles: new Map(),
				textOffsets: new Map(),
				toolCompletions: new Set(),
			},
		});
		await store.ingestBatch(events);
		expect(await shown(id, [good, bad])).toEqual([
			{ status: "completed", changes: CHANGES },
			{ status: "error", changes: undefined },
		]);
	});

	it("shows the changes of a main-thread Edit its whole message corrects, with two results in one message", async () => {
		const id = await session("claude");
		const [good, bad] = [`${id}-good`, `${id}-bad`];
		const { send, stream } = mainThread(id);
		await stream({
			type: "message_start",
			message: { id: `${id}-reply`, type: "message", role: "assistant" },
		});
		for (const [index, toolId] of [good, bad].entries()) {
			await stream({
				type: "content_block_start",
				index,
				content_block: edit(toolId, {}),
			});
			await send({
				type: "assistant",
				message: {
					id: `${id}-reply`,
					type: "message",
					role: "assistant",
					content: [edit(toolId, EDIT)],
					model: "claude-sonnet-5",
				},
			});
			await stream({ type: "content_block_stop", index });
		}
		await send({
			type: "user",
			message: { role: "user", content: [ended(good), ended(bad, true)] },
			tool_use_result: { filePath: "/tmp/ws/other.ts", content: "not theirs" },
		});
		const [first, second] = await shown(id, [good, bad]);
		expect(first).toEqual({ status: "completed", changes: CHANGES });
		expect(second?.status).toBe("error");
		expect(second?.changes ?? []).toEqual([]);
	});
});
