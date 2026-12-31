// Ways a query announced as started can miss its one end (CONTRACT 8.3, conduit-test-hyx7k.8):
// nothing reads its stream, because it was warm, or its launch failed or was stopped before the
// consumer began; two owners both close it, so it ends twice; its own failure is called Conduit's,
// or the reverse; the end follows what it caused; a launch that gives up leaves its query open.
// The cause must not be guessed from the failure: Conduit refuses a fork whose CLI is alive with the
// same error it gives when that CLI died, and a CLI also exits because Conduit ended its input.
import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";
import { getConfigDir } from "../../../../src/lib/daemon/config-persistence.js";
import {
	type ClaudeProviderInstanceDeps,
	makeClaudeSessionRunner,
} from "../../../../src/lib/provider/claude/claude-provider-runtime.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import type {
	SDKMessage,
	SDKUserMessage,
} from "../../../../src/lib/provider/claude/types.js";
import { ClaudeBoundaryError } from "../../../../src/lib/provider/event-sink-errors.js";
import type {
	PreparedSessionTurn,
	SessionCommand,
} from "../../../../src/lib/provider/runner/session-runner.js";
import {
	createMockQuery,
	makeSuccessResult,
} from "../../../helpers/mock-sdk.js";
import {
	admitRunnerCommand,
	makeRunnerAdmission,
} from "../../../helpers/runner-provider-admission.js";

const turn = (
	input: Partial<PreparedSessionTurn> = {},
): Extract<SessionCommand, { type: "send-turn" }> => ({
	type: "send-turn",
	sinkId: "turn-1",
	aborted: false,
	input: {
		facts: { _tag: "Claude" },
		sessionId: "session-1",
		inputId: "turn-1",
		runId: "run-1",
		prompt: "turn-1",
		history: [],
		providerState: {},
		workspaceRoot: "/tmp/ws",
		configDir: configuredClaudeConfigDir("/tmp/claude-account"),
		folderSource: "account",
		extraFolders: [],
		model: { providerId: "claude", modelId: "sonnet" },
		...input,
	},
});

const never = () => new Promise<never>(() => {});
const noCapabilities = Effect.fail(
	new ClaudeBoundaryError({
		operation: "probeCapabilities",
		cause: new Error("No live SDK in these tests"),
	}),
);

async function* answerEach(prompt: AsyncIterable<SDKUserMessage>) {
	for await (const _message of prompt) yield makeSuccessResult();
}
/** Reads one input, and then does as `then` says. */
const afterOneInput = (then: () => Iterable<SDKMessage>) =>
	async function* (prompt: AsyncIterable<SDKUserMessage>) {
		await prompt[Symbol.asyncIterator]().next();
		yield* then();
	};
const cliDies = (): never => {
	throw new Error("Claude Code process exited with code 1");
};
const activeGoal = async () => ({ met: false, condition: "Ship it" });

/** The Claude payload, and what it tells its host of each query, in order. */
const withPayload = (options: {
	/** The query's initialization, given its prompt and abort signal; it succeeds by default. */
	readonly initialize?: (
		prompt: AsyncIterable<SDKUserMessage>,
		aborted: AbortSignal | undefined,
	) => Promise<unknown>;
	/** What the query says to its prompt; by default, one result to each input until it ends. */
	readonly answer?: (
		prompt: AsyncIterable<SDKUserMessage>,
	) => AsyncIterable<SDKMessage>;
	readonly readGoalStatus?: ClaudeProviderInstanceDeps["readGoalStatus"];
	readonly interrupt?: () => void;
	readonly capabilities?: typeof noCapabilities;
}) =>
	Effect.gen(function* () {
		const said: string[] = [];
		const queries: object[] = [];
		const open = new Set<object>();
		const started = yield* Deferred.make<void>();
		const ended = yield* Deferred.make<void>();
		const queryFactory: NonNullable<
			ClaudeProviderInstanceDeps["queryFactory"]
		> = ({ prompt, options: { abortController } = {} }) => {
			const query = Object.assign(createMockQuery([]), {
				initializationResult: () =>
					options.initialize?.(prompt, abortController?.signal) ??
					Promise.resolve({}),
				interrupt: async () => options.interrupt?.(),
				close: () => void open.delete(query),
				[Symbol.asyncIterator]: () => (options.answer ?? answerEach)(prompt),
			});
			open.add(query);
			return query;
		};
		const runner = yield* makeClaudeSessionRunner(
			{
				daemonConfigDir: getConfigDir(),
				queryFactory,
				...(options.readGoalStatus && {
					readGoalStatus: options.readGoalStatus,
				}),
				capabilitiesService: {
					get: () => options.capabilities ?? noCapabilities,
				},
				onQueryStarted: (query) => {
					said.push(`started ${queries.push(query)}`);
					Deferred.doneUnsafe(started, Effect.void);
				},
				onQueryEnded: (query, asked) => {
					said.push(
						`${asked ? "asked" : "unasked"} ${queries.indexOf(query) + 1}`,
					);
					Deferred.doneUnsafe(ended, Effect.void);
				},
			},
			() => Effect.succeed({}),
		);
		const admission = yield* makeRunnerAdmission(runner, "claude");
		const { input } = turn();
		return {
			said,
			open,
			started: Deferred.await(started),
			ended: Deferred.await(ended),
			run: (command: Exclude<SessionCommand, { type: "send-turn" }>) =>
				runner.executeEffect(command),
			warm: (over?: Partial<PreparedSessionTurn>) =>
				runner
					.executeEffect({
						type: "pre-warm",
						sessionId: "session-1",
						input: { ...input, ...over },
					})
					.pipe(
						Effect.tapError(() => Effect.sync(() => said.push("warm failed"))),
					),
			send: (over?: Partial<PreparedSessionTurn>) =>
				admitRunnerCommand(admission, runner, turn(over)).pipe(
					Effect.tapError(() => Effect.sync(() => said.push("send failed"))),
				),
		};
	});

