import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { it as effectIt } from "@effect/vitest";
import { Cause, Clock, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { accountsStateFromInstances } from "../../../../src/lib/account-directory.js";
import { AccountUnroutable } from "../../../../src/lib/contracts/limit-recovery.js";
import { decodeClaudeSDKMessage } from "../../../../src/lib/contracts/providers/claude-agent-sdk.js";
import type { CanonicalEvent } from "../../../../src/lib/contracts/stored-event.js";
import { getConfigDir } from "../../../../src/lib/daemon/config-persistence.js";
import {
	type ClaudeProviderInstanceDeps,
	makeClaudeSessionRunner,
} from "../../../../src/lib/provider/claude/claude-provider-runtime.js";
import { claudeLaunchConfigFromAccounts } from "../../../../src/lib/provider/claude/claude-runner-wire.js";
import { claudeRuntimeEvent } from "../../../../src/lib/provider/claude/claude-runtime-event.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import { claudeSubagentSessionId } from "../../../../src/lib/provider/claude/claude-subagent-materializer.js";
import type {
	PermissionResult,
	SDKMessage,
} from "../../../../src/lib/provider/claude/types.js";
import { ClaudeBoundaryError } from "../../../../src/lib/provider/event-sink-errors.js";
import { translateProviderRuntimeEventToDomain } from "../../../../src/lib/provider/provider-runtime-event-to-domain.js";
import { makeRunnerIdleExit } from "../../../../src/lib/provider/runner/runner-idle.js";
import {
	makeRunnerTaskTable,
	type RunnerTaskTable,
} from "../../../../src/lib/provider/runner/runner-task-table.js";
import type {
	SessionCommand,
	SessionOutput,
} from "../../../../src/lib/provider/runner/session-runner.js";
import { isRecord } from "../../../../src/lib/utils.js";
import { provisionalRejectedLimit } from "../../../fixtures/claude-sdk-traces/provisional-usage-limit-turn.js";
import {
	createMockQuery,
	makeErrorResult,
	makeSuccessResult,
} from "../../../helpers/mock-sdk.js";
import {
	admitRunnerCommand,
	makeRunnerAdmission,
} from "../../../helpers/runner-provider-admission.js";

function roundTrip<T>(message: T): T {
	return JSON.parse(JSON.stringify(message));
}

const send = (
	inputId: string,
): Extract<SessionCommand, { type: "send-turn" }> => ({
	type: "send-turn",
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
		folderSource: "account",
		extraFolders: [],
		model: { providerId: "claude", modelId: "sonnet" },
	},
});

const capabilitiesService = {
	get: () =>
		Effect.fail(
			new ClaudeBoundaryError({
				operation: "probeCapabilities",
				cause: new Error("No live SDK in runner tests"),
			}),
		),
};

it("rejects an account snapshot without a routable Claude default", () => {
	const accounts = accountsStateFromInstances(
		[],
		configuredClaudeConfigDir("/tmp/claude-launch-login"),
	);
	expect(() => claudeLaunchConfigFromAccounts(accounts)).toThrow(
		AccountUnroutable,
	);
});

/** The runner's task list as the payload sends it (8.2, 8.3). */
const taskList = (taskTypes: readonly string[]): SessionOutput => ({
	type: "event",
	sinkId: "sink-1",
	event: claudeRuntimeEvent("evidence.tasks_snapshot", "session-1", {
		label: "",
		tasks: taskTypes.map((taskType, index) => ({
			key: { taskId: `task-${index}` },
			taskType,
			description: "Task",
			ambient: false,
		})),
	}),
});

/** One task per kind, listed by the provider and published, as the payload writes the runner's table (8.3). */
const list = (
	tasks: RunnerTaskTable,
	kinds: readonly { readonly type: string; readonly ambient?: true }[],
) => {
	tasks.session("session-1").list(
		kinds.map((kind, index) => ({
			id: `task-${index}`,
			description: "Task",
			firstSeenAt: 0,
			...kind,
		})),
	);
	tasks.markListsKnown();
};

describe("Claude runner idle exit", () => {
	it("excludes only the current send from rebind quiescence", () => {
		let heldWork = false;
		const tasks = makeRunnerTaskTable();
		const idle = makeRunnerIdleExit(
			vi.fn(),
			null,
			undefined,
			null,
			() => heldWork,
			undefined,
			tasks,
		);
		try {
			idle.beginTurn();
			expect(idle.quiescent).toBe(false);
			expect(idle.isQuiescent(1)).toBe(true);
			idle.beginTurn();
			expect(idle.isQuiescent(1)).toBe(false);
			idle.endTurn();
			idle.setTurnInFlight(true);
			expect(idle.isQuiescent(1)).toBe(false);
			idle.setTurnInFlight(false);
			list(tasks, [{ type: "local_bash" }]);
			expect(idle.isQuiescent(1)).toBe(false);
			list(tasks, []);
			heldWork = true;
			expect(idle.isQuiescent(1)).toBe(false);
			heldWork = false;
			expect(idle.isQuiescent(1)).toBe(true);
			idle.endTurn();
			expect(idle.quiescent).toBe(true);
		} finally {
			idle.close();
		}
	});

	it("keeps its admitted policy until the next turn receives a new memory snapshot", () => {
		vi.useFakeTimers();
		const onIdle = vi.fn();
		const idle = makeRunnerIdleExit(onIdle, undefined, 100, null);
		try {
			idle.beginTurn(null);
			vi.advanceTimersByTime(300);
			idle.endTurn();
			vi.advanceTimersByTime(300);
			expect(onIdle).not.toHaveBeenCalled();
			idle.beginTurn(1);
			idle.endTurn();
			vi.advanceTimersByTime(100);
			expect(onIdle).toHaveBeenCalledOnce();
		} finally {
			idle.close();
			vi.useRealTimers();
		}
	});

	it.each([
		"local_bash",
		"local_agent",
	])("stays alive for %s tasks and starts the idle window when they finish", (type) => {
		vi.useFakeTimers();
		const onIdle = vi.fn();
		const tasks = makeRunnerTaskTable();
		const idle = makeRunnerIdleExit(
			onIdle,
			100,
			undefined,
			undefined,
			undefined,
			undefined,
			tasks,
		);
		try {
			list(tasks, [{ type }]);
			vi.advanceTimersByTime(300);
			expect(onIdle).not.toHaveBeenCalled();
			expect(idle.quiescent).toBe(false);
			list(tasks, []);
			expect(idle.quiescent).toBe(true);
			vi.advanceTimersByTime(99);
			expect(onIdle).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(onIdle).toHaveBeenCalledOnce();
		} finally {
			idle.close();
			vi.useRealTimers();
		}
	});

	// conduit-test-hyx7k.3: does anything still need this process? Kind and ambient alone answer.
	it("is held by every listed kind but monitors and ambient tasks", () => {
		const onIdle = vi.fn();
		const tasks = makeRunnerTaskTable();
		const idle = makeRunnerIdleExit(
			onIdle,
			100,
			undefined,
			undefined,
			undefined,
			undefined,
			tasks,
		);
		try {
			list(tasks, [
				{ type: "monitor" },
				{ type: "local_bash", ambient: true },
				{ type: "local_agent", ambient: true },
			]);
			expect(idle.quiescent).toBe(true);
			// A runner cannot see linked servers, so a serving shell is a shell.
			for (const type of ["local_bash", "local_workflow", "dream"]) {
				list(tasks, [{ type }]);
				expect(idle.quiescent).toBe(false);
			}
		} finally {
			idle.close();
		}
	});

	it("is held by a replaced query until the runner publishes a set, which starts the idle window", () => {
		vi.useFakeTimers();
		const onIdle = vi.fn();
		const tasks = makeRunnerTaskTable();
		const idle = makeRunnerIdleExit(
			onIdle,
			100,
			undefined,
			undefined,
			undefined,
			undefined,
			tasks,
		);
		try {
			tasks.markListsUnknown();
			vi.advanceTimersByTime(300);
			expect(onIdle).not.toHaveBeenCalled();
			expect(idle.quiescent).toBe(false);
			list(tasks, []);
			expect(idle.quiescent).toBe(true);
			vi.advanceTimersByTime(99);
			expect(onIdle).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(onIdle).toHaveBeenCalledOnce();
		} finally {
			idle.close();
			vi.useRealTimers();
		}
	});

	it("does not extend the idle window for empty snapshots", () => {
		vi.useFakeTimers();
		const onIdle = vi.fn();
		const idle = makeRunnerIdleExit(onIdle, 100);
		try {
			vi.advanceTimersByTime(99);
			idle.activity(taskList([]));
			vi.advanceTimersByTime(1);
			expect(onIdle).toHaveBeenCalledOnce();
		} finally {
			idle.close();
			vi.useRealTimers();
		}
	});
});

