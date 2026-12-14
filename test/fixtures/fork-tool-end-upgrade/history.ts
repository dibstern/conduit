// One store's history for the Forked backfill (conduit-test-819ve.6). generate.ts writes it with the
// build before Forked, which copied a source's tool rows end columns and all; fork-tool-end.test.ts
// opens that store with the current build and writes the history again into a fresh one, and the
// two must store every tool row the same.
//
// "src" holds a row its first Run ended, a finished row, a foreground row of its second Run and a
// background launch. "f1" forks src while the second Run runs, and "f2" forks f1. The Run's end
// then reaches the copies through their copied run id, and the background task finishes in src
// only. f2's background copy is moved off head.
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { keepOffHead } from "../../../src/lib/persistence/effect/history-graph.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../src/lib/persistence/events.js";

const at = (createdAt: number, metadata: Record<string, unknown> = {}) => ({
	createdAt,
	metadata,
	provider: "claude",
});

const message = (messageId: string, t: number) =>
	canonicalEvent(
		"message.created",
		"src",
		{ sessionId: "src", messageId, role: "assistant" },
		at(t),
	);

const tool = (messageId: string, partId: string) => ({
	started: (t: number) =>
		canonicalEvent(
			"tool.started",
			"src",
			{
				messageId,
				partId,
				toolName: "Bash",
				callId: partId,
				input: { tool: "Bash", command: partId },
			},
			at(t),
		),
	running: (metadata: Record<string, unknown>, t: number) =>
		canonicalEvent(
			"tool.running",
			"src",
			{ messageId, partId, metadata },
			at(t),
		),
	completed: (result: string, t: number) =>
		canonicalEvent(
			"tool.completed",
			"src",
			{ messageId, partId, result, duration: 1 },
			at(t),
		),
});

const runStarted = (runId: string, t: number) => [
	canonicalEvent(
		"input.admitted",
		"src",
		{
			sessionId: "src",
			inputId: `u-${runId}`,
			delivery: "queue",
			request: { text: "hi", images: [] },
		},
		at(t),
	),
	canonicalEvent(
		"input.sent",
		"src",
		{ sessionId: "src", inputId: `u-${runId}` },
		at(t + 1),
	),
	canonicalEvent(
		"run.requested",
		"src",
		{ runId, inputId: `u-${runId}` },
		at(t + 2, { runId }),
	),
	canonicalEvent(
		"run.started",
		"src",
		{ inputId: `u-${runId}`, requestedRunId: runId },
		at(t + 3, { runId }),
	),
];

const runEnded = (runId: string, t: number) =>
	canonicalEvent(
		"turn.completed",
		"src",
		{ messageId: `m-${runId}` },
		at(t, { runId }),
	);

const fork = (sessionId: string, from: string, t: number) =>
	canonicalEvent(
		"session.created",
		sessionId,
		{
			sessionId,
			title: sessionId,
			provider: "claude",
			forkedFrom: from,
			inheritsHistory: true,
			forkPointMessageId: `m2-src${from === "src" ? "" : `_${from}`}`,
			forkPointTimestamp: 1011,
		},
		at(t),
	);

const early = tool("m-src", "early");
const done = tool("m-src", "done");
const fg = tool("m-src", "fg");
const bg = tool("m2-src", "bg");

const events: readonly CanonicalEvent[] = [
	canonicalEvent(
		"session.created",
		"src",
		{ sessionId: "src", title: "src", provider: "claude" },
		at(1000),
	),
	...runStarted("r0", 1001),
	message("m-src", 1005),
	early.started(1006),
	runEnded("r0", 1007),
	...runStarted("r1", 1008),
	message("m2-src", 1011),
	done.started(1012),
	done.completed("ok", 1013),
	fg.started(1014),
	bg.started(1015),
	bg.running({ backgrounded: true }, 1016),
	bg.completed("launched", 1017),
	fork("f1", "src", 1030),
	fork("f2", "f1", 1040),
	runEnded("r1", 1050),
	bg.running({ outcome: "completed" }, 1060),
];

/** Writes the history through the projection runner and moves f2's background copy off head. */
export const writeHistory = Effect.gen(function* () {
	const store = yield* EventStoreEffectTag;
	const runner = yield* ProjectionRunnerEffectTag;
	const sql = yield* SqlClient.SqlClient;
	yield* runner.recover();
	for (const event of events)
		yield* runner.projectEvent(yield* store.append(event));
	yield* keepOffHead("f2", ["m2-src_f1_f2"]);
	yield* sql`DELETE FROM message_parts WHERE message_id = 'm2-src_f1_f2'`;
});
