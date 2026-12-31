// Failure modes (CONTRACT 6.1, audit r4-3219 F1-F14): a replaced query's
// frame reaches the daemon; its evidence is dropped or stamped with the newer
// querySeq; a dropped request hangs; cleanup is dropped; the old query's
// earlier frames arrive after the new query's, live or replayed.
//
// Query ends (conduit-test-hyx7k.8): a query's end goes missing or goes out twice, whichever of its
// stream and its replacement comes first; it carries the newer querySeq; it follows the settlement
// it caused or the next query's first frame; a late end of a replaced query ends the new one; a
// runner that is itself exiting sends one, ahead of the reason its exit has; an end spooled while
// the daemon is away replays out of order; the runner publishes a list or an idle its provider
// never sent; a replacement that lists nothing keeps the runner from its idle exit.
import { Socket } from "node:net";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { expect, it, vi } from "vitest";
import type { CanonicalEvent } from "../../../src/lib/contracts/stored-event.js";
import { getConfigDir } from "../../../src/lib/daemon/config-persistence.js";
import {
	type ClaudeProviderInstanceDeps,
	makeClaudeSessionRunner,
} from "../../../src/lib/provider/claude/claude-provider-runtime.js";
import { makeClaudeRunnerLaunch } from "../../../src/lib/provider/claude/claude-runner-launch.js";
import type { ClaudeSessionRunnerDeps } from "../../../src/lib/provider/claude/claude-runner-payload.js";
import { configuredClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import { claudeSubagentSessionId } from "../../../src/lib/provider/claude/claude-subagent-materializer.js";
import type {
	CanUseTool,
	SDKMessage,
} from "../../../src/lib/provider/claude/types.js";
import { ClaudeBoundaryError } from "../../../src/lib/provider/event-sink-errors.js";
import type {
	RunnerLaunch,
	RunnerLaunchCallbacks,
} from "../../../src/lib/provider/runner/runner-host.js";
import {
	RUNNER_PROTOCOL_VERSION,
	type RunnerMessage,
	RunnerSocket,
	runnerBuildId,
} from "../../../src/lib/provider/runner/runner-protocol.js";
import { RunnerSinkBindings } from "../../../src/lib/provider/runner/runner-sink-bindings.js";
import {
	currentRunnerQuery,
	type NativeSessionRunner,
	type PreparedSessionTurn,
	type SessionCommand,
	type SessionFailure,
	type SessionOutput,
	type SessionOutputReply,
} from "../../../src/lib/provider/runner/session-runner.js";
import { isRecord } from "../../../src/lib/utils.js";
import {
	createMockQuery,
	makeErrorResult,
	makeSuccessResult,
} from "../../helpers/mock-sdk.js";
import { startRunnerHost } from "../../helpers/runner-host-fixture.js";
import {
	admitRunnerCommand,
	makeRunnerAdmission,
} from "../../helpers/runner-provider-admission.js";

type Emit = Parameters<RunnerLaunch["makeRunner"]>[1];

// The Claude launch's own output callback, recorded as the launch hands it to the payload.
const launched = vi.hoisted(() => ({ output: undefined as Emit | undefined }));
vi.mock("../../../src/lib/provider/claude/claude-sdk-module.js", async () => {
	const { Effect } = await import("effect");
	const { createMockQuery } = await import("../../helpers/mock-sdk.js");
	return {
		loadClaudeSdkTestModule: Effect.succeed({
			claudeSdk: { query: () => createMockQuery([]) },
		}),
	};
});
vi.mock(
	"../../../src/lib/provider/claude/claude-runner-payload.js",
	async (importActual) => {
		const actual =
			await importActual<
				typeof import("../../../src/lib/provider/claude/claude-runner-payload.js")
			>();
		return {
			...actual,
			makeClaudeSessionRunner: (
				...args: Parameters<typeof actual.makeClaudeSessionRunner>
			) => {
				launched.output = args[1];
				return actual.makeClaudeSessionRunner(...args);
			},
		};
	},
);
type OutputFrame = Extract<RunnerMessage, { type: "output" }>;

const event = (
	eventId: string,
	type: "text.delta" | "run.started" | "turn.interrupted" | "turn.completed",
): Extract<SessionOutput, { type: "event" }> => ({
	type: "event",
	sinkId: "sink-1",
	event:
		type === "text.delta"
			? {
					eventId,
					providerId: "claude",
					sessionId: "session-1",
					runId: "run-1",
					type,
					providerRefs: {},
					rawSource: { kind: "claude.sdk" },
					createdAt: 0,
					data: { messageId: "m", partId: "p", text: eventId },
				}
			: type === "run.started"
				? {
						eventId,
						providerId: "claude",
						sessionId: "session-1",
						runId: "run-1",
						type,
						providerRefs: {},
						rawSource: { kind: "claude.sdk" },
						createdAt: 0,
						data: { inputId: "input-1", requestedRunId: "run-1" },
					}
				: {
						eventId,
						providerId: "claude",
						sessionId: "session-1",
						runId: "run-1",
						type,
						providerRefs: {},
						rawSource: { kind: "claude.sdk" },
						createdAt: 0,
						data: { messageId: "m" },
					},
});

const label = (frame: OutputFrame) =>
	`${frame.output.type === "event" ? frame.output.event.eventId : frame.output.type}@${frame.querySeq}`;

/** A query's end as `asked@0` or `unasked@0`, any other frame as its label. */
const endLabel = (frame: OutputFrame) =>
	frame.output.type === "event" &&
	frame.output.event.type === "evidence.query_ended"
		? `${(frame.output.event.data as CanonicalEvent<"evidence.query_ended">["data"]).asked ? "asked" : "unasked"}@${frame.querySeq}`
		: label(frame);

const isConfirmation = ({ output }: OutputFrame) =>
	output.type === "event" && output.event.type === "evidence.tasks_confirmed";

/** Waits until the outputs received so far satisfy `done`. */
type UntilOutputs = (
	done: (outputs: readonly OutputFrame[]) => boolean,
) => Effect.Effect<void>;

/** One in-process runner host on a payload (a fake by default) whose test emits under a chosen query. */
const withHost = (
	body: (host: {
		readonly callbacks: RunnerLaunchCallbacks;
		readonly runner: NativeSessionRunner;
		readonly emit: Emit;
		readonly emitUnder: (
			query: object,
			output: SessionOutput,
		) => Effect.Effect<SessionOutputReply, SessionFailure>;
		readonly outputs: () => readonly OutputFrame[];
		/** Every frame the daemon received, the host's own confirmations included. */
		readonly frames: () => readonly OutputFrame[];
		readonly untilOutputs: UntilOutputs;
		readonly connect: (
			acknowledgedSequence: number,
			replies: boolean,
		) => Effect.Effect<void, unknown, import("effect").Scope.Scope>;
		readonly disconnect: () => Effect.Effect<void>;
		/** Sends the runner a command and waits until it has closed the connection. */
		readonly stopWith: (command: SessionCommand) => Effect.Effect<void>;
		/** Ends the runner as a signal does, and waits until it has closed the connection. */
		readonly signalled: Effect.Effect<void>;
	}) => Effect.Effect<void, unknown, import("effect").Scope.Scope>,
	makePayload: (
		callbacks: RunnerLaunchCallbacks,
		emit: Emit,
	) => ReturnType<RunnerLaunch["makeRunner"]> = () => {
		const executeEffect = () =>
			Effect.die("The fence fixture takes no commands");
		return Effect.succeed({
			hasLiveProcessEffect: () => Effect.succeed(true),
			executeEffect,
			executeNativeEffect: executeEffect,
		});
	},
) =>
	Effect.gen(function* () {
		const host = yield* startRunnerHost(makePayload);
		const { directory, socketPath, callbacks } = host;
		const received: OutputFrame[] = [];
		let arrived = Deferred.makeUnsafe<void>();
		let current: { client: RunnerSocket; closed: Deferred.Deferred<void> } =
			undefined as never;
		const connect = (acknowledgedSequence: number, replies: boolean) =>
			Effect.gen(function* () {
				const socket = new Socket();
				const closed = yield* Deferred.make<void>();
				const hello = yield* Deferred.make<void, SessionFailure>();
				const replayed = yield* Deferred.make<void>();
				socket.once("close", () => Deferred.doneUnsafe(closed, Effect.void));
				const client: RunnerSocket = new RunnerSocket(
					socket,
					(message) => {
						if (message.type === "hello")
							Deferred.doneUnsafe(hello, Effect.void);
						if (message.type === "refused")
							Deferred.doneUnsafe(hello, Effect.fail(message.failure));
						if (message.type === "upgrade-state")
							Deferred.doneUnsafe(replayed, Effect.void);
						if (message.type !== "output") return;
						received.push(message);
						Deferred.doneUnsafe(arrived, Effect.void);
						arrived = Deferred.makeUnsafe<void>();
						if (replies && !socket.writableEnded)
							client.write({
								type: "output-reply",
								outputId: message.outputId,
								sequence: message.sequence,
								result: {},
							});
					},
					(failure) => Deferred.doneUnsafe(hello, Effect.fail(failure)),
				);
				current = { client, closed };
				yield* Effect.tryPromise(
					() =>
						new Promise<void>((done, fail) => {
							socket.once("error", fail);
							socket.connect(socketPath, done);
						}),
				);
				client.write({
					type: "hello",
					driverKind: "claude",
					protocolVersion: RUNNER_PROTOCOL_VERSION,
					buildId: runnerBuildId(),
					config: { workspaceRoot: directory, daemonConfigDir: directory },
				});
				yield* Deferred.await(hello);
				client.write({ type: "replay", acknowledgedSequence });
				yield* Deferred.await(replayed);
			});
		const disconnectClient = () =>
			host.closing(
				Effect.suspend(() => {
					current.client.destroy();
					return Deferred.await(current.closed);
				}),
			);
		yield* connect(0, true);
		yield* Effect.addFinalizer(() =>
			Deferred.isDoneUnsafe(current.closed) ? Effect.void : disconnectClient(),
		);
		const { emit, runner } = yield* host.ready;
		yield* body({
			callbacks,
			runner,
			emit,
			emitUnder: (query, output) =>
				emit(output).pipe(Effect.provideService(currentRunnerQuery, query)),
			outputs: () => received.filter((frame) => !isConfirmation(frame)),
			frames: () => received,
			untilOutputs: (done) =>
				Effect.gen(function* () {
					while (!done(received)) yield* Deferred.await(arrived);
				}),
			connect,
			disconnect: disconnectClient,
			signalled: host.signalled.pipe(
				Effect.andThen(Effect.suspend(() => Deferred.await(current.closed))),
			),
			stopWith: (command) =>
				Effect.suspend(() => {
					current.client.write({
						type: "command",
						commandId: "stop-command",
						command,
					});
					return Deferred.await(current.closed);
				}),
		});
		expect(host.untouched()).toBe(true);
	});

it("drops a replaced query's output at capture and passes its evidence under its own querySeq", async () => {
	await Effect.runPromise(
		Effect.scoped(
			withHost(({ callbacks, emitUnder, outputs }) =>
				Effect.gen(function* () {
					const replaced = {};
					const replacement = {};
					callbacks.queryStarted(replaced);
					yield* emitUnder(replaced, event("a-before", "text.delta"));
					callbacks.queryStarted(replacement);
					// Old and new overlap: the replaced query keeps producing while the new one streams.
					const request = yield* Effect.all(
						[
							emitUnder(replaced, event("a-late", "text.delta")),
							emitUnder(replacement, event("b-delta", "text.delta")),
							emitUnder(replaced, event("a-accepted", "run.started")),
							emitUnder(replacement, event("b-delta-2", "text.delta")),
							emitUnder(replaced, event("a-ended", "turn.interrupted")),
							emitUnder(replaced, {
								type: "permission-request",
								sinkId: "sink-1",
								request: {
									requestId: "late-permission",
									sessionId: "session-1",
									toolName: "Bash",
									toolInput: {},
									turnId: "run-1",
									providerItemId: "tool-1",
								},
							}).pipe(Effect.exit),
							emitUnder(replaced, { type: "release-sink", sinkId: "sink-1" }),
						],
						{ concurrency: "unbounded" },
					).pipe(Effect.map((results) => results[5]));
					// A dropped request is refused, so its SDK callback never waits on the daemon.
					expect(Exit.isFailure(request)).toBe(true);
					const labels = outputs().map(endLabel);
					expect(new Set(labels)).toEqual(
						new Set([
							"a-before@0",
							"asked@0",
							"b-delta@1",
							"a-accepted@0",
							"b-delta-2@1",
							"a-ended@0",
							"release-sink@0",
						]),
					);
					expect(labels).toHaveLength(7);
					expect(labels.indexOf("b-delta@1")).toBeLessThan(
						labels.indexOf("b-delta-2@1"),
					);
				}),
			),
		),
	);
});

it("delivers every frame a query emitted before its replacement ahead of the new query's, live and replayed", async () => {
	await Effect.runPromise(
		Effect.scoped(
			withHost(({ callbacks, emitUnder, outputs, connect, disconnect }) =>
				Effect.gen(function* () {
					const replaced = {};
					const replacement = {};
					callbacks.queryStarted(replaced);
					yield* emitUnder(replaced, event("a-live", "text.delta"));
					const acknowledged = outputs().at(-1)?.sequence ?? 0;
					yield* disconnect();
					// Spooled while the daemon is away; replay keeps each frame's own querySeq.
					const old = yield* Effect.forkChild(
						Effect.all(
							["a-1", "a-2", "a-3"].map((id) =>
								emitUnder(replaced, event(id, "text.delta")),
							),
						),
					);
					yield* Fiber.join(old);
					callbacks.queryStarted(replacement);
					yield* emitUnder(replacement, event("b-1", "text.delta"));
					yield* connect(acknowledged, true);
					yield* emitUnder(replacement, event("b-2", "text.delta"));
					const ordered = [...outputs()]
						.sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
						.map(endLabel);
					expect(ordered).toEqual([
						"a-live@0",
						"a-1@0",
						"a-2@0",
						"a-3@0",
						"asked@0",
						"b-1@1",
						"b-2@1",
					]);
					expect(outputs().map(endLabel)).toEqual(ordered);
				}),
			),
		),
	);
});

it("confirms its tasks once per connection, behind every undelivered fact", async () => {
	const kind = (frame: OutputFrame) =>
		isConfirmation(frame) ? `confirmed@${frame.querySeq}` : label(frame);
	await Effect.runPromise(
		Effect.scoped(
			withHost(
				({ callbacks, emitUnder, frames, untilOutputs, connect, disconnect }) =>
					Effect.gen(function* () {
						const query = {};
						callbacks.queryStarted(query);
						yield* untilOutputs((seen) => seen.some(isConfirmation));
						yield* emitUnder(query, event("a-1", "text.delta"));
						expect(frames().map(kind)).toEqual(["confirmed@0", "a-1@0"]);
						const acknowledged = frames().at(-1)?.sequence ?? 0;

						// The connection drops with the backlog and its confirmation unacknowledged.
						yield* disconnect();
						yield* emitUnder(query, event("a-2", "text.delta"));
						let before = frames().length;
						yield* connect(acknowledged, false);
						yield* untilOutputs((seen) => seen.length === before + 2);
						expect(frames().slice(before).map(kind)).toEqual([
							"a-2@0",
							"confirmed@0",
						]);
						const dropped = frames().at(-1);

						// Both come again in their order, then this connection's own confirmation.
						yield* disconnect();
						yield* emitUnder(query, event("a-3", "text.delta"));
						before = frames().length;
						yield* connect(acknowledged, true);
						yield* untilOutputs((seen) => seen.length === before + 4);
						const again = frames().slice(before);
						expect(again.map(kind)).toEqual([
							"a-2@0",
							"confirmed@0",
							"a-3@0",
							"confirmed@0",
						]);
						expect(again[1]).toEqual(dropped);
						expect(again[3]).not.toEqual(dropped);
					}),
			),
		),
	);
});

it.each([
	{
		name: "before its first message",
		life: ["replace"],
		sent: ["asked@0", "b@1"],
	},
	{
		name: "mid-turn",
		life: ["work", "replace"],
		sent: ["a@0", "asked@0", "b@1"],
	},
	{
		name: "after its turn's result",
		life: ["work", "result", "replace"],
		sent: ["a@0", "result@0", "asked@0", "b@1"],
	},
	{
		name: "after its stream ended",
		life: ["work", "crash", "replace"],
		sent: ["a@0", "unasked@0", "b@1"],
	},
	{
		name: "with its stream ending late, after the replacement began",
		life: ["work", "replace", "crash"],
		sent: ["a@0", "asked@0", "b@1"],
	},
	{
		name: "after two reports of its end",
		life: ["crash", "crash", "replace"],
		sent: ["unasked@0", "b@1"],
	},
] as const)("reports a query replaced $name ended once, under its own querySeq", async ({
	life,
	sent,
}) => {
	await Effect.runPromise(
		Effect.scoped(
			withHost(({ callbacks, emitUnder, outputs }) =>
				Effect.gen(function* () {
					const replaced = {};
					const replacement = {};
					callbacks.queryStarted(replaced);
					for (const step of life)
						if (step === "work")
							yield* emitUnder(replaced, event("a", "text.delta"));
						else if (step === "result")
							yield* emitUnder(replaced, event("result", "turn.completed"));
						else if (step === "crash") callbacks.queryEnded(replaced, false);
						else callbacks.queryStarted(replacement);
					yield* emitUnder(replacement, event("b", "text.delta"));
					expect(outputs().map(endLabel)).toEqual(sent);
				}),
			),
		),
	);
});

it("replays an end spooled while the daemon was away between the old query's frames and the new one's", async () => {
	await Effect.runPromise(
		Effect.scoped(
			withHost(
				({
					callbacks,
					emitUnder,
					outputs,
					untilOutputs,
					connect,
					disconnect,
				}) =>
					Effect.gen(function* () {
						const replaced = {};
						const replacement = {};
						callbacks.queryStarted(replaced);
						yield* disconnect();
						yield* emitUnder(replaced, event("a", "text.delta"));
						callbacks.queryEnded(replaced, false);
						// The settlement that end caused, then a query that never lists anything.
						yield* emitUnder(replaced, event("a-ended", "turn.interrupted"));
						callbacks.queryStarted(replacement);
						yield* emitUnder(replacement, event("b", "text.delta"));
						yield* connect(0, true);
						yield* untilOutputs((frames) => frames.length >= 5);
						expect(outputs().map(endLabel)).toEqual([
							"a@0",
							"unasked@0",
							"a-ended@0",
							"b@1",
						]);
					}),
			),
		),
	);
});

it("sends no query end from a runner told to exit: its process's end says why", async () => {
	const query = {};
	await Effect.runPromise(
		Effect.scoped(
			withHost(
				({ callbacks, emitUnder, outputs, stopWith }) =>
					Effect.gen(function* () {
						callbacks.queryStarted(query);
						yield* emitUnder(query, event("a", "text.delta"));
						yield* stopWith({ type: "shutdown" });
						expect(outputs().map(endLabel)).toEqual(["a@0"]);
					}),
				(callbacks) =>
					Effect.succeed({
						hasLiveProcessEffect: () => Effect.succeed(true),
						executeEffect: () => Effect.die("Only the host runs commands"),
						// Its shutdown closes the query, as a payload's does.
						executeNativeEffect: () =>
							Effect.sync(() => {
								callbacks.queryEnded(query, true);
								return undefined;
							}),
					}),
			),
		),
	);
});

it("sends no query end from a runner a signal ends: nobody it knows of asked for it", async () => {
	const query = {};
	let closed = false;
	await Effect.runPromise(
		Effect.scoped(
			withHost(
				({ callbacks, emitUnder, outputs, signalled, untilOutputs }) =>
					Effect.gen(function* () {
						callbacks.queryStarted(query);
						yield* emitUnder(query, event("a", "text.delta"));
						yield* untilOutputs((frames) => frames.length === 2);
						yield* signalled;
						expect(closed).toBe(true);
						expect(outputs().map(endLabel)).toEqual(["a@0"]);
					}),
				(callbacks) => {
					const executeEffect = () => Effect.die("It takes no commands");
					return Effect.addFinalizer(() =>
						// A payload's cleanup closes the query it still has.
						Effect.sync(() => {
							callbacks.queryEnded(query, true);
							closed = true;
						}),
					).pipe(
						Effect.as({
							hasLiveProcessEffect: () => Effect.succeed(true),
							executeEffect,
							executeNativeEffect: executeEffect,
						}),
					);
				},
			),
		),
	);
});

it("keeps a coalesced delta with the query that produced it", async () => {
	await Effect.runPromise(
		Effect.scoped(
			withHost(({ callbacks, emit, outputs }) =>
				Effect.gen(function* () {
					const replaced = {};
					const replacement = {};
					const sink = new RunnerSinkBindings(emit).makeSessionSink(
						"sink-1",
						"session-1",
					);
					callbacks.queryStarted(replaced);
					for (const id of ["a-1", "a-2"])
						yield* sink
							.push(event(id, "text.delta").event)
							.pipe(Effect.provideService(currentRunnerQuery, replaced));
					callbacks.queryStarted(replacement);
					// The replacement's next output flushes the held "a-2" in its own fiber.
					yield* sink
						.push(event("b-1", "run.started").event)
						.pipe(Effect.provideService(currentRunnerQuery, replacement));
					expect(outputs().map(endLabel)).toEqual([
						"a-1@0",
						"asked@0",
						"b-1@1",
					]);
				}),
			),
		),
	);
});

const claudeTurn = (
	inputId: string,
	input: Partial<PreparedSessionTurn> = {},
): Extract<SessionCommand, { type: "send-turn" }> => ({
	type: "send-turn" as const,
	sinkId: inputId,
	aborted: false,
	input: {
		facts: { _tag: "Claude" },
		sessionId: "session-1",
		inputId,
		prompt: inputId,
		history: [],
		providerState: {},
		workspaceRoot: "/tmp/ws",
		configDir: configuredClaudeConfigDir("/tmp/claude-account"),
		folderSource: "account" as const,
		extraFolders: [],
		model: { providerId: "claude", modelId: "sonnet" },
		...input,
	},
});

/** The real Claude payload on SDK queries that answer each prompt (by default, with success). */
const withClaudeHost = (
	body: (host: {
		readonly runner: NativeSessionRunner;
		readonly outputs: () => readonly OutputFrame[];
		readonly untilOutputs: UntilOutputs;
		readonly queries: readonly { readonly canUseTool?: CanUseTool }[];
		readonly tasks: RunnerLaunchCallbacks["tasks"];
	}) => Effect.Effect<void, unknown, import("effect").Scope.Scope>,
	options: {
		/** The query's answer to its `turn`th prompt. */
		readonly answer?: (
			query: number,
			turn: number,
		) => SDKMessage | readonly SDKMessage[];
		/** Each query's CLI exits once it has answered one prompt. */
		readonly exitAfterAnswer?: true;
		/** How that CLI exits: its stream throws this, instead of ending. */
		readonly crash?: Error;
		readonly prepareQuery?: ClaudeSessionRunnerDeps["prepareQuery"];
	} = {},
) => {
	const queries: { readonly canUseTool?: CanUseTool }[] = [];
	const queryFactory: NonNullable<
		ClaudeProviderInstanceDeps["queryFactory"]
	> = ({ prompt, options: query }) => {
		const index = queries.length;
		queries.push(query?.canUseTool ? { canUseTool: query.canUseTool } : {});
		const stream = (async function* (): AsyncGenerator<SDKMessage> {
			let turn = 0;
			for await (const _message of prompt) {
				yield* [options.answer?.(index, turn++) ?? makeSuccessResult()].flat();
				if (options.crash) throw options.crash;
				if (options.exitAfterAnswer) return;
			}
		})();
		return Object.assign(createMockQuery([]), {
			[Symbol.asyncIterator]: () => stream,
		});
	};
	return withHost(
		({ runner, outputs, untilOutputs, callbacks }) =>
			body({ runner, outputs, untilOutputs, queries, tasks: callbacks.tasks }),
		(callbacks, emit) =>
			makeClaudeSessionRunner(
				{
					daemonConfigDir: getConfigDir(),
					queryFactory,
					capabilitiesService: {
						get: () =>
							Effect.fail(
								new ClaudeBoundaryError({
									operation: "probeCapabilities",
									cause: "No live SDK in fence tests",
								}),
							),
					},
					// The host's table, as the Claude launch passes it.
					tasks: callbacks.tasks,
					onQueryStarted: callbacks.queryStarted,
					onQueryEnded: callbacks.queryEnded,
					...(options.prepareQuery
						? { prepareQuery: options.prepareQuery }
						: {}),
				},
				emit,
			),
	);
};

/** querySeq of each completed turn, in order. */
const completions = (outputs: readonly OutputFrame[]) =>
	outputs.flatMap((frame) =>
		frame.output.type === "event" &&
		frame.output.event.type === "turn.completed"
			? [frame.querySeq]
			: [],
	);

it.each([
	["rebind", "interactive", 1],
	["discarded prewarm", "other-login", 1],
	["adopted prewarm", "same-login", 0],
] as const)("labels the Claude runner's %s under the query that produced it", async (_path, change, seq) => {
	await Effect.runPromise(
		Effect.scoped(
			withClaudeHost(({ runner, outputs, queries }) =>
				Effect.gen(function* () {
					const admission = yield* makeRunnerAdmission(runner, "claude");
					const first = claudeTurn("turn-1", {
						shellConfig: { interactive: false },
					});
					if (change === "interactive")
						yield* admitRunnerCommand(admission, runner, first);
					else
						yield* runner.executeEffect({
							type: "pre-warm",
							sessionId: "session-1",
							input: first.input,
						});
					yield* admitRunnerCommand(
						admission,
						runner,
						claudeTurn("turn-2", {
							shellConfig: { interactive: change === "interactive" },
							...(change === "other-login"
								? { configDir: configuredClaudeConfigDir("/tmp/other-account") }
								: {}),
						}),
					);
					expect(queries).toHaveLength(seq + 1);
					expect(completions(outputs())).toEqual(
						change === "interactive" ? [0, 1] : [seq],
					);
					// The replaced query's late permission callback is refused, never asked.
					if (seq === 0) return;
					const late = yield* Effect.promise(
						() =>
							queries[0]?.canUseTool?.(
								"Bash",
								{ command: "true" },
								{
									signal: new AbortController().signal,
									toolUseID: "late-tool",
									requestId: "late-request",
								},
							) ??
							Promise.reject(
								new Error("The replaced query had no permission callback"),
							),
					);
					expect(late?.behavior).toBe("deny");
					expect(
						outputs().some(
							(frame) => frame.output.type === "permission-request",
						),
					).toBe(false);
				}),
			),
		),
	);
});

it.each([
	["agent change", { agent: "plan" }],
	["rewind", { rewind: { resumeSessionAt: null } }],
	["fresh native id", { startFreshNativeSession: true }],
	["stop-after-foreground dispose", {}],
	["native-resume fallback", { nativeResumeFallback: true }],
] as const)("labels the Claude turn after a replacement by %s under its new query", async (path, replacing) => {
	const fallback = path === "native-resume fallback";
	await Effect.runPromise(
		Effect.scoped(
			withClaudeHost(
				({ runner, outputs, queries }) =>
					Effect.gen(function* () {
						const admission = yield* makeRunnerAdmission(runner, "claude");
						// The fallback's first send fails its resume, so the daemon retries it fresh.
						yield* admitRunnerCommand(
							admission,
							runner,
							claudeTurn(
								"turn-1",
								fallback ? { resumeSessionId: "stale-native" } : {},
							),
						).pipe(Effect.exit);
						if (path === "stop-after-foreground dispose")
							yield* runner.executeEffect({
								type: "interrupt",
								sessionId: "session-1",
								runIds: [],
							});
						yield* admitRunnerCommand(
							admission,
							runner,
							claudeTurn("turn-2", replacing),
						);
						expect(queries).toHaveLength(2);
						expect(completions(outputs())).toEqual(fallback ? [1] : [0, 1]);
					}),
				fallback
					? {
							answer: (query) =>
								query === 0
									? makeErrorResult({
											errors: [
												"Resume rejected by --resume-drops-turn: native context cannot be preserved",
											],
										})
									: makeSuccessResult(),
						}
					: {},
			),
		),
	);
});

it("never warms a query while another query for the session is live or setting up", async () => {
	const preparing = Deferred.makeUnsafe<void>();
	const prepared = Deferred.makeUnsafe<void>();
	await Effect.runPromise(
		Effect.scoped(
			withClaudeHost(
				({ runner, outputs, queries }) =>
					Effect.gen(function* () {
						const admission = yield* makeRunnerAdmission(runner, "claude");
						const preWarm = runner.executeEffect({
							type: "pre-warm",
							sessionId: "session-1",
							input: claudeTurn("warm").input,
						});
						const first = yield* Effect.forkChild(
							admitRunnerCommand(admission, runner, claudeTurn("turn-1")),
						);
						yield* Deferred.await(preparing);
						yield* preWarm;
						yield* Deferred.succeed(prepared, undefined);
						yield* Fiber.join(first);
						yield* preWarm;
						yield* admitRunnerCommand(admission, runner, claudeTurn("turn-2"));
						expect(queries).toHaveLength(1);
						expect(completions(outputs())).toEqual([0, 0]);
					}),
				{
					// Only the first cold query's setup waits, so a warm query cannot deadlock it.
					prepareQuery: () =>
						Effect.runPromise(
							Deferred.succeed(preparing, undefined).pipe(
								Effect.andThen((first) =>
									first ? Deferred.await(prepared) : Effect.void,
								),
							),
						),
				},
			),
		),
	);
});

/** One SDK answer: `messages`, then a success result, all of one native session. */
const sdkAnswer = (
	query: number,
	turn: number,
	messages: readonly object[] = [],
): SDKMessage[] =>
	[...messages, makeSuccessResult()].map(
		(message, i) =>
			({
				...message,
				session_id: "sdk-parent",
				uuid: `00000000-0000-0000-0000-000000007${query}${turn}${i}`,
			}) as unknown as SDKMessage,
	);

const backgroundTasks = (
	tasks: readonly {
		readonly task_id: string;
		readonly task_type: string;
		readonly ambient?: true;
	}[],
) => ({
	type: "system",
	subtype: "background_tasks_changed",
	tasks: tasks.map((task) => ({ description: task.task_id, ...task })),
});

/** Each published task set, as its tasks. */
const taskSets = (frames: readonly OutputFrame[]) =>
	frames.flatMap(({ output }) =>
		output.type === "event" && output.event.type === "evidence.tasks_snapshot"
			? [
					(
						output.event
							.data as CanonicalEvent<"evidence.tasks_snapshot">["data"]
					).tasks,
				]
			: [],
	);

// conduit-test-hyx7k.3 review: only the provider's lists change task membership. A quiet
// rebind ends the query it retires, which delists nothing.
it("keeps a listed ambient agent's feed across a quiet rebind until the provider delists it", async () => {
	const childSessionId = claudeSubagentSessionId({
		parentConduitSessionId: "session-1",
		parentClaudeSessionId: "sdk-parent",
		sdkSubagentId: "agent-1",
	});
	const childIdle = ({ output }: OutputFrame) =>
		output.type === "event" &&
		output.event.sessionId === childSessionId &&
		output.event.type === "session.status" &&
		isRecord(output.event.data) &&
		output.event.data["status"] === "idle";
	await Effect.runPromise(
		Effect.scoped(
			withClaudeHost(
				({ runner, outputs, untilOutputs }) =>
					Effect.gen(function* () {
						const admission = yield* makeRunnerAdmission(runner, "claude");
						yield* admitRunnerCommand(
							admission,
							runner,
							claudeTurn("turn-1", { shellConfig: { interactive: false } }),
						);
						// A settings change rebinds the quiet query, keeping its ownership.
						yield* admitRunnerCommand(
							admission,
							runner,
							claudeTurn("turn-2", { shellConfig: { interactive: true } }),
						);
						expect(completions(outputs())).toEqual([0, 1]);
						// The provider's own list delists it.
						yield* admitRunnerCommand(
							admission,
							runner,
							claudeTurn("turn-3", { shellConfig: { interactive: true } }),
						);
						yield* untilOutputs((frames) => frames.some(childIdle));
						// Its feed stopped at turn 3, not at turn 2's result.
						const frames = outputs();
						expect(frames.findIndex(childIdle)).toBeGreaterThan(
							frames.findIndex(
								({ output }) =>
									output.type === "place-user-message" &&
									output.input.inputId === "turn-3",
							),
						);
					}),
				{
					answer: (query, turn) =>
						sdkAnswer(
							query,
							turn,
							query === 0
								? [
										{
											type: "stream_event",
											parent_tool_use_id: null,
											event: {
												type: "content_block_start",
												index: 0,
												content_block: {
													type: "tool_use",
													id: "tool-1",
													name: "Agent",
													input: {},
													caller: { type: "direct" },
												},
											},
										},
										{
											type: "system",
											subtype: "task_started",
											task_id: "agent-1",
											tool_use_id: "tool-1",
											description: "Audit auth",
											task_type: "local_agent",
										},
										backgroundTasks([
											{
												task_id: "agent-1",
												task_type: "local_agent",
												ambient: true,
											},
										]),
									]
								: turn === 1
									? [backgroundTasks([])]
									: [],
						),
				},
			),
		),
	);
});

/** Each fact of the task lifecycle, in order: a list as its tasks, a query's end, an idle, a turn's end. */
const lifecycle = (frames: readonly OutputFrame[]) =>
	frames.flatMap((frame) => {
		if (frame.output.type !== "event") return [];
		switch (frame.output.event.type) {
			case "evidence.query_ended":
				return [endLabel(frame)];
			case "evidence.tasks_snapshot":
				return [
					`listed ${taskSets([frame])
						.flat()
						.map(({ key }) => key.taskId)
						.join(" ")}@${frame.querySeq}`,
				];
			case "evidence.main_thread_idle":
				return [`idle@${frame.querySeq}`];
			case "turn.completed":
			case "turn.error":
				return [`${frame.output.event.type}@${frame.querySeq}`];
			default:
				return [];
		}
	});

const shellListed = backgroundTasks([
	{ task_id: "shell-1", task_type: "local_bash" },
]);

// conduit-test-hyx7k.3 review: the payload alone keeps the table the idle exit reads.
it("frees the runner from a query's tasks at its end, whatever a replacing query lists", async () => {
	await Effect.runPromise(
		Effect.scoped(
			withClaudeHost(
				({ runner, outputs, untilOutputs, queries, tasks }) =>
					Effect.gen(function* () {
						const admission = yield* makeRunnerAdmission(runner, "claude");
						yield* admitRunnerCommand(admission, runner, claudeTurn("turn-1"));
						// The query listed a serving shell and settled its turn, then its CLI exited.
						yield* untilOutputs((frames) =>
							lifecycle(frames).includes("unasked@0"),
						);
						expect(tasks.held).toBe(false);
						yield* runner.executeEffect({
							type: "pre-warm",
							sessionId: "session-1",
							input: claudeTurn("warm").input,
						});
						expect(queries).toHaveLength(2);
						expect(tasks.held).toBe(false);
						yield* admitRunnerCommand(admission, runner, claudeTurn("turn-2"));
						// The send retires the ended query, which discards the warm one, and starts its own.
						yield* untilOutputs((frames) =>
							lifecycle(frames).includes("unasked@2"),
						);
						expect(tasks.held).toBe(false);
						// The one list is the provider's, and only a turn's result is an idle.
						expect(lifecycle(outputs())).toEqual([
							"listed shell-1@0",
							"idle@0",
							"turn.completed@0",
							"unasked@0",
							"asked@1",
							"idle@2",
							"turn.completed@2",
							"unasked@2",
						]);
					}),
				{
					answer: (query, turn) =>
						sdkAnswer(query, turn, query === 0 ? [shellListed] : []),
					exitAfterAnswer: true,
				},
			),
		),
	);
});

it("frees the runner when a send retires a warmed replacement and its own query cannot start", async () => {
	let refusePrepare = false;
	await Effect.runPromise(
		Effect.scoped(
			withClaudeHost(
				({ runner, outputs, untilOutputs, queries, tasks }) =>
					Effect.gen(function* () {
						const admission = yield* makeRunnerAdmission(runner, "claude");
						yield* admitRunnerCommand(admission, runner, claudeTurn("turn-1"));
						yield* untilOutputs((frames) =>
							lifecycle(frames).includes("unasked@0"),
						);
						yield* runner.executeEffect({
							type: "pre-warm",
							sessionId: "session-1",
							input: claudeTurn("warm").input,
						});
						expect(queries).toHaveLength(2);
						// The send retires the ended query, which discards the warm one, then fails.
						refusePrepare = true;
						const sent = yield* admitRunnerCommand(
							admission,
							runner,
							claudeTurn("turn-2"),
						).pipe(Effect.exit);
						expect(sent._tag).toBe("Failure");
						expect(queries).toHaveLength(2);
						expect(taskSets(outputs())).toEqual([]);
						expect(tasks.held).toBe(false);
					}),
				{
					exitAfterAnswer: true,
					prepareQuery: () =>
						refusePrepare
							? Promise.reject(new Error("prepare refused"))
							: Promise.resolve(),
				},
			),
		),
	);
});

it.each([
	{ name: "ends with no result", crash: undefined },
	{ name: "throws", crash: new Error("Claude Code process exited") },
])("reports a stream that $name mid-turn before the turn it settles, with no idle", async ({
	crash,
}) => {
	await Effect.runPromise(
		Effect.scoped(
			withClaudeHost(
				({ runner, outputs, untilOutputs, tasks }) =>
					Effect.gen(function* () {
						const admission = yield* makeRunnerAdmission(runner, "claude");
						yield* admitRunnerCommand(
							admission,
							runner,
							claudeTurn("turn-1", { runId: "run-1" }),
						).pipe(Effect.exit);
						yield* untilOutputs((frames) =>
							lifecycle(frames).includes("turn.error@0"),
						);
						expect(lifecycle(outputs())).toEqual([
							"listed shell-1@0",
							"unasked@0",
							"turn.error@0",
						]);
						expect(tasks.held).toBe(false);
					}),
				{
					// The CLI took the input, then is gone with its turn open: no result.
					answer: (query, turn) =>
						sdkAnswer(query, turn, [
							{
								type: "command_lifecycle",
								state: "started",
								command_uuid: "turn-1",
							},
							shellListed,
						]).slice(0, -1),
					exitAfterAnswer: true,
					...(crash ? { crash } : {}),
				},
			),
		),
	);
});

it.each([
	["agent change", { agent: "plan" }],
	["settings rebind", { shellConfig: { interactive: true } }],
] as const)("reports the query a %s replaces ended by Conduit, once, before the new one's first frame", async (_name, replacing) => {
	await Effect.runPromise(
		Effect.scoped(
			withClaudeHost(({ runner, outputs }) =>
				Effect.gen(function* () {
					const admission = yield* makeRunnerAdmission(runner, "claude");
					yield* admitRunnerCommand(
						admission,
						runner,
						claudeTurn("turn-1", { shellConfig: { interactive: false } }),
					);
					yield* admitRunnerCommand(
						admission,
						runner,
						claudeTurn("turn-2", {
							shellConfig: { interactive: false },
							...replacing,
						}),
					);
					expect(lifecycle(outputs())).toEqual([
						"idle@0",
						"turn.completed@0",
						"asked@0",
						"idle@1",
						"turn.completed@1",
					]);
				}),
			),
		),
	);
});

it("keeps a replaced query's workspace move and native id out of the Claude launch's state", async () => {
	let launch: RunnerLaunch | undefined;
	const started: object[] = [];
	const output = (
		eventId: string,
		event:
			| { readonly type: "workspace.changed"; readonly path: string }
			| { readonly type: "turn.completed"; readonly nativeId: string },
	): SessionOutput => ({
		type: "event",
		sinkId: "sink-1",
		event: {
			eventId,
			providerId: "claude",
			sessionId: "session-1",
			runId: "run-1",
			rawSource: { kind: "claude.sdk" },
			createdAt: 0,
			...(event.type === "workspace.changed"
				? {
						type: event.type,
						providerRefs: {},
						data: { path: event.path, source: "tool" as const },
					}
				: {
						type: event.type,
						providerRefs: { providerSessionId: event.nativeId },
						data: {},
					}),
		},
	});
	await Effect.runPromise(
		Effect.scoped(
			withHost(
				({ callbacks, runner }) =>
					Effect.gen(function* () {
						const warm = {
							type: "pre-warm" as const,
							sessionId: "session-1",
							input: claudeTurn("warm").input,
						};
						launch?.acceptCommand(warm);
						yield* runner.executeNativeEffect(warm);
						const [replaced] = started;
						const replacement = {};
						callbacks.queryStarted(replacement);
						const under = (query: object | undefined, frame: SessionOutput) =>
							(launched.output?.(frame) ?? Effect.die("No launch output")).pipe(
								Effect.provideService(currentRunnerQuery, query),
							);
						yield* under(
							replaced,
							output("replaced-move", {
								type: "workspace.changed",
								path: "/tmp/ws-replaced",
							}),
						);
						// Its terminal still reaches the daemon (6.1), but names no native session to resume.
						yield* under(
							replaced,
							output("replaced-end", {
								type: "turn.completed",
								nativeId: "replaced-native",
							}),
						);
						expect(launch?.upgradeState()).toMatchObject({
							snapshot: { input: { workspaceRoot: "/tmp/ws" } },
						});
						expect(launch?.upgradeState().resumeSessionId).toBeUndefined();
						yield* under(
							replacement,
							output("current-move", {
								type: "workspace.changed",
								path: "/tmp/ws-current",
							}),
						);
						yield* under(
							replacement,
							output("current-end", {
								type: "turn.completed",
								nativeId: "current-native",
							}),
						);
						expect(launch?.upgradeState()).toMatchObject({
							snapshot: { input: { workspaceRoot: "/tmp/ws-current" } },
							resumeSessionId: "current-native",
						});
					}),
				(callbacks, emit) =>
					makeClaudeRunnerLaunch({
						...callbacks,
						queryStarted: (query) => {
							started.push(query);
							callbacks.queryStarted(query);
						},
					}).pipe(
						Effect.orDie,
						Effect.tap((made) =>
							Effect.sync(() => {
								launch = made;
							}),
						),
						Effect.flatMap((made) =>
							made.makeRunner({ workspaceRoot: "/tmp/ws" }, emit),
						),
					),
			),
		),
	);
});
