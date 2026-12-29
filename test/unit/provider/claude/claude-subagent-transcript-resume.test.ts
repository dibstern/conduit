import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import fc from "fast-check";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { ProviderRuntimeEvent } from "../../../../src/lib/contracts/providers/provider-runtime-event.js";
import { ProviderRuntimeIngestionTag } from "../../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { sessionPickEvents } from "../../../../src/lib/domain/project-services/Services/session-pick.js";
import { ClaudeEventPersistEffectTag } from "../../../../src/lib/persistence/effect/claude-event-persist-effect.js";
import { EventStoreEffectTag } from "../../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../../src/lib/persistence/events.js";
import { ClaudeEventTranslator } from "../../../../src/lib/provider/claude/claude-event-translator.js";
import { applyClaudeOwnershipDecisionEffect } from "../../../../src/lib/provider/claude/claude-message-ownership-runtime.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import { stageSessionMessagesToEvents } from "../../../../src/lib/provider/claude/claude-subagent-materializer.js";
import type {
	ClaudeSessionContext,
	SDKMessage,
	SessionMessage,
} from "../../../../src/lib/provider/claude/types.js";
import { makeRunnerTaskTable } from "../../../../src/lib/provider/runner/runner-task-table.js";
import type { EventSink } from "../../../../src/lib/provider/types.js";
import { ProviderRuntimeIngestionLive } from "../../../helpers/daemon-turns.js";
import { partialFake } from "../../../helpers/partial-fake.js";

// Test seams: ownership's route-transcript operation, real runtime ingestion,
// and the SQLite message/part projections used to serve session history.
const PARENT = "transcript-parent";
const CHILD = "transcript-child";
const MESSAGE = "2be3b9f8-91a1-4bb7-b718-e2f41a381493";
const TOOL = "tool-resume";

function message(
	type: "user" | "assistant",
	uuid: string,
	content: readonly unknown[],
): SessionMessage {
	return {
		type,
		uuid,
		session_id: "sdk-child",
		parent_tool_use_id: null,
		parent_agent_id: null,
		message: { role: type, content },
	};
}

function transcript(text = "echo", completed = false, thinking = "reason") {
	return [
		message("user", "4be3b9f8-91a1-4bb7-b718-e2f41a381493", [
			{ type: "text", text: "inspect" },
		]),
		message("assistant", MESSAGE, [
			{ type: "thinking", thinking: "" },
			{
				type: "tool_use",
				id: TOOL,
				name: "Read",
				input: { file_path: "/tmp/example" },
			},
			{ type: "text", text },
			{ type: "thinking", thinking },
		]),
		...(completed
			? [
					message("user", "6be3b9f8-91a1-4bb7-b718-e2f41a381493", [
						{
							type: "tool_result",
							tool_use_id: TOOL,
							content: "file contents",
						},
					]),
				]
			: []),
	];
}

function context(sink: EventSink): ClaudeSessionContext {
	return {
		sessionId: PARENT,
		workspaceRoot: "/tmp/ws",
		configDir: configuredClaudeConfigDir("/tmp/claude-account"),
		startedAt: "2026-10-16T00:00:00Z",
		promptQueue: {
			enqueue: () => Effect.void,
			recall: () => Effect.succeed(false),
			close: () => Effect.void,
			async *[Symbol.asyncIterator]() {},
		},
		query: (async function* () {})() as ClaudeSessionContext["query"],
		approvalResolvers: new Map(),
		questionResolvers: new Map(),
		inFlightTools: new Map(),
		eventSink: sink,
		currentTurnId: "turn-1",
		turnInFlight: true,
		currentModel: "claude-sonnet-5",
		resumeSessionId: undefined,
		lastAssistantUuid: undefined,
		turnCount: 0,
		stopped: false,
	};
}

function withStore<A, E, R>(test: Effect.Effect<A, E, R>) {
	const dir = mkdtempSync(join(tmpdir(), "conduit-transcript-resume-"));
	const persistence = makePersistenceEffectLayer(
		join(dir, "events.db"),
		"test-project",
	);
	return test.pipe(
		Effect.provide(
			Layer.merge(
				persistence,
				ProviderRuntimeIngestionLive.pipe(Layer.provide(persistence)),
			),
		),
		Effect.ensuring(
			Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
		),
	);
}

