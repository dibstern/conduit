import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Clock, Deferred, Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeClaudeSDKMessage } from "../../../../src/lib/contracts/providers/claude-agent-sdk.js";
import { getConfigDir } from "../../../../src/lib/daemon/config-persistence.js";
import { makeClaudeSessionRunner } from "../../../../src/lib/provider/claude/claude-provider-runtime.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import type {
	SDKMessage,
	SessionMessage,
} from "../../../../src/lib/provider/claude/types.js";
import { ClaudeBoundaryError } from "../../../../src/lib/provider/event-sink-errors.js";
import type {
	SessionCommand,
	SessionOutput,
} from "../../../../src/lib/provider/runner/session-runner.js";
import { createMockQuery } from "../../../helpers/mock-sdk.js";
import {
	admitRunnerCommand,
	makeRunnerAdmission,
} from "../../../helpers/runner-provider-admission.js";

// conduit-test-hyx7k.3: the runner's task facts moved into one table. Every output a captured
// trace publishes, in order, must not change: task lists, pause totals, firstSeenAt, parent and
// ancestor links, detail, Child Session ids and the agents' final transcript reads.

const TRACES = join(import.meta.dirname, "../../../fixtures/claude-sdk-traces");
const SESSION_ID = "session-1";
const T0 = 1_700_000_000_000;

const capabilitiesService = {
	get: () =>
		Effect.fail(
			new ClaudeBoundaryError({
				operation: "probeCapabilities",
				cause: new Error("No live SDK in runner tests"),
			}),
		),
};

const send: Extract<SessionCommand, { type: "send-turn" }> = {
	type: "send-turn",
	sinkId: "turn-1",
	aborted: false,
	input: {
		facts: { _tag: "Claude" },
		sessionId: SESSION_ID,
		inputId: "turn-1",
		prompt: "turn-1",
		history: [],
		providerState: {},
		workspaceRoot: "/tmp/ws",
		configDir: configuredClaudeConfigDir("/tmp/claude-account"),
		folderSource: "account",
		extraFolders: [],
		model: { providerId: "claude", modelId: "sonnet" },
	},
};

/** Ids and times the replay mints itself, numbered by first appearance. */
function normalize(outputs: readonly SessionOutput[], trace: string): unknown {
	const minted = new Map<string, string>();
	const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
	return JSON.parse(JSON.stringify(outputs), (key, value: unknown) => {
		if (key === "createdAt" || key === "eventId") return undefined;
		if (typeof value !== "string") return value;
		return value.replace(uuid, (id) => {
			if (trace.includes(id)) return id;
			const known = minted.get(id) ?? `<minted-${minted.size}>`;
			minted.set(id, known);
			return known;
		});
	});
}

async function replay(name: string): Promise<unknown> {
	const text = readFileSync(join(TRACES, `${name}.jsonl`), "utf8");
	const trace = text
		.trim()
		.split("\n")
		.map((line) => decodeClaudeSDKMessage(JSON.parse(line)) as SDKMessage);
	const reads: readonly {
		readonly afterMessage: number;
		readonly agentId: string;
		readonly messages: readonly SessionMessage[];
	}[] = JSON.parse(
		readFileSync(join(TRACES, `${name}.subagent-reads.json`), "utf8"),
	);
	// Trace time: every reading while a message is handled sees that message's time.
	let now = T0;
	let played = 0;
	// Only time reads follow the trace; sleeps run on the default clock.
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
	const outputs: SessionOutput[] = [];
	let pendingFinalizers = () => false;
	// A final read forks; let it finish before the next message so the order is the trace's.
	const settle = async () => {
		for (let quiet = 0; quiet < 20; quiet = pendingFinalizers() ? 0 : quiet + 1)
			await setImmediate();
	};
	const played$ = (async function* () {
		for (const [index, message] of trace.entries()) {
			await settle();
			now = T0 + index * 1_000;
			played = index + 1;
			yield message;
		}
		await settle();
	})();
	const query = Object.assign(createMockQuery([]), {
		next: played$.next.bind(played$),
		return: played$.return.bind(played$),
		throw: played$.throw.bind(played$),
		[Symbol.asyncIterator]: () => played$,
	});
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const ended = yield* Deferred.make<void>();
				let listedAfterEnd = false;
				const runner = yield* makeClaudeSessionRunner(
					{
						daemonConfigDir: getConfigDir(),
						queryFactory: () => query,
						capabilitiesService,
						// Only the final reads a delisted or finished agent gets.
						subagentPollIntervalMs: 3_600_000,
						subagentSdk: {
							listSubagents: async () => [],
							getSubagentMessages: async (_parent, agentId) => [
								...(reads
									.filter(
										(read) =>
											read.agentId === agentId && read.afterMessage <= played,
									)
									.at(-1)?.messages ?? []),
							],
						},
					},
					(output) =>
						Effect.gen(function* () {
							outputs.push(JSON.parse(JSON.stringify(output)));
							// The query's end clears its tasks once the trace is played out.
							if (
								played === trace.length &&
								output.type === "event" &&
								output.event.type === "evidence.tasks_snapshot" &&
								!listedAfterEnd
							) {
								listedAfterEnd = true;
								yield* Deferred.succeed(ended, undefined);
							}
							return output.type === "read-subagent-transcript"
								? { subagentTranscript: { messages: [], parts: [] } }
								: {};
						}),
				);
				pendingFinalizers = () =>
					runner.hasPendingSubagentFinalizers?.(SESSION_ID) === true;
				const admission = yield* makeRunnerAdmission(runner, "claude");
				yield* admitRunnerCommand(admission, runner, send);
				yield* Deferred.await(ended);
				yield* Effect.promise(settle);
			}),
		).pipe(Effect.provideService(Clock.Clock, clock)),
	);
	return normalize(outputs, text);
}

describe("Claude runner trace replay", () => {
	// The sink's 50 ms delta-coalescing timer is a setTimeout: on a loaded machine it fired
	// between two messages and split one held delta in two. Frozen, held text leaves only with
	// the next output, as in every capture.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		"concurrent-background-work-turn",
		"foreground-agent-backgrounded-turn",
	])("publishes the same outputs for %s", async (name) => {
		await expect(
			`${JSON.stringify(await replay(name), null, "\t")}\n`,
		).toMatchFileSnapshot(`./golden/${name}.runner-outputs.json`);
	});
});