const T0 = 1_700_000_000_000;
const T1 = T0 + 60_000;

type RunnerEvent = Extract<SessionOutput, { type: "event" }>["event"];

/**
 * One turn per SDK query, each at its own time: the next turn is sent once the last query's
 * end has cleared its tasks and released its ownership. Resolves when `settled` holds.
 */
async function sendOnFreshQueries(
	turns: readonly {
		readonly at: number;
		/** A promised message holds the ones after it back too. */
		readonly messages: readonly (object | Promise<object>)[];
	}[],
	settled: (events: readonly RunnerEvent[]) => boolean,
	/** Every agent's prompts so far, as its transcript holds them. */
	prompts: () => readonly string[] = () => ["Audit auth"],
): Promise<RunnerEvent[]> {
	let now = T0;
	// Only time reads follow the turns; sleeps run on the default clock.
	const sleeper = Clock.Clock.defaultValue();
	const clock: Clock.Clock = {
		currentTimeMillisUnsafe: () => now,
		currentTimeMillis: Effect.sync(() => now),
		currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
		currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
		monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
		monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
		sleep: (duration) => sleeper.sleep(duration),
	};
	const queries = turns.map(({ messages }, n) =>
		createMockQuery(
			[
				// Claude Code reports each input as it starts, before any of its output.
				{
					type: "command_lifecycle",
					state: "started",
					command_uuid: `turn-${n + 1}`,
				},
				...messages,
				makeSuccessResult(),
			].map((message, i) => {
				const own = (message: object) => ({
					...message,
					session_id: "sdk-parent",
					uuid: `00000000-0000-0000-0000-0000000006${n}${i}`,
				});
				return (message instanceof Promise
					? message.then(own)
					: own(message)) as unknown as SDKMessage;
			}),
		),
	);
	const events: RunnerEvent[] = [];
	const done = Deferred.makeUnsafe<void>();
	let ended = Deferred.makeUnsafe<void>();
	let cleared = false;
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const runner = yield* makeClaudeSessionRunner(
					{
						daemonConfigDir: getConfigDir(),
						queryFactory: () => queries.shift() ?? createMockQuery([]),
						capabilitiesService,
						// Only the final reads.
						subagentPollIntervalMs: 3_600_000,
						subagentSdk: {
							listSubagents: async () => [],
							getSubagentMessages: async () =>
								prompts().map((content, i) => ({
									type: "user",
									uuid: `00000000-0000-0000-0000-00000000070${i}`,
									session_id: "sdk-parent",
									message: { role: "user", content },
									parent_tool_use_id: null,
									parent_agent_id: null,
								})),
						},
						// A query's end reports this once its ownership has ended.
						onTurnStateChanged: (_sessionId, inFlight) => {
							if (!inFlight && cleared) Deferred.doneUnsafe(ended, Effect.void);
						},
					},
					(output) =>
						Effect.sync(() => {
							if (output.type === "event") {
								const { event } = roundTrip(output);
								events.push(event);
								if (event.type === "evidence.tasks_snapshot")
									cleared = isDeepStrictEqual(event.data, {
										label: "",
										tasks: [],
									});
								if (settled(events)) Deferred.doneUnsafe(done, Effect.void);
							}
							return output.type === "read-subagent-transcript"
								? { subagentTranscript: { messages: [], parts: [] } }
								: {};
						}),
				);
				const admission = yield* makeRunnerAdmission(runner, "claude");
				for (const [n, { at }] of turns.entries()) {
					now = at;
					cleared = false;
					ended = Deferred.makeUnsafe<void>();
					const command = send(`turn-${n + 1}`);
					yield* admitRunnerCommand(admission, runner, {
						...command,
						input: { ...command.input, runId: `run-of-turn-${n + 1}` },
					});
					yield* Deferred.await(ended);
				}
				yield* Deferred.await(done);
			}),
		).pipe(Effect.provideService(Clock.Clock, clock)),
	);
	return events;
}