const setup = Effect.gen(function* () {
	const store = yield* EventStoreEffectTag;
	const runner = yield* ProjectionRunnerEffectTag;
	const persist = yield* ClaudeEventPersistEffectTag;
	const ingestion = yield* ProviderRuntimeIngestionTag;
	const read = yield* ReadQueryEffectTag;
	yield* runner.recover();
	yield* runner.projectBatch(
		yield* store.appendBatch([
			canonicalEvent(
				"session.created",
				PARENT,
				{
					sessionId: PARENT,
					title: "Parent",
					provider: "claude",
					providerSessionId: "sdk-parent",
				},
				{ provider: "claude" },
			),
			...sessionPickEvents(PARENT, {
				harness: "claude",
				model: { providerId: "claude", modelId: "sonnet" },
				effort: "high",
				contextWindow: "1m",
			}),
		]),
	);
	yield* persist.ensureClaudeSubagentSession({
		childSessionId: CHILD,
		parentSessionId: PARENT,
		providerSessionId: "sdk-child",
		title: "Child",
	});
	const emitted: ProviderRuntimeEvent[] = [];
	const sink: EventSink = {
		push: (event) =>
			ingestion.ingest(event).pipe(
				Effect.tap(() =>
					Effect.sync(() => {
						emitted.push(event);
					}),
				),
				Effect.asVoid,
			),
		requestPermission: () => Effect.succeed({ decision: "once" as const }),
		requestQuestion: () => Effect.succeed({}),
		resolvePermission: () => Effect.void,
		resolveQuestion: () => Effect.void,
	};
	const feed = (
		ctx: ClaudeSessionContext,
		messages: readonly SessionMessage[],
	) =>
		applyClaudeOwnershipDecisionEffect(undefined, ctx, {
			kind: "route-transcript",
			childSessionId: CHILD,
			messages,
		});
	const parts = () =>
		read
			.getSessionMessagesWithParts(CHILD)
			.pipe(Effect.map((messages) => messages.flatMap((item) => item.parts)));
	return { store, persist, ingestion, emitted, sink, feed, parts };
});

afterEach(() => vi.restoreAllMocks());