describe("[hyx7k.8] a query nothing reads still has its one end", () => {
	it.effect("warm, and its CLI fails to initialize", () =>
		Effect.gen(function* () {
			const { said, open, warm } = yield* withPayload({
				initialize: () => Promise.reject(new Error("CLI exited")),
			});
			yield* Effect.exit(warm());
			expect(said).toEqual(["started 1", "unasked 1", "warm failed"]);
			expect(open.size).toBe(0);
		}),
	);

	it.effect("warm, and Conduit gives up on its initialization", () =>
		Effect.gen(function* () {
			const { said, open, started, warm } = yield* withPayload({
				initialize: never,
			});
			const warming = yield* Effect.forkChild(Effect.exit(warm()));
			yield* started;
			yield* TestClock.adjust("10 seconds");
			yield* Fiber.join(warming);
			expect(said).toEqual(["started 1", "asked 1", "warm failed"]);
			expect(open.size).toBe(0);
		}),
	);

	it.effect("warm, and discarded while it initializes", () =>
		Effect.gen(function* () {
			const { said, started, warm, run } = yield* withPayload({
				// The SDK gives up its input and its initialization as soon as it is aborted.
				initialize: (prompt, aborted) =>
					new Promise((_, reject) => {
						aborted?.addEventListener("abort", () => {
							void prompt[Symbol.asyncIterator]().return?.();
							reject(new Error("Aborted"));
						});
					}),
			});
			const warming = yield* Effect.forkChild(Effect.exit(warm()));
			yield* started;
			yield* run({ type: "end-session", sessionId: "session-1" });
			yield* Fiber.join(warming);
			// The discard fails the warm launch, then closes its query.
			expect(said).toEqual(["started 1", "warm failed", "asked 1"]);
		}),
	);

	it.effect("warm, and discarded by a send for another login", () =>
		Effect.gen(function* () {
			const { said, warm, send } = yield* withPayload({});
			yield* warm();
			yield* send({ configDir: configuredClaudeConfigDir("/tmp/other") });
			expect(said).toEqual(["started 1", "asked 1", "started 2"]);
		}),
	);

	for (const type of ["end-session", "shutdown"] as const)
		it.effect(`warm at ${type}`, () =>
			Effect.gen(function* () {
				const { said, open, warm, run } = yield* withPayload({});
				yield* warm();
				yield* run(
					type === "shutdown" ? { type } : { type, sessionId: "session-1" },
				);
				expect(said).toEqual(["started 1", "asked 1"]);
				expect(open.size).toBe(0);
			}),
		);

	it.effect("warm, and gone before the send that adopts it", () =>
		Effect.gen(function* () {
			const { said, open, warm, send } = yield* withPayload({
				initialize: async (prompt) => {
					// The SDK stops reading its input when its CLI exits.
					await prompt[Symbol.asyncIterator]().return?.();
				},
			});
			yield* warm();
			yield* Effect.exit(send());
			expect(said).toEqual(["started 1", "unasked 1", "send failed"]);
			expect(open.size).toBe(0);
		}),
	);

	it.effect(
		"adopted by a native command that is cut off before it launches",
		() =>
			Effect.gen(function* () {
				const probing = yield* Deferred.make<void>();
				const { said, open, warm, run } = yield* withPayload({
					capabilities: Deferred.succeed(probing, undefined).pipe(
						Effect.andThen(Effect.never),
					),
				});
				yield* warm();
				const command = yield* Effect.forkChild(
					run({
						type: "native-command",
						sessionId: "session-1",
						commandId: "goal-1",
						text: "/goal clear",
					}),
				);
				yield* Deferred.await(probing);
				yield* Fiber.interrupt(command);
				expect(said).toEqual(["started 1", "asked 1"]);
				expect(open.size).toBe(0);
			}),
	);

	it.effect("warm, and its CLI dies before it is discarded", () =>
		Effect.gen(function* () {
			const { said, warm, run } = yield* withPayload({
				initialize: async (prompt) => {
					await prompt[Symbol.asyncIterator]().return?.();
				},
			});
			yield* warm();
			yield* run({ type: "end-session", sessionId: "session-1" });
			expect(said).toEqual(["started 1", "unasked 1"]);
		}),
	);

	for (const [failure, cause, options] of [
		[
			"its CLI fails to initialize",
			"unasked",
			{ initialize: () => Promise.reject(new Error("CLI exited")) },
		],
		[
			"Conduit cannot read its goal",
			"asked",
			{ readGoalStatus: () => Promise.reject(new Error("No transcript")) },
		],
		[
			"its CLI takes the goal clear for a turn",
			"asked",
			{ readGoalStatus: activeGoal },
		],
		[
			"its CLI ends before it confirms the goal clear",
			"unasked",
			{ readGoalStatus: activeGoal, answer: afterOneInput(() => []) },
		],
		[
			"its CLI crashes before it confirms the goal clear",
			"unasked",
			{ readGoalStatus: activeGoal, answer: afterOneInput(cliDies) },
		],
	] as const)
		for (const launch of ["warm", "send"] as const)
			it.effect(`${launch} of a fork, and ${failure}`, () =>
				Effect.gen(function* () {
					const payload = yield* withPayload(options);
					yield* Effect.exit(payload[launch]({ clearInheritedGoal: true }));
					expect(payload.said).toEqual([
						"started 1",
						`${cause} 1`,
						`${launch} failed`,
					]);
					expect(payload.open.size).toBe(0);
				}),
			);

	it.effect("launching a fork when a Stop arrives", () =>
		Effect.gen(function* () {
			const { said, open, started, run, send } = yield* withPayload({
				initialize: never,
			});
			const sending = yield* Effect.forkChild(
				Effect.exit(send({ clearInheritedGoal: true })),
			);
			yield* started;
			yield* run({
				type: "interrupt",
				sessionId: "session-1",
				runIds: ["run-1"],
			});
			yield* Fiber.join(sending);
			expect(said).toEqual(["started 1", "asked 1"]);
			expect(open.size).toBe(0);
		}),
	);
});