describe("in-process Claude session runner", () => {
	effectIt.effect(
		"emits plain idle for an empty-cohort Stop without an accepted Run id",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const outputs: SessionOutput[] = [];
					const runner = yield* makeClaudeSessionRunner(
						{
							daemonConfigDir: getConfigDir(),
							capabilitiesService,
							queryFactory: ({ prompt }) =>
								Object.assign(createMockQuery([]), {
									[Symbol.asyncIterator]: () =>
										(async function* (): AsyncGenerator<SDKMessage> {
											for await (const _message of prompt)
												yield makeSuccessResult();
										})(),
								}),
						},
						(output) =>
							Effect.sync(() => {
								outputs.push(output);
								return {};
							}),
					);
					const admission = yield* makeRunnerAdmission(runner, "claude");
					yield* admitRunnerCommand(admission, runner, send("turn-no-run"));
					const before = outputs.length;
					yield* runner.executeEffect({
						type: "interrupt",
						sessionId: "session-1",
						runIds: [],
					});
					const stopped = outputs
						.slice(before)
						.flatMap((output) =>
							output.type === "event" ? [output.event] : [],
						);
					expect(stopped).toContainEqual(
						expect.objectContaining({
							type: "session.status",
							data: { sessionId: "session-1", status: "idle" },
						}),
					);
					expect(stopped.every((event) => event.runId === undefined)).toBe(
						true,
					);
					expect(
						stopped.some(
							(event) =>
								event.type === "turn.interrupted" ||
								event.type === "turn.completed",
						),
					).toBe(false);
				}),
			),
	);
	it("delivers a deferred same-account settings change on the live query and rebinds when quiet", async () => {
		let backgroundBusy = false;
		const launches: Array<{
			configDir: ReturnType<typeof configuredClaudeConfigDir>;
			prompts: string[];
		}> = [];
		const queryFactory: NonNullable<
			ClaudeProviderInstanceDeps["queryFactory"]
		> = ({ prompt, configDir }) => {
			const launch: (typeof launches)[number] = { configDir, prompts: [] };
			launches.push(launch);
			const stream = (async function* () {
				for await (const message of prompt) {
					const content = message.message.content;
					launch.prompts.push(
						typeof content === "string"
							? content
							: content
									.flatMap((part) => (part.type === "text" ? [part.text] : []))
									.join(""),
					);
					yield makeSuccessResult();
				}
			})();
			return Object.assign(createMockQuery([]), {
				[Symbol.asyncIterator]: () => stream,
			});
		};
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runner = yield* makeClaudeSessionRunner(
						{
							daemonConfigDir: getConfigDir(),
							queryFactory,
							capabilitiesService,
							isBackgroundBusy: () => backgroundBusy,
						},
						() => Effect.succeed({}),
					);
					const admission = yield* makeRunnerAdmission(runner, "claude");
					if (!runner.getNativeSessionEffect)
						throw new Error("Missing native session lookup");
					const first = send("turn-1");
					yield* admitRunnerCommand(admission, runner, {
						...first,
						input: { ...first.input, shellConfig: { interactive: false } },
					});
					const deferred = send("turn-2");
					const configDir = deferred.input.configDir;
					const input = {
						...deferred.input,
						shellConfig: { interactive: true },
					};
					backgroundBusy = true;
					expect(
						(yield* admitRunnerCommand(admission, runner, {
							...deferred,
							input,
						})).status,
					).toBe("completed");
					expect(launches).toEqual([
						{
							configDir: send("turn-1").input.configDir,
							prompts: ["turn-1", "turn-2"],
						},
					]);
					expect(
						yield* runner.getNativeSessionEffect("session-1"),
					).toMatchObject({
						configDir: send("turn-1").input.configDir,
						instanceId: "claude",
					});
					backgroundBusy = false;
					expect(
						(yield* admitRunnerCommand(admission, runner, {
							...send("turn-3"),
							input: { ...input, inputId: "turn-3", prompt: "turn-3" },
						})).status,
					).toBe("completed");
					expect(launches).toHaveLength(2);
					expect(launches[1]).toEqual({ configDir, prompts: ["turn-3"] });
				}),
			),
		);
	});

	it("refuses a busy account switch before prompt admission and rebinds on quiet retry", async () => {
		let backgroundBusy = false;
		const launches: Array<{
			configDir: ReturnType<typeof configuredClaudeConfigDir>;
			prompts: string[];
		}> = [];
		const queryFactory: NonNullable<
			ClaudeProviderInstanceDeps["queryFactory"]
		> = ({ prompt, configDir }) => {
			const launch: (typeof launches)[number] = { configDir, prompts: [] };
			launches.push(launch);
			const stream = (async function* () {
				for await (const message of prompt) {
					const content = message.message.content;
					launch.prompts.push(
						typeof content === "string"
							? content
							: content
									.flatMap((part) => (part.type === "text" ? [part.text] : []))
									.join(""),
					);
					yield makeSuccessResult();
				}
			})();
			return Object.assign(createMockQuery([]), {
				[Symbol.asyncIterator]: () => stream,
			});
		};
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runner = yield* makeClaudeSessionRunner(
						{
							daemonConfigDir: getConfigDir(),
							queryFactory,
							capabilitiesService,
							isBackgroundBusy: () => backgroundBusy,
						},
						() => Effect.succeed({}),
					);
					const admission = yield* makeRunnerAdmission(runner, "claude");
					const source = send("account-a");
					expect(
						(yield* admitRunnerCommand(admission, runner, source)).status,
					).toBe("completed");
					const next = send("account-b");
					const target = {
						...next,
						input: {
							...next.input,
							instanceId: "account-b",
							configDir: configuredClaudeConfigDir("/tmp/claude-account-b"),
						},
					};
					backgroundBusy = true;
					const busyExit = yield* Effect.exit(
						admitRunnerCommand(admission, runner, target),
					);
					expect(launches).toEqual([
						{ configDir: source.input.configDir, prompts: ["account-a"] },
					]);
					expect(Exit.isFailure(busyExit)).toBe(true);
					if (Exit.isFailure(busyExit)) {
						expect(busyExit.cause.reasons).toHaveLength(1);
						expect(
							busyExit.cause.reasons
								.filter(Cause.isFailReason)
								.map((reason) => reason.error.retryable),
						).toEqual([true]);
					}
					backgroundBusy = false;
					expect(
						(yield* admitRunnerCommand(admission, runner, target)).status,
					).toBe("completed");
					expect(launches).toEqual([
						{ configDir: source.input.configDir, prompts: ["account-a"] },
						{ configDir: target.input.configDir, prompts: ["account-b"] },
					]);
				}),
			),
		);
	});

	it("routes subagent persistence and background bookkeeping through JSON messages", async () => {
		const outputs: SessionOutput[] = [];
		const ensureClaudeSubagentSession = vi.fn(() => Effect.void);
		const childSessionId = claudeSubagentSessionId({
			parentConduitSessionId: "session-1",
			parentClaudeSessionId: "sdk-parent",
			sdkSubagentId: "agent-1",
		});
		const query = createMockQuery([
			{
				type: "stream_event",
				session_id: "sdk-parent",
				uuid: "00000000-0000-0000-0000-000000000499",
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
				session_id: "sdk-parent",
				uuid: "00000000-0000-0000-0000-000000000500",
				task_id: "agent-1",
				tool_use_id: "tool-1",
				description: "Audit auth",
				task_type: "explore",
			},
			{
				type: "system",
				subtype: "background_tasks_changed",
				session_id: "sdk-parent",
				uuid: "00000000-0000-0000-0000-000000000501",
				tasks: [
					{
						task_id: "background-1",
						task_type: "local_bash",
						description: "Watch tests",
					},
				],
			} as unknown as SDKMessage,
			makeSuccessResult({ session_id: "sdk-parent" }),
		]);
		const deps = {
			workspaceRoot: "/tmp/ws",
			daemonConfigDir: getConfigDir(),
			queryFactory: () => query,
			capabilitiesService,
			subagentSdk: {
				listSubagents: async () => [],
				getSubagentMessages: async () => [],
			},
			// Host callbacks must not be read, even if supplied as extra properties.
			ensureClaudeSubagentSession,
		};
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runner = yield* makeClaudeSessionRunner(deps, (output) =>
						Effect.sync(() => {
							const message = roundTrip(output);
							outputs.push(message);
							if (message.type === "ensure-subagent-session") {
								expect(message.input).toMatchObject({
									parentSessionId: "session-1",
									providerSessionId: "agent-1",
									title: "Audit auth",
								});
							}
							return {};
						}),
					);
					const admission = yield* makeRunnerAdmission(runner, "claude");
					expect(
						(yield* admitRunnerCommand(
							admission,
							runner,
							roundTrip(send("turn-1")),
						)).status,
					).toBe("completed");
					yield* Effect.promise(() =>
						vi.waitFor(() => {
							expect(outputs).toContainEqual(
								expect.objectContaining({
									type: "event",
									event: expect.objectContaining({
										type: "tool.running",
										data: expect.objectContaining({
											metadata: expect.objectContaining({
												childSessionId,
											}),
										}),
									}),
								}),
							);
						}),
					);
					const taskLists = () =>
						outputs.flatMap((output) =>
							output.type === "event" &&
							output.event.type === "evidence.tasks_snapshot"
								? [output.event.data]
								: [],
						);
					expect(taskLists()).toContainEqual({
						label: "",
						tasks: [
							{
								key: { taskId: "background-1" },
								taskType: "local_bash",
								description: "Watch tests",
								ambient: false,
								firstSeenAt: expect.any(Number),
							},
						],
					});
					yield* runner.executeEffect({
						type: "end-session",
						sessionId: "session-1",
					});
					expect(taskLists().at(-1)).toEqual({ label: "", tasks: [] });
					expect(ensureClaudeSubagentSession).not.toHaveBeenCalled();
				}),
			),
		);
	});

	// conduit-test-hyx7k.2 (F5): with subagents running, every routed message republished the
	// unchanged list, and each copy was stored. Only the SDK's own lists go out now.
	it("sends only the SDK's own task lists while subagents run", async () => {
		const trace = readFileSync(
			join(
				import.meta.dirname,
				"../../../fixtures/claude-sdk-traces/concurrent-background-work-turn.jsonl",
			),
			"utf8",
		)
			.trim()
			.split("\n")
			.map((line) => decodeClaudeSDKMessage(JSON.parse(line)) as SDKMessage);
		const outputs: SessionOutput[] = [];
		let completed = 0;
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					// The query's end clears its tasks after the trace's fourth result.
					const queryEnded = yield* Deferred.make<void>();
					const runner = yield* makeClaudeSessionRunner(
						{
							daemonConfigDir: getConfigDir(),
							queryFactory: () => createMockQuery(trace),
							capabilitiesService,
							subagentSdk: {
								listSubagents: async () => [],
								getSubagentMessages: async () => [],
							},
						},
						(output) =>
							Effect.gen(function* () {
								outputs.push(roundTrip(output));
								if (output.type === "event") {
									if (output.event.type === "turn.completed") completed++;
									if (
										completed === 4 &&
										output.event.type === "evidence.tasks_snapshot"
									)
										yield* Deferred.succeed(queryEnded, undefined);
								}
								return output.type === "read-subagent-transcript"
									? { subagentTranscript: { messages: [], parts: [] } }
									: {};
							}),
					);
					const admission = yield* makeRunnerAdmission(runner, "claude");
					yield* admitRunnerCommand(
						admission,
						runner,
						roundTrip(send("turn-1")),
					);
					yield* Deferred.await(queryEnded);
				}),
			),
		);
		const published = outputs.flatMap((output) =>
			output.type === "event" && output.event.type === "evidence.tasks_snapshot"
				? [
						output.event
							.data as CanonicalEvent<"evidence.tasks_snapshot">["data"],
					]
				: [],
		);
		// The query's end clears its tasks (CONTRACT.md 2825-2826).
		expect(published.at(-1)).toEqual({ label: "", tasks: [] });
		const listed = published.slice(0, -1);
		// Each SDK list goes out once, in order, and the runner sends none of its own.
		expect(
			listed.map(({ tasks }) => tasks.map(({ key }) => key.taskId)),
		).toEqual(
			trace.flatMap((message) =>
				message.type === "system" &&
				message.subtype === "background_tasks_changed"
					? [message.tasks.map((task) => task.task_id)]
					: [],
			),
		);
	});

	// conduit-test-hyx7k.3 review: a task's facts are its query's. The next query that resumes
	// the same task id starts it afresh: no earlier run, start time or paused total.
	it("starts a task resumed by the next query afresh", async () => {
		const agentStarted = (n: number) => [
			{
				type: "stream_event",
				parent_tool_use_id: null,
				event: {
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "tool_use",
						id: `tool-${n}`,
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
				run_id: `run-${n}`,
				tool_use_id: `tool-${n}`,
				description: "Audit auth",
				task_type: "explore",
			},
		];
		const events = await sendOnFreshQueries(
			[
				{
					at: T0,
					messages: [
						...agentStarted(1),
						{
							type: "system",
							subtype: "task_updated",
							task_id: "agent-1",
							patch: { status: "running", total_paused_ms: 5_000 },
						},
						{
							type: "system",
							subtype: "task_notification",
							task_id: "agent-1",
							tool_use_id: "tool-1",
							status: "completed",
							output_file: "/tmp/agent-1.output",
							summary: "Audited",
						},
					],
				},
				// Resumed under the same id, and its query ends with no report.
				{
					at: T1,
					messages: [
						...agentStarted(2),
						{
							type: "system",
							subtype: "task_updated",
							task_id: "agent-1",
							patch: { status: "running" },
						},
					],
				},
			],
			(events) => childRuns(events).length === 2,
		);
		expect(childRuns(events).map(({ taskRun }) => taskRun)).toEqual([
			{ taskId: "agent-1", runId: "run-1" },
			{ taskId: "agent-1", runId: "run-2" },
		]);
		const resumed = events.flatMap((event) =>
			event.type === "tool.running" &&
			isRecord(event.data) &&
			event.data["partId"] === "tool-2" &&
			isRecord(event.data["metadata"])
				? [event.data["metadata"]]
				: [],
		);
		expect(resumed).toContainEqual(
			expect.objectContaining({ taskStartedAt: T1 }),
		);
		expect(resumed).not.toContainEqual(
			expect.objectContaining({ taskStartedAt: T0 }),
		);
		expect(resumed).not.toContainEqual(
			expect.objectContaining({ pausedMs: 5_000 }),
		);
	});

	// conduit-test-hyx7k.3 review: a runner without a host first sees a task per query, as one
	// with a host does. The next query that lists it again saw it first when it listed it.
	it("dates a task the next query lists again from that list", async () => {
		const listShell = {
			type: "system",
			subtype: "background_tasks_changed",
			tasks: [
				{ task_id: "shell-1", task_type: "local_bash", description: "Serve" },
			],
		};
		const firstSeen = (events: readonly RunnerEvent[]) =>
			events.flatMap((event) =>
				event.type === "evidence.tasks_snapshot"
					? (
							event.data as CanonicalEvent<"evidence.tasks_snapshot">["data"]
						).tasks.map((task) => task.firstSeenAt)
					: [],
			);
		const events = await sendOnFreshQueries(
			[
				{ at: T0, messages: [listShell] },
				{ at: T1, messages: [listShell] },
			],
			(events) => firstSeen(events).length === 2,
		);
		expect(firstSeen(events)).toEqual([T0, T1]);
	});

	const fixture = (name: string) =>
		readFileSync(
			join(import.meta.dirname, "../../../fixtures/claude-sdk-traces", name),
			"utf8",
		);

	// conduit-test-hyx7k.4: every task frame is its Task Run's evidence, reported as it arrives.
	// No frame here has a launching row, so ownership holds them all: the evidence skips the hold.
	it("reports each task frame's run evidence past the ownership hold", async () => {
		const trace = fixture("task-runs-resume-turn.jsonl")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as object);
		const expected: unknown[] = JSON.parse(
			fixture("task-runs-resume-turn.evidence.json"),
		);
		const runEvidence = (events: readonly RunnerEvent[]) =>
			events.flatMap((event) =>
				event.type === "evidence.task_event" ? [event.data] : [],
			);
		const events = await sendOnFreshQueries(
			[{ at: T0, messages: trace }],
			(events) => runEvidence(events).length === expected.length,
		);
		expect(runEvidence(events)).toEqual(expected);
		// The list names each run, so the resumed run is not its task's first.
		expect(
			events.flatMap((event) =>
				event.type === "evidence.tasks_snapshot"
					? (
							event.data as CanonicalEvent<"evidence.tasks_snapshot">["data"]
						).tasks.map(({ key }) => key)
					: [],
			),
		).toContainEqual({ taskId: "a7f3c9e2b4d6a8f01", runId: "r02" });
	});

	// The lists too, between the run evidence as the runner sent them. The first is a real capture.
	it.each([
		"task-runs-send-message-resume",
		"task-runs-resume-turn",
	])("reports the task facts of %s in the order Claude sent them", async (name) => {
		const trace = fixture(`${name}.jsonl`)
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as object);
		const expected: unknown[] = JSON.parse(fixture(`${name}.facts.json`));
		const facts = (events: readonly RunnerEvent[]) =>
			events.flatMap(({ type, data }) =>
				type === "evidence.task_event" || type === "evidence.tasks_snapshot"
					? [{ type, data }]
					: [],
			);
		const events = await sendOnFreshQueries(
			[{ at: T0, messages: trace }],
			(events) => facts(events).length === expected.length,
		);
		expect(facts(events)).toEqual(expected);
	});

	const toolCall = (id: string, parent: string | null = null) => ({
		type: "assistant",
		parent_tool_use_id: parent,
		message: {
			id: `msg-${id}`,
			role: "assistant",
			model: "claude-opus-4-8",
			content: [{ type: "tool_use", id, name: "Bash", input: {} }],
		},
	});
	const taskStarted = (id: string, fields: object = {}) => ({
		type: "system",
		subtype: "task_started",
		task_id: `task-${id}`,
		run_id: "r1",
		tool_use_id: id,
		task_type: "local_bash",
		description: id,
		is_backgrounded: false,
		...fields,
	});

	// conduit-test-hyx7k.15. What waits for a run could be: the main thread, for a call an agent made;
	// its launcher, for an agent the main thread resumed; or said of a run nothing waits for.
	it("names what waits for each run's result", async () => {
		const waiting = (events: readonly RunnerEvent[]) =>
			events
				.filter(({ type }) => type === "evidence.task_event")
				.flatMap((event) => translateProviderRuntimeEventToDomain(event).events)
				.flatMap((event) =>
					event.type === "evidence.task_event" &&
					event.data.event.tag === "started"
						? [[event.data.event.toolCallId, event.data.event.awaitedBy]]
						: [],
				);
		const byAgent = { parent_task_id: "task-agent" };
		const { is_backgrounded: _, ...unflagged } = taskStarted("workflow");
		const events = await sendOnFreshQueries(
			[
				{
					at: T0,
					messages: [
						...["main", "agent", "resumed", "background", "workflow"].map(
							(id) => toolCall(id),
						),
						toolCall("by-agent", "agent"),
						taskStarted("main"),
						taskStarted("by-agent", byAgent),
						// A resumed agent keeps the parent that first launched it.
						taskStarted("resumed", byAgent),
						taskStarted("background", { is_backgrounded: true }),
						unflagged,
						taskStarted("unseen"),
					],
				},
			],
			(events) => waiting(events).length === 6,
		);
		expect(waiting(events)).toEqual([
			["main", "main"],
			["by-agent", "parent"],
			["resumed", "main"],
			["background", undefined],
			["workflow", undefined],
			["unseen", undefined],
		]);
	});

	const idles = (events: readonly RunnerEvent[]) =>
		events
			.filter(({ type }) => type === "evidence.main_thread_idle")
			.flatMap((event) => translateProviderRuntimeEventToDomain(event).events)
			.map(({ data }) => (data as { interrupted: boolean }).interrupted);

	// conduit-test-hyx7k.15. The main thread's idle could be: missing for a wake's turn or an input's
	// that has not started; sent for a local command, which runs no turn; or late, past facts Claude
	// sent after it. Each result says it alone. The stream's end is the last one here (until .8).
	it("reports the main thread idle at each of its turns' results", async () => {
		const events = await sendOnFreshQueries(
			[
				{
					at: T0,
					messages: [
						toolCall("first"),
						taskStarted("first"),
						makeSuccessResult(),
						taskStarted("next"),
						makeSuccessResult({ num_turns: 0 }),
						toolCall("woken"),
						makeErrorResult({
							terminal_reason: "aborted_tools",
							errors: ["[ede_diagnostic] result_type=user"],
						}),
						makeErrorResult({ terminal_reason: "aborted_streaming" }),
						makeErrorResult({
							terminal_reason: "error",
							errors: ["Stream aborted by the API"],
						} as object),
						makeErrorResult({ errors: ["Request interrupted by user"] }),
					],
				},
			],
			(events) => idles(events).length === 7,
		);
		expect(idles(events)).toEqual([
			false,
			true,
			true,
			false,
			true,
			false,
			false,
		]);
		expect(
			events
				.flatMap(({ type }) =>
					type === "evidence.task_event" || type === "evidence.main_thread_idle"
						? [type]
						: [],
				)
				.slice(0, 3),
		).toEqual([
			"evidence.task_event",
			"evidence.main_thread_idle",
			"evidence.task_event",
		]);
	});

	// conduit-test-hyx7k.15. A user's Stop could: make a turn that failed by itself look stopped; or
	// not show at all, when the query ends with no result for the turn (until .8).
	it.each([
		{
			ending: "its own error's result",
			messages: [makeErrorResult({ errors: ["API Error: 529 overloaded"] })],
			interrupted: [false, false],
		},
		{
			ending: "the Stop's result",
			messages: [makeErrorResult({ terminal_reason: "aborted_streaming" })],
			interrupted: [true, false],
		},
		{ ending: "no result", messages: [], interrupted: [true] },
	])("says whether the Stop ended the turn, given $ending", async ({
		messages,
		interrupted,
	}) => {
		const events: RunnerEvent[] = [];
		const running = Deferred.makeUnsafe<void>();
		const stopped = Deferred.makeUnsafe<void>();
		const done = Deferred.makeUnsafe<void>();
		const answer = async function* (prompt: AsyncIterable<unknown>) {
			// The SDK holds the input before the Stop comes, so the Stop interrupts its turn.
			await prompt[Symbol.asyncIterator]().next();
			yield {
				type: "command_lifecycle",
				state: "started",
				command_uuid: "turn-1",
				session_id: "sdk-parent",
			} as unknown as SDKMessage;
			Deferred.doneUnsafe(running, Effect.void);
			await Effect.runPromise(Deferred.await(stopped));
			yield* messages;
		};
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runner = yield* makeClaudeSessionRunner(
						{
							daemonConfigDir: getConfigDir(),
							capabilitiesService,
							queryFactory: ({ prompt }) =>
								Object.assign(createMockQuery([]), {
									[Symbol.asyncIterator]: () => answer(prompt),
									interrupt: async () => {
										Deferred.doneUnsafe(stopped, Effect.void);
									},
								}),
						},
						(output) =>
							Effect.sync(() => {
								if (output.type === "event")
									events.push(roundTrip(output).event);
								if (idles(events).length === interrupted.length)
									Deferred.doneUnsafe(done, Effect.void);
								return {};
							}),
					);
					const command = send("turn-1");
					// As in the runner's own process: the daemon's admission closes a failed send's sink.
					yield* Effect.forkChild(
						runner.executeNativeEffect({
							...command,
							input: { ...command.input, runId: "run-1" },
						}),
					);
					yield* Deferred.await(running);
					yield* runner.executeEffect({
						type: "interrupt",
						sessionId: "session-1",
					});
					yield* Deferred.await(done);
				}),
			),
		);
		expect(idles(events)).toEqual(interrupted);
	});

	// conduit-test-hyx7k.4: each wake for a finished run names that run, so a resumed task's wake is
	// never its earlier run's. Read off the stored events, past the wire's translation.
	it("names the run each wake is for, the resumed one included", async () => {
		const trace = fixture("task-runs-send-message-resume.jsonl")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as object);
		const wakes = (events: readonly RunnerEvent[]) =>
			events
				.filter(({ type }) => type === "evidence.turn_started")
				.flatMap((event) => translateProviderRuntimeEventToDomain(event).events)
				.map(({ data }) => data);
		const events = await sendOnFreshQueries(
			[{ at: T0, messages: trace }],
			(events) => wakes(events).length === 3,
		);
		const agent = "a2c8c023e24a0c9e2";
		expect(wakes(events)).toEqual([
			{
				label: "",
				wakeTask: { taskId: agent, runId: "0my6wsfz3-f6eab87d" },
			},
			// The turn that resumed it was sent, not woken; this replay sent only the first.
			{ label: "" },
			{
				label: "",
				wakeTask: { taskId: agent, runId: "0my6wsp72-cf3d33ca" },
			},
		]);
	});

	// conduit-test-hyx7k.15. A child's Run could: name no Task Run, or its task's earlier run, so the
	// Run Ledger never ends it; not open for a resumed agent, whose prompt only its transcript has;
	// or open with nothing to end it, on a CLI whose frames name no run.
	const childRuns = (events: readonly RunnerEvent[]) =>
		events
			.filter(({ type }) => type === "run.started")
			.flatMap((event) => translateProviderRuntimeEventToDomain(event).events)
			.flatMap((event) =>
				event.type === "run.started" && event.data.taskRun
					? [{ sessionId: event.sessionId, ...event.data }]
					: [],
			);
	const agent = "a2c8c023e24a0c9e2";
	const resumeTrace = () =>
		fixture("task-runs-send-message-resume.jsonl")
			.trim()
			.split("\n")
			.map((line): Record<string, unknown> => JSON.parse(line));

	it("opens a resumed agent's next Run at its next prompt, each naming its Task Run", async () => {
		const trace = resumeTrace();
		const resume = trace.findIndex(
			(frame) =>
				frame["subtype"] === "task_started" &&
				frame["run_id"] === "0my6wsp72-cf3d33ca",
		);
		let sawFirstRun = () => {};
		const firstRun = new Promise<void>((resolve) => {
			sawFirstRun = resolve;
		});
		const promptOf = (frame?: Record<string, unknown>) =>
			String(frame?.["prompt"]);
		const prompts = [
			promptOf(
				trace.find(
					(frame) =>
						frame["subtype"] === "task_started" &&
						frame["run_id"] === "0my6wsfz3-f6eab87d",
				),
			),
		];
		const events = await sendOnFreshQueries(
			[
				{
					at: T0,
					messages: [
						...trace.slice(0, resume),
						firstRun.then(() => {
							// How Claude Code writes a resume's prompt in the agent's transcript.
							prompts.push(
								`The coordinator sent a message while you were working:\n${promptOf(trace[resume])}\n\nAddress this before completing your current task.`,
							);
							return trace[resume] ?? {};
						}),
						...trace.slice(resume + 1),
					],
				},
			],
			(events) => {
				if (childRuns(events).length === 1) sawFirstRun();
				return childRuns(events).length === 2;
			},
			() => prompts,
		);
		const [first, second] = childRuns(events);
		expect(first).toMatchObject({
			inputId: "00000000-0000-0000-0000-000000000700",
			taskRun: { taskId: agent, runId: "0my6wsfz3-f6eab87d" },
		});
		expect(second).toMatchObject({
			sessionId: first?.sessionId,
			inputId: "00000000-0000-0000-0000-000000000701",
			taskRun: { taskId: agent, runId: "0my6wsp72-cf3d33ca" },
		});
		expect(second?.requestedRunId).not.toBe(first?.requestedRunId);
		// The runner reports what its provider said; the Run Ledger alone ends a child's Run.
		expect(
			events.filter(
				({ type, sessionId }) =>
					sessionId === first?.sessionId && type.startsWith("turn."),
			),
		).toEqual([]);
	});

	it("starts no Run for an agent whose CLI names no run, and its messages still land", async () => {
		const childText = (events: readonly RunnerEvent[]) =>
			events.filter(
				({ type, sessionId, data }) =>
					type === "text.delta" &&
					sessionId !== "session-1" &&
					(data as { text?: string }).text === "Audit auth",
			);
		const events = await sendOnFreshQueries(
			[
				{
					at: T0,
					messages: resumeTrace().map(({ run_id: _, ...frame }) => frame),
				},
			],
			(events) => childText(events).length === 1,
		);
		const child = childText(events)[0]?.sessionId;
		const own = events.filter(({ sessionId }) => sessionId === child);
		expect(own.map(({ type }) => type)).not.toContain("run.started");
		expect(own.filter(({ runId }) => runId !== undefined)).toEqual([]);
	});

	// conduit-test-hyx7k.4: a resumed process closes a task it has no end for with a guess, and Claude
	// Code starts no turn for it. A turn opened here would have no result to end it.
	it.each([
		"unfinished_at_resume",
		"worker_restart",
	])("starts no wake turn for a report that only guesses (%s)", async (reason) => {
		const closed = Deferred.makeUnsafe<void>();
		const messages = [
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
			makeSuccessResult(),
			{
				type: "system",
				subtype: "task_notification",
				task_id: "agent-1",
				run_id: "r01",
				tool_use_id: "tool-1",
				status: "failed",
				reason,
				output_file: "",
				summary: "No record of its end",
			},
			// Last, so its evidence says the report was handled. The query stays open behind it.
			{
				type: "system",
				subtype: "background_tasks_changed",
				tasks: [
					{ task_id: "shell-1", task_type: "local_bash", description: "Serve" },
				],
			},
		].map(
			(message, i) =>
				({
					...message,
					session_id: "sdk-parent",
					uuid: `00000000-0000-0000-0000-00000000080${i}`,
				}) as unknown as SDKMessage,
		);
		const turns: boolean[] = [];
		const evidence: string[] = [];
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const handled = yield* Deferred.make<void>();
					const runner = yield* makeClaudeSessionRunner(
						{
							daemonConfigDir: getConfigDir(),
							capabilitiesService,
							queryFactory: () =>
								Object.assign(createMockQuery([]), {
									[Symbol.asyncIterator]: () =>
										(async function* () {
											yield* messages;
											await Effect.runPromise(Deferred.await(closed));
										})(),
									close: () => Deferred.doneUnsafe(closed, Effect.void),
								}),
							onTurnStateChanged: (_sessionId, inFlight) =>
								turns.push(inFlight),
						},
						(output) =>
							Effect.gen(function* () {
								if (output.type !== "event") return {};
								evidence.push(output.event.type);
								if (output.event.type === "evidence.tasks_snapshot")
									yield* Deferred.succeed(handled, undefined);
								return {};
							}),
					);
					const admission = yield* makeRunnerAdmission(runner, "claude");
					yield* admitRunnerCommand(admission, runner, send("turn-1"));
					yield* Deferred.await(handled);
					expect(turns.at(-1)).toBe(false);
					expect(evidence).not.toContain("evidence.turn_started");
				}),
			).pipe(Effect.ensuring(Deferred.succeed(closed, undefined))),
		);
	});

	it("sends turns, answers an approval and interrupts using only messages", async () => {
		const outputs: SessionOutput[] = [];
		const prompts: string[] = [];
		const permissions: Array<PermissionResult | null> = [];
		const approval = await Effect.runPromise(
			Deferred.make<Extract<SessionOutput, { type: "permission-request" }>>(),
		);
		const question = await Effect.runPromise(
			Deferred.make<Extract<SessionOutput, { type: "question-request" }>>(),
		);
		const secondTurn = await Effect.runPromise(Deferred.make<void>());
		const stop = await Effect.runPromise(Deferred.make<void>());
		const queryFactory = vi.fn(
			({
				prompt,
				options,
			}: Parameters<
				NonNullable<ClaudeProviderInstanceDeps["queryFactory"]>
			>[0]) => {
				const canUseTool = options?.canUseTool;
				const signal = options?.abortController?.signal;
				if (!canUseTool || !signal)
					throw new Error("Missing SDK permission bridge");
				const stream = (async function* () {
					for await (const message of prompt) {
						const content = message.message.content;
						prompts.push(
							typeof content === "string"
								? content
								: content
										.flatMap((part) =>
											part.type === "text" ? [part.text] : [],
										)
										.join(""),
						);
						if (prompts.length === 1) {
							permissions.push(
								await canUseTool(
									"Bash",
									{ command: "pwd" },
									{
										signal,
										toolUseID: "tool-1",
										requestId: "sdk-request-1",
									},
								),
							);
							permissions.push(
								await canUseTool(
									"AskUserQuestion",
									{
										questions: [
											{
												question: "Continue?",
												header: "Next",
												options: [{ label: "Yes", description: "Continue" }],
											},
										],
									},
									{
										signal,
										toolUseID: "question-1",
										requestId: "sdk-question-1",
									},
								),
							);
							yield makeSuccessResult();
						} else {
							await Effect.runPromise(Deferred.succeed(secondTurn, undefined));
							await Effect.runPromise(Deferred.await(stop));
							yield makeErrorResult({ errors: ["Interrupted"] });
						}
					}
				})();
				return Object.assign(createMockQuery([]), {
					[Symbol.asyncIterator]: () => stream,
					interrupt: vi.fn(async () => {
						await Effect.runPromise(Deferred.succeed(stop, undefined));
					}),
				});
			},
		);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runner = yield* makeClaudeSessionRunner(
						{
							daemonConfigDir: getConfigDir(),
							queryFactory,
							capabilitiesService,
						},
						(output) =>
							Effect.gen(function* () {
								const message = roundTrip(output);
								outputs.push(message);
								if (message.type === "permission-request") {
									yield* Deferred.succeed(approval, message);
								}
								if (message.type === "question-request") {
									yield* Deferred.succeed(question, message);
								}
								return {};
							}),
					);
					const admission = yield* makeRunnerAdmission(runner, "claude");
					const first = yield* Effect.forkChild(
						admitRunnerCommand(admission, runner, roundTrip(send("turn-1"))),
					);
					const request = yield* Deferred.await(approval);
					expect(request.request.toolName).toBe("Bash");
					yield* runner.executeEffect(
						roundTrip({
							type: "answer-permission",
							sinkId: request.sinkId,
							requestId: request.request.requestId,
							response: { decision: "once" },
						} satisfies SessionCommand),
					);
					const questionRequest = yield* Deferred.await(question);
					yield* runner.executeEffect(
						roundTrip({
							type: "answer-question",
							sinkId: questionRequest.sinkId,
							requestId: questionRequest.request.requestId,
							answers: { "0": "Yes" },
						} satisfies SessionCommand),
					);
					expect(roundTrip(yield* Fiber.join(first)).status).toBe("completed");
					expect(permissions[0]).toEqual({
						behavior: "allow",
						updatedInput: { command: "pwd" },
					});
					expect(permissions[1]).toMatchObject({
						behavior: "allow",
						updatedInput: { answers: { "Continue?": "Yes" } },
					});

					const second = yield* Effect.forkChild(
						admitRunnerCommand(admission, runner, roundTrip(send("turn-2"))),
					);
					yield* Deferred.await(secondTurn);
					yield* runner.executeEffect(
						roundTrip({
							type: "interrupt",
							sessionId: "session-1",
						} satisfies SessionCommand),
					);
					expect(roundTrip(yield* Fiber.join(second)).status).toBe(
						"interrupted",
					);
					expect(prompts).toEqual(["turn-1", "turn-2"]);
					expect(queryFactory).toHaveBeenCalledTimes(1);
					expect(
						outputs
							.filter((output) => output.type === "event")
							.map((output) => output.event.type),
					).toContain("turn.interrupted");
				}),
			),
		);
	});

	it("finishes the active turn before shutdown-after-turn closes the query", async () => {
		const started = await Effect.runPromise(Deferred.make<void>());
		const finish = await Effect.runPromise(Deferred.make<void>());
		const shutdown = await Effect.runPromise(Deferred.make<void>());
		const closed = vi.fn();
		const queryFactory = vi.fn(
			({
				prompt,
			}: Parameters<
				NonNullable<ClaudeProviderInstanceDeps["queryFactory"]>
			>[0]) => {
				const stream = (async function* () {
					for await (const _message of prompt) {
						await Effect.runPromise(Deferred.succeed(started, undefined));
						await Effect.runPromise(Deferred.await(finish));
						yield makeSuccessResult();
					}
				})();
				return Object.assign(createMockQuery([]), {
					[Symbol.asyncIterator]: () => stream,
					close: closed,
				});
			},
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runner = yield* makeClaudeSessionRunner(
						{
							daemonConfigDir: getConfigDir(),
							queryFactory,
							capabilitiesService,
						},
						(output) =>
							output.type === "release-sink"
								? Deferred.succeed(shutdown, undefined).pipe(Effect.as({}))
								: Effect.succeed({}),
					);
					const admission = yield* makeRunnerAdmission(runner, "claude");
					const turn = yield* Effect.forkChild(
						admitRunnerCommand(admission, runner, send("turn-1")),
					);
					yield* Deferred.await(started);
					yield* runner.executeEffect({
						type: "shutdown-after-turn",
						sessionId: "session-1",
					});
					expect(closed).not.toHaveBeenCalled();
					yield* Deferred.succeed(finish, undefined);
					expect((yield* Fiber.join(turn)).status).toBe("completed");
					yield* Deferred.await(shutdown);
					expect(closed).toHaveBeenCalledTimes(1);
				}),
			),
		);
	});
});

