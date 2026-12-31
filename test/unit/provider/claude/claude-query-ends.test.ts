// Ways a query announced as started can miss its one end (CONTRACT 8.3, conduit-test-hyx7k.8):
// nothing reads its stream, because it was warm, or its launch failed or was stopped before the
// consumer began; two owners both close it, so it ends twice; its own failure is called Conduit's,
// or the reverse; the end follows what it caused; a launch that gives up leaves its query open.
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
import type { SDKUserMessage } from "../../../../src/lib/provider/claude/types.js";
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

/** The Claude payload, and what it tells its host of each query, in order. */
const withPayload = (options: {
	/** The query's initialization, given its prompt; it succeeds by default. */
	readonly initialize?: (
		prompt: AsyncIterable<SDKUserMessage>,
	) => Promise<unknown>;
	readonly capabilities?: typeof noCapabilities;
}) =>
	Effect.gen(function* () {
		const said: string[] = [];
		const queries: object[] = [];
		const open = new Set<object>();
		const started = yield* Deferred.make<void>();
		const queryFactory: NonNullable<
			ClaudeProviderInstanceDeps["queryFactory"]
		> = ({ prompt }) => {
			const query = Object.assign(createMockQuery([]), {
				initializationResult: () =>
					options.initialize?.(prompt) ?? Promise.resolve({}),
				close: () => void open.delete(query),
				[Symbol.asyncIterator]: () =>
					(async function* () {
						for await (const _message of prompt) yield makeSuccessResult();
					})(),
			});
			open.add(query);
			return query;
		};
		const runner = yield* makeClaudeSessionRunner(
			{
				daemonConfigDir: getConfigDir(),
				queryFactory,
				capabilitiesService: {
					get: () => options.capabilities ?? noCapabilities,
				},
				onQueryStarted: (query) => {
					said.push(`started ${queries.push(query)}`);
					Deferred.doneUnsafe(started, Effect.void);
				},
				onQueryEnded: (query, asked) =>
					said.push(
						`${asked ? "asked" : "unasked"} ${queries.indexOf(query) + 1}`,
					),
			},
			() => Effect.succeed({}),
		);
		const admission = yield* makeRunnerAdmission(runner, "claude");
		const { input } = turn();
		return {
			said,
			open,
			started: Deferred.await(started),
			run: (command: Exclude<SessionCommand, { type: "send-turn" }>) =>
				runner.executeEffect(command),
			warm: runner
				.executeEffect({ type: "pre-warm", sessionId: "session-1", input })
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
			yield* Effect.exit(warm);
			expect(said).toEqual(["started 1", "unasked 1", "warm failed"]);
			expect(open.size).toBe(0);
		}),
	);

	it.effect("warm, and Conduit gives up on its initialization", () =>
		Effect.gen(function* () {
			const { said, open, started, warm } = yield* withPayload({
				initialize: never,
			});
			const warming = yield* Effect.forkChild(Effect.exit(warm));
			yield* started;
			yield* TestClock.adjust("10 seconds");
			yield* Fiber.join(warming);
			expect(said).toEqual(["started 1", "asked 1", "warm failed"]);
			expect(open.size).toBe(0);
		}),
	);

	it.effect("warm, and discarded by a send for another login", () =>
		Effect.gen(function* () {
			const { said, warm, send } = yield* withPayload({});
			yield* warm;
			yield* send({ configDir: configuredClaudeConfigDir("/tmp/other") });
			expect(said).toEqual(["started 1", "asked 1", "started 2"]);
		}),
	);

	for (const type of ["end-session", "shutdown"] as const)
		it.effect(`warm at ${type}`, () =>
			Effect.gen(function* () {
				const { said, open, warm, run } = yield* withPayload({});
				yield* warm;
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
			yield* warm;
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
				yield* warm;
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

	it.effect("launching a fork the CLI refuses", () =>
		Effect.gen(function* () {
			const { said, open, send } = yield* withPayload({
				initialize: () => Promise.reject(new Error("CLI exited")),
			});
			yield* Effect.exit(send({ clearInheritedGoal: true }));
			expect(said).toEqual(["started 1", "unasked 1", "send failed"]);
			expect(open.size).toBe(0);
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