describe("Claude subagent transcripts across session contexts", () => {
	it.effect("retains a parent launcher's run on a delayed child link", () =>
		withStore(
			Effect.gen(function* () {
				const { emitted, sink } = yield* setup;
				const ctx = context(sink);
				ctx.currentRunId = "new-run";
				ctx.toolRunIds = new Map([["launcher", "launcher-run"]]);
				const link = yield* applyClaudeOwnershipDecisionEffect(undefined, ctx, {
					kind: "open-child",
					childSessionId: "later-child",
					taskId: "later-task",
					toolUseId: "launcher",
					issuer: { kind: "parent" },
					issuingMessageId: "launcher-message",
				});
				if (link) yield* link;
				expect(
					emitted.find((event) => event.type === "tool.running")?.runId,
				).toBe("launcher-run");
			}),
		),
	);
	it.effect(
		"emits nothing for persisted messages, indexed text, empty thinking and completed tools in a fresh context",
		() =>
			withStore(
				Effect.gen(function* () {
					const { store, emitted, sink, feed, parts } = yield* setup;
					yield* feed(context(sink), transcript("echo", true));
					const before = JSON.stringify(yield* parts());
					const count = (yield* store.readBySession(CHILD)).length;
					emitted.length = 0;
					yield* feed(context(sink), transcript("echo", true));
					expect(emitted).toEqual([]);
					expect((yield* store.readBySession(CHILD)).length).toBe(count);
					expect(JSON.stringify(yield* parts())).toBe(before);
				}),
			),
	);

	it.effect(
		"emits only the new suffix and a later message's tool result, retaining the issuing message",
		() =>
			withStore(
				Effect.gen(function* () {
					const { emitted, sink, feed, parts } = yield* setup;
					yield* feed(context(sink), transcript());
					emitted.length = 0;
					yield* feed(context(sink), transcript("echoecho", true));
					expect(emitted.map(({ type, data }) => ({ type, data }))).toEqual([
						{
							type: "text.delta",
							data: {
								messageId: MESSAGE,
								partId: `${MESSAGE}-2`,
								text: "echo",
							},
						},
						{
							type: "tool.completed",
							data: {
								messageId: MESSAGE,
								partId: TOOL,
								result: "file contents",
								outcome: "succeeded",
							},
						},
					]);
					const projected = yield* parts();
					expect(
						projected.find((part) => part.id === `${MESSAGE}-2`)?.text,
					).toBe("echoecho");
					expect(projected.find((part) => part.id === TOOL)).toMatchObject({
						message_id: MESSAGE,
						status: "completed",
						result: '"file contents"',
					});
				}),
			),
	);

	it.effect(
		"retains a persisted tool's owner when only its later result is delivered after restart",
		() =>
			withStore(
				Effect.gen(function* () {
					const { emitted, sink, feed, parts } = yield* setup;
					yield* feed(context(sink), transcript());
					emitted.length = 0;
					yield* feed(context(sink), transcript("echo", true).slice(-1));
					expect(emitted).toHaveLength(1);
					expect(emitted[0]?.data).toMatchObject({
						messageId: MESSAGE,
						partId: TOOL,
					});
					expect(
						(yield* parts()).find((part) => part.id === TOOL)?.status,
					).toBe("completed");
				}),
			),
	);

	it.effect(
		"re-emits cascade-deleted parts after a message replacement even when their event ids already exist",
		() =>
			withStore(
				Effect.gen(function* () {
					const { store, persist, emitted, sink, feed, parts } = yield* setup;
					yield* feed(context(sink), transcript("echo", true));
					// Commit the replacement after the removal's tombstone version so
					// ingestion accepts it; replay must still reproduce the FK cascade.
					yield* persist.persistEvent(
						canonicalEvent(
							"message.removed",
							CHILD,
							{ messageId: MESSAGE },
							{ provider: "claude" },
						),
					);
					yield* persist.persistEvent(
						canonicalEvent(
							"message.created",
							CHILD,
							{ messageId: MESSAGE, sessionId: CHILD, role: "assistant" },
							{ provider: "claude" },
						),
					);
					expect(
						(yield* parts()).filter((part) => part.message_id === MESSAGE),
					).toEqual([]);
					emitted.length = 0;
					yield* feed(context(sink), transcript("echo", true));
					expect(emitted.map((event) => event.type)).toEqual([
						"thinking.start",
						"thinking.end",
						"tool.started",
						"text.delta",
						"thinking.start",
						"thinking.delta",
						"thinking.end",
						"tool.completed",
					]);
					expect(
						(yield* parts()).filter((part) => part.message_id === MESSAGE),
					).toEqual(
						expect.arrayContaining([
							expect.objectContaining({
								id: `${MESSAGE}-0`,
								text: "",
								status: "completed",
							}),
							expect.objectContaining({ id: `${MESSAGE}-2`, text: "echo" }),
							expect.objectContaining({
								id: `${MESSAGE}-3`,
								text: "reason",
								status: "completed",
							}),
							expect.objectContaining({
								id: TOOL,
								status: "completed",
								result: '"file contents"',
							}),
						]),
					);
					emitted.length = 0;
					yield* feed(context(sink), transcript("echo", true));
					expect(emitted).toEqual([]);

					const liveParts = (yield* parts())
						.filter((part) => part.message_id === MESSAGE)
						.map(({ id, text }) => ({ id, text }))
						.sort((a, b) => a.id.localeCompare(b.id));
					const events = yield* store.readFromSequence(0);
					yield* withStore(
						Effect.gen(function* () {
							const replayStore = yield* EventStoreEffectTag;
							const replayRunner = yield* ProjectionRunnerEffectTag;
							const replayRead = yield* ReadQueryEffectTag;
							const liveEvents = events.filter(
								(event) =>
									event.type !== "session.read" &&
									event.type !== "session.unread" &&
									event.type !== "tool.input_updated" &&
									// 82tn.51: a rewind and its undo are head moves now.
									event.type !== "session.rewound" &&
									event.type !== "session.rewind_undone" &&
									// c1sda.1: Session Workspace records session.workspace_reserved.
									event.type !== "session.launch_reserved",
							);
							expect(liveEvents).toHaveLength(events.length);
							yield* replayStore.appendBatch(liveEvents);
							const recovered = yield* replayRunner.recover();
							expect(recovered.startCursor).toBe(0);
							expect(recovered.totalReplayed).toBeGreaterThan(0);
							expect(yield* replayRunner.getFailures()).toEqual([]);
							const replayedParts =
								(yield* replayRead.getSessionMessagesWithParts(CHILD))
									.flatMap((item) => item.parts)
									.filter((part) => part.message_id === MESSAGE)
									.map(({ id, text }) => ({ id, text }))
									.sort((a, b) => a.id.localeCompare(b.id));
							expect(replayedParts).toEqual(liveParts);
						}),
					);
				}),
			),
	);

	it.effect(
		"materializes a child with no message rows and never re-emits persisted thinking, including empty parts",
		() =>
			withStore(
				Effect.gen(function* () {
					const { emitted, sink, feed, parts } = yield* setup;
					expect(yield* parts()).toEqual([]);
					yield* feed(context(sink), transcript());
					emitted.length = 0;
					yield* feed(context(sink), transcript("echo", false, "reasonreason"));
					yield* feed(context(sink), [
						message("assistant", MESSAGE, [
							{ type: "thinking", thinking: "later thought" },
						]),
					]);
					expect(emitted).toEqual([]);
					expect(
						(yield* parts()).find((part) => part.id === `${MESSAGE}-0`)?.text,
					).toBe("");
					expect(
						(yield* parts()).find((part) => part.id === `${MESSAGE}-3`)?.text,
					).toBe("reason");
				}),
			),
	);

	it.effect(
		"uses stable ids across clocks, distinguishes repeated slices by offset, and silently skips duplicate batches",
		() =>
			withStore(
				Effect.gen(function* () {
					const { ingestion, store, parts } = yield* setup;
					const cursor = () => ({
						messageRoles: new Map<string, "user" | "assistant">(),
						textOffsets: new Map<string, number>(),
						toolInputs: new Map(),
						toolCompletions: new Set<string>(),
					});
					vi.spyOn(Date, "now").mockReturnValue(1_000);
					const first = stageSessionMessagesToEvents({
						childSessionId: CHILD,
						messages: transcript("echo", true),
						cursor: cursor(),
					});
					vi.mocked(Date.now).mockReturnValue(9_000);
					const repeated = stageSessionMessagesToEvents({
						childSessionId: CHILD,
						messages: transcript("echo", true),
						cursor: cursor(),
					});
					expect(repeated.events.map((event) => event.eventId)).toEqual(
						first.events.map((event) => event.eventId),
					);
					const grown = stageSessionMessagesToEvents({
						childSessionId: CHILD,
						messages: transcript("echoecho", true, "reasonreason"),
						cursor: first.cursor,
					});
					const original = first.events.find(
						(event) =>
							event.type === "text.delta" &&
							event.providerRefs.providerMessageId === MESSAGE,
					);
					const suffix = grown.events.find(
						(event) => event.type === "text.delta",
					);
					expect(suffix?.data).toEqual(original?.data);
					expect(suffix?.eventId).not.toBe(original?.eventId);
					expect(grown.events.map((event) => event.type)).toEqual([
						"text.delta",
					]);
					yield* ingestion.ingestBatch(first.events);
					const before = JSON.stringify(yield* parts());
					const count = (yield* store.readBySession(CHILD)).length;
					yield* ingestion.ingestBatch([
						...repeated.events,
						...grown.events,
						...repeated.events,
					]);
					expect(
						(yield* parts()).find((part) => part.id === `${MESSAGE}-2`)?.text,
					).toBe("echoecho");
					expect((yield* store.readBySession(CHILD)).length).toBe(
						count + grown.events.length,
					);
					yield* ingestion.ingestBatch(repeated.events);
					expect(JSON.stringify(yield* parts())).not.toBe(before);
					const after = JSON.stringify(yield* parts());
					yield* ingestion.ingestBatch(repeated.events);
					expect(JSON.stringify(yield* parts())).toBe(after);
				}),
			),
	);
});