effectIt.effect(
	"retains a late-notice producer while a stale Stop waits for message ownership",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const inputId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
				const runId = "source-run";
				const resultFinished = yield* Deferred.make<void>();
				const allowNotice = yield* Deferred.make<void>();
				const noticeHeld = yield* Deferred.make<SessionOutput>();
				const releaseNotice = yield* Deferred.make<void>();
				const noticeFinished = yield* Deferred.make<void>();
				const stopStarted = yield* Deferred.make<void>();
				const finishResult = vi.fn(() =>
					Deferred.doneUnsafe(resultFinished, Effect.void),
				);
				const finishNotice = vi.fn(() =>
					Deferred.doneUnsafe(noticeFinished, Effect.void),
				);
				let producers = 0;
				const onSourceDelivery = vi.fn<
					NonNullable<
						Parameters<typeof makeClaudeSessionRunner>[0]["onSourceDelivery"]
					>
				>(() => (++producers === 1 ? finishResult : finishNotice));
				const query = createMockQuery([]);
				const queryFactory: NonNullable<
					ClaudeProviderInstanceDeps["queryFactory"]
				> = ({ prompt }) => {
					const stream = (async function* (): AsyncGenerator<SDKMessage> {
						for await (const _message of prompt) {
							yield {
								type: "command_lifecycle",
								state: "started",
								command_uuid: inputId,
								uuid: inputId,
								session_id: "sdk-session-1",
							};
							yield makeSuccessResult({ user_message_uuid: inputId });
							await Effect.runPromise(Deferred.await(allowNotice));
							yield provisionalRejectedLimit("sdk-session-1");
						}
					})();
					return Object.assign(query, { [Symbol.asyncIterator]: () => stream });
				};
				const runner = yield* makeClaudeSessionRunner(
					{
						daemonConfigDir: getConfigDir(),
						queryFactory,
						capabilitiesService,
						onSourceDelivery,
					},
					(output) =>
						Effect.gen(function* () {
							if (
								output.type === "event" &&
								output.event.type === "session.usage_limited"
							) {
								yield* Deferred.succeed(noticeHeld, output);
								yield* Deferred.await(releaseNotice);
								return {};
							}
							return {};
						}),
				);
				const admission = yield* makeRunnerAdmission(runner, "claude");
				yield* Effect.gen(function* () {
					const command = send(inputId);
					expect(
						(yield* admitRunnerCommand(admission, runner, {
							...command,
							input: { ...command.input, runId },
						})).status,
					).toBe("accepted");
					yield* Deferred.await(resultFinished);
					expect(finishResult).toHaveBeenCalledOnce();
					yield* Deferred.succeed(allowNotice, undefined);
					expect(yield* Deferred.await(noticeHeld)).toMatchObject({
						type: "event",
						sinkId: inputId,
						event: {
							type: "session.usage_limited",
							sessionId: "session-1",
							data: { cutOffMessageId: inputId },
						},
					});
					expect(onSourceDelivery.mock.calls).toEqual([
						[{ sessionId: "session-1", inputId, runId }],
						[{ sessionId: "session-1", inputId, runId }],
					]);
					expect(finishNotice).not.toHaveBeenCalled();
					const stopping = yield* Effect.forkChild(
						Deferred.succeed(stopStarted, undefined).pipe(
							Effect.andThen(
								runner.executeEffect({
									type: "interrupt",
									sessionId: "session-1",
									runIds: ["obsolete-run"],
								}),
							),
						),
					);
					yield* Deferred.await(stopStarted);
					// Drain runnable effects without releasing the producer or advancing time.
					yield* TestClock.adjust("0 millis");
					expect(stopping.pollUnsafe()).toBeUndefined();
					expect(query.interrupt).not.toHaveBeenCalled();
					expect(query.close).not.toHaveBeenCalled();
					expect(finishNotice).not.toHaveBeenCalled();
					yield* Deferred.succeed(releaseNotice, undefined);
					yield* Fiber.join(stopping);
					yield* Deferred.await(noticeFinished);
					expect(finishNotice).toHaveBeenCalledOnce();
					expect(finishResult).toHaveBeenCalledOnce();
					expect(query.interrupt).not.toHaveBeenCalled();
					expect(query.close).not.toHaveBeenCalled();
				}).pipe(
					Effect.ensuring(
						Deferred.succeed(allowNotice, undefined).pipe(
							Effect.andThen(Deferred.succeed(releaseNotice, undefined)),
							Effect.asVoid,
						),
					),
				);
			}),
		),
);
