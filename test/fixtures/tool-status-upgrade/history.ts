// One store's history for migration 0105 (conduit-test-819ve.3). generate.ts writes it with the
// build before 0105; tool-status-upgrade.test.ts opens that store with the current build and writes
// it again into a fresh one, and the two must store every tool row the same.
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { keepOffHead } from "../../../src/lib/persistence/effect/history-graph.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../src/lib/persistence/events.js";

const at = (
	createdAt: number,
	provider: string,
	metadata: Record<string, unknown> = {},
) => ({ createdAt, metadata, provider });

const created = (sessionId: string, provider: string) =>
	canonicalEvent(
		"session.created",
		sessionId,
		{ sessionId, title: sessionId, provider },
		at(1000, provider),
	);

/** One tool call's events in session `s`. */
const tool = (s: string, partId: string, provider: string) => {
	const messageId = `m-${s}`;
	return {
		started: (t: number) =>
			canonicalEvent(
				"tool.started",
				s,
				{
					messageId,
					partId,
					toolName: "Bash",
					callId: partId,
					input: { tool: "Bash", command: partId },
				},
				at(t, provider),
			),
		running: (metadata: Record<string, unknown>, t: number) =>
			canonicalEvent(
				"tool.running",
				s,
				{ messageId, partId, metadata },
				at(t, provider),
			),
		completed: (result: string | null, t: number, failed = false) =>
			canonicalEvent(
				"tool.completed",
				s,
				{
					messageId,
					partId,
					result,
					duration: 1,
					...(failed && { outcome: "failed" as const }),
				},
				at(t, provider),
			),
	};
};

/** One input admitted, sent, requested and started as `runId`, with its assistant message. */
const runStarted = (s: string, runId: string, t: number) => [
	canonicalEvent(
		"input.admitted",
		s,
		{
			sessionId: s,
			inputId: `u-${runId}`,
			delivery: "queue",
			request: { text: "hi", images: [] },
		},
		at(t, "claude"),
	),
	canonicalEvent(
		"input.sent",
		s,
		{ sessionId: s, inputId: `u-${runId}` },
		at(t + 1, "claude"),
	),
	canonicalEvent(
		"run.requested",
		s,
		{ runId, inputId: `u-${runId}` },
		at(t + 2, "claude", { runId }),
	),
	canonicalEvent(
		"run.started",
		s,
		{ inputId: `u-${runId}`, requestedRunId: runId },
		at(t + 3, "claude", { runId }),
	),
];

const claude = (partId: string) => tool("claude", partId, "claude");
const plain = claude("plain");
const failed = claude("failed");
const byRun = claude("by-run");
const late = claude("late");
const receipt = claude("receipt");
const receiptDone = claude("receipt-done");
const receiptFailed = claude("receipt-failed");
const receiptStopped = claude("receipt-stopped");
const launchFailed = claude("launch-failed");
const codex = (partId: string) => tool("codex", partId, "codex");
const resumed = codex("resumed");
const codexFailed = codex("codex-failed");
const codexOpen = codex("codex-open");
const offHead = tool("off-head", "off-head-done", "claude");
const offHeadReceipt = tool("off-head", "off-head-receipt", "claude");
const offHeadOutcome = tool("off-head", "off-head-outcome", "claude");

const snapshotTool = (id: string, state: Record<string, unknown>) => ({
	id,
	type: "tool",
	tool: "bash",
	callID: id,
	state: { input: { command: id }, ...state },
});

const events: readonly CanonicalEvent[] = [
	created("claude", "claude"),
	created("codex", "codex"),
	created("opencode", "opencode"),
	created("off-head", "claude"),
	...runStarted("claude", "r1", 1001),
	plain.started(1010),
	plain.completed("ok", 1011),
	failed.started(1020),
	failed.completed("boom", 1021, true),
	byRun.started(1030),
	late.started(1031),
	receipt.started(1040),
	receipt.running({ backgrounded: true }, 1041),
	receipt.completed("launched", 1042),
	receiptDone.started(1050),
	receiptDone.running({ backgrounded: true }, 1051),
	receiptDone.completed("launched", 1052),
	receiptDone.running({ outcome: "completed" }, 1058),
	receiptFailed.started(1060),
	receiptFailed.running({ backgrounded: true }, 1061),
	receiptFailed.completed("launched", 1062),
	receiptFailed.running({ outcome: "failed" }, 1068),
	receiptStopped.started(1070),
	receiptStopped.running({ backgrounded: true }, 1071),
	receiptStopped.completed("launched", 1072),
	receiptStopped.running({ outcome: "stopped" }, 1078),
	launchFailed.started(1080),
	launchFailed.running({ backgrounded: true }, 1081),
	launchFailed.completed("no shell", 1082, true),
	canonicalEvent(
		"turn.completed",
		"claude",
		{ messageId: "m-claude" },
		at(1100, "claude", { runId: "r1" }),
	),
	// It finishes after its Run ended it.
	late.completed("late", 1110),
	resumed.started(1200),
	resumed.completed("first pass", 1201),
	resumed.running({ subagentResumed: true }, 1205),
	resumed.completed("second pass", 1209),
	codexFailed.started(1210),
	codexFailed.completed("exit 1", 1211, true),
	codexOpen.started(1220),
	canonicalEvent(
		"message.snapshot",
		"opencode",
		{
			messageId: "m-opencode",
			digest: "d1",
			message: {
				id: "m-opencode",
				sessionID: "opencode",
				role: "assistant",
				time: { created: 1300 },
				parts: [
					snapshotTool("snap-done", {
						status: "completed",
						output: "ok",
						time: { start: 1301, end: 1305 },
					}),
					snapshotTool("snap-failed", {
						status: "error",
						error: "boom",
						time: { start: 1302, end: 1306 },
					}),
					snapshotTool("snap-running", {
						status: "running",
						time: { start: 1303 },
					}),
				],
			},
		},
		at(1310, "opencode"),
	),
	offHead.started(1400),
	offHead.completed("ok", 1401),
	offHeadReceipt.started(1410),
	offHeadReceipt.running({ backgrounded: true }, 1411),
	offHeadReceipt.completed("launched", 1412),
	offHeadOutcome.started(1420),
	offHeadOutcome.running({ backgrounded: true }, 1421),
	offHeadOutcome.completed("launched", 1422),
	offHeadOutcome.running({ outcome: "failed" }, 1428),
];

/** Writes the history through the projection runner and moves one session's message off head. */
export const writeHistory = Effect.gen(function* () {
	const store = yield* EventStoreEffectTag;
	const runner = yield* ProjectionRunnerEffectTag;
	const sql = yield* SqlClient.SqlClient;
	yield* runner.recover();
	for (const event of events)
		yield* runner.projectEvent(yield* store.append(event));
	yield* keepOffHead("off-head", ["m-off-head"]);
	yield* sql`DELETE FROM message_parts WHERE message_id = 'm-off-head'`;
});