// What a thread's cursor holds of its calls can be lost between any two messages: a child's with the
// process that read it, the main thread's with its translator. The ways that could go wrong:
// 1. A call stored with an input that launches nothing never gets the one that does.
// 2. An input the row already shows is written again.
// 3. An input that a later one replaced comes back.
// 4. A call's end loses what the call changed, or names another message than its row's.
describe("a cursor cut between any two messages", () => {
	const TOOLS = ["Bash", "Monitor", "Agent", "Edit"] as const;
	type ToolName = (typeof TOOLS)[number];
	const SAID = ["first", "second", "third", "", null] as const;
	type Said = (typeof SAID)[number];
	/** `null` is an input that has not arrived. */
	const inputOf = (name: ToolName, said: Said) => {
		if (said === null) return {};
		if (name === "Agent")
			return { description: "Look", prompt: "Look", subagent_type: said };
		if (name === "Edit")
			return { file_path: "/tmp/ws/a.ts", old_string: "a", new_string: said };
		return { command: said };
	};
	const said = fc.constantFrom(...SAID);
	const name = fc.constantFrom(...TOOLS);

	/** Delivers a story whole, then once more for each place its cursor can be cut, and compares. */
	const sameWhereverCut = <Delivery>(
		deliveries: (id: string) => readonly Delivery[],
		thread: (
			ctx: ClaudeSessionContext,
			persist: Effect.Success<typeof setup>["persist"],
		) => (delivery: Delivery) => Effect.Effect<void, unknown>,
		restored: (ctx: ClaudeSessionContext) => ClaudeSessionContext,
	) =>
		Effect.gen(function* () {
			const { persist, sink, emitted } = yield* setup;
			const read = yield* ReadQueryEffectTag;
			let threads = 0;
			const told = (cut: number | undefined) =>
				Effect.gen(function* () {
					const id = `thread-${threads++}`;
					yield* persist.ensureClaudeSubagentSession({
						childSessionId: id,
						parentSessionId: PARENT,
						providerSessionId: `sdk-${id}`,
						title: id,
					});
					emitted.length = 0;
					let ctx: ClaudeSessionContext = {
						...context(sink),
						sessionId: id,
						tasks: makeRunnerTaskTable().session(id),
					};
					let deliver = thread(ctx, persist);
					for (const [n, delivery] of deliveries(id).entries()) {
						if (n === cut) {
							ctx = restored(ctx);
							deliver = thread(ctx, persist);
						}
						yield* deliver(delivery);
					}
					const rows = (yield* read.getSessionMessagesWithParts(id)).flatMap(
						({ parts }) =>
							parts
								.filter(({ type }) => type === "tool")
								.map((part) => ({
									id: part.id,
									message: part.message_id,
									tool: part.tool_name,
									input: part.input,
									status: part.status,
									result: part.result,
								})),
					);
					const sent = emitted
						.filter(({ type }) => type.startsWith("tool."))
						.map(({ type, data }) => ({ type, data }));
					return JSON.parse(
						JSON.stringify({ rows, sent }).replaceAll(id, "thread"),
					);
				});
			const unbroken = yield* told(undefined);
			for (const cut of deliveries("").keys())
				expect(yield* told(cut), `cut before message ${cut}`).toEqual(unbroken);
		});

	beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(1_000));

	const cutEverywhere = <Story, Delivery>(
		stories: fc.Arbitrary<Story>,
		deliveries: (story: Story, id: string) => readonly Delivery[],
		thread: Parameters<typeof sameWhereverCut<Delivery>>[1],
		restored: Parameters<typeof sameWhereverCut<Delivery>>[2],
	) =>
		Effect.promise(() =>
			fc.assert(
				fc.asyncProperty(stories, (story) =>
					Effect.runPromise(
						withStore(
							sameWhereverCut((id) => deliveries(story, id), thread, restored),
						),
					),
				),
				{ numRuns: 40 },
			),
		);

	it.effect(
		"a child's calls end as the unbroken cursor leaves them",
		() =>
			cutEverywhere(
				fc
					.array(
						fc.record({
							call: fc.nat(1),
							says: fc.oneof(
								{ weight: 4, arbitrary: said },
								{ weight: 1, arbitrary: fc.constant("ends" as const) },
							),
							// A frame of the child's stream, a read of its transcript from the start, or a
							// frame and then a read that lacks it.
							read: fc.constantFrom("frame", "whole", "behind"),
						}),
						{ minLength: 1, maxLength: 7 },
					)
					.chain((steps) =>
						fc.record({
							// Only a call already read ends.
							steps: fc.constant(
								steps.filter(
									({ call, says }, n) =>
										says !== "ends" ||
										steps
											.slice(0, n)
											.some(
												(step) => step.call === call && step.says !== "ends",
											),
								),
							),
							names: fc.tuple(name, name),
						}),
					),
				({ steps, names }, id) => {
					const messages = [
						message("user", `${id}-prompt`, [{ type: "text", text: "go" }]),
						...steps.map(({ call, says }, n) =>
							says === "ends"
								? message("user", `${id}-${n}`, [
										{
											type: "tool_result",
											tool_use_id: `${id}-call-${call}`,
											content: "done",
										},
									])
								: message("assistant", `${id}-${n}`, [
										{
											type: "tool_use",
											id: `${id}-call-${call}`,
											name: names[call],
											input: inputOf(names[call] ?? "Bash", says),
										},
									]),
						),
					];
					return messages.flatMap((_, n) => {
						const read = steps[n - 1]?.read;
						const whole = messages.slice(0, n + 1);
						if (read === "whole") return [whole];
						const frame = messages.slice(n, n + 1);
						return read === "behind" ? [frame, whole.slice(0, n)] : [frame];
					});
				},
				(ctx) => (messages) =>
					applyClaudeOwnershipDecisionEffect(undefined, ctx, {
						kind: "route-transcript",
						childSessionId: ctx.sessionId,
						messages,
					}).pipe(Effect.asVoid),
				(ctx) => ({ ...ctx, subagentTranscripts: new Map() }),
			),
		60_000,
	);

	it.effect(
		"the main thread's calls end as the unbroken translator leaves them",
		() =>
			cutEverywhere(
				fc.array(
					fc.record({
						name,
						streamed: said,
						early: fc.array(said, { maxLength: 1 }),
						late: fc.array(said, { maxLength: 3 }),
						backgrounded: fc.boolean(),
						afterStart: fc.array(said, { maxLength: 2 }),
						ends: fc.boolean(),
						startedAgain: fc.boolean(),
					}),
					{ minLength: 1, maxLength: 2 },
				),
				// A call streams whole or not at all, so nothing cuts it. A turn's calls share one reply,
				// as the translator names all of a turn's content after its first message.
				(calls, id) =>
					calls.flatMap((call, n) => {
						const toolId = `${id}-call-${n}`;
						const sdk = (fields: object) =>
							partialFake<SDKMessage>({
								parent_tool_use_id: null,
								uuid: "00000000-0000-0000-0000-000000000003",
								session_id: "sdk-main",
								...fields,
							} as never);
						const streams = (event: object) =>
							sdk({ type: "stream_event", event });
						const block = (input: unknown) => ({
							type: "tool_use",
							id: toolId,
							name: call.name,
							input,
						});
						const snapshots = (inputs: readonly Said[]) =>
							inputs.map((input) =>
								sdk({
									type: "assistant",
									message: {
										id: `${id}-reply`,
										type: "message",
										role: "assistant",
										content: [block(inputOf(call.name, input))],
										model: "claude-sonnet-5",
									},
								}),
							);
						const only = (sent: SDKMessage) => [sent];
						const taskStarts = sdk({
							type: "system",
							subtype: "task_started",
							task_id: `${id}-task-${n}`,
							tool_use_id: toolId,
							description: "Run the dev server",
							task_type: "local_bash",
							subagent_type: "local_bash",
						});
						return [
							[
								streams({
									type: "message_start",
									message: {
										id: `${id}-reply`,
										type: "message",
										role: "assistant",
									},
								}),
								streams({
									type: "content_block_start",
									index: 0,
									content_block: block({}),
								}),
								streams({
									type: "content_block_delta",
									index: 0,
									delta: {
										type: "input_json_delta",
										partial_json: JSON.stringify(
											inputOf(call.name, call.streamed),
										),
									},
								}),
								...snapshots(call.early),
								streams({ type: "content_block_stop", index: 0 }),
							],
							...snapshots(call.late).map(only),
							...(call.backgrounded ? [[taskStarts]] : []),
							...snapshots(call.afterStart).map(only),
							...(call.ends
								? [
										[
											sdk({
												type: "user",
												message: {
													role: "user",
													content: [
														{
															type: "tool_result",
															tool_use_id: toolId,
															content: "ok",
														},
													],
												},
											}),
										],
									]
								: []),
							...(call.startedAgain ? [[taskStarts]] : []),
							...snapshots(call.afterStart).map(only),
						];
					}),
				(ctx, persist) => {
					const translator = new ClaudeEventTranslator({
						getSink: ({ eventSink }) => eventSink,
						readStoredCall: ({ sessionId }, partId) =>
							persist.readClaudeSubagentTranscript(sessionId, partId),
					});
					return (sent: readonly SDKMessage[]) =>
						Effect.forEach(sent, (one) => translator.translate(ctx, one), {
							discard: true,
						});
				},
				(ctx) => ctx,
			),
		60_000,
	);
});