describe("[hyx7k.8] a query that is read ends with its own cause", () => {
	for (const [end, then] of [
		["its CLI exits after a turn", () => [makeSuccessResult()]],
		["its CLI exits during a turn", () => []],
		["its CLI crashes during a turn", cliDies],
	] as const)
		it.effect(end, () =>
			Effect.gen(function* () {
				const { said, ended, send, run } = yield* withPayload({
					answer: afterOneInput(then),
				});
				yield* Effect.forkChild(Effect.exit(send()));
				yield* ended;
				yield* run({ type: "end-session", sessionId: "session-1" });
				expect(said.filter((line) => line !== "send failed")).toEqual([
					"started 1",
					"unasked 1",
				]);
			}),
		);

	it.effect("its CLI exits because the session's end closed its input", () =>
		Effect.gen(function* () {
			const { said, send, run } = yield* withPayload({});
			yield* send();
			yield* run({ type: "end-session", sessionId: "session-1" });
			expect(said).toEqual(["started 1", "asked 1"]);
		}),
	);

	it.effect("its CLI exits after it answered a Stop", () =>
		Effect.gen(function* () {
			const reading = yield* Deferred.make<void>();
			const stopped = yield* Deferred.make<void>();
			const { said, ended, send, run } = yield* withPayload({
				interrupt: () => Deferred.doneUnsafe(stopped, Effect.void),
				answer: async function* (prompt) {
					await prompt[Symbol.asyncIterator]().next();
					Deferred.doneUnsafe(reading, Effect.void);
					await Effect.runPromise(Deferred.await(stopped));
					yield makeSuccessResult({ user_message_uuid: "turn-1" });
				},
			});
			const sending = yield* Effect.forkChild(Effect.exit(send()));
			yield* Deferred.await(reading);
			yield* run({ type: "interrupt", sessionId: "session-1" });
			yield* Fiber.join(sending);
			yield* ended;
			expect(said).toEqual(["started 1", "unasked 1"]);
		}),
	);
});
