// The silence deadline (D64) end to end over real SQLite: main's write folds each event through the
// arm, the daemon's one scheduler fires the ledger's alarm on the TestClock, and the arm posts the
// notice. How it could fail:
// 1. a run silent for 2 minutes gets no notice, two, or a notice in other words;
// 2. streamed text or Claude's heartbeat does not hold the notice off, or holds it off forever;
// 3. it fires while a permission waits, or counts the wait as silence after the answer;
// 4. a restart loses the deadline, or posts a stale notice after a long sleep instead of counting afresh;
// 5. activity writes the ledger (the event log owns when activity happened);
// 6. a continuation's silence reads as the model's.
// Each run writes its notices and fires to test-results/5dwwx-1-run-ledger-silence.json.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Clock, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { afterAll, expect } from "vitest";
import type { CanonicalEvent } from "../../../src/lib/contracts/stored-event.js";
import { makeRunLedgerSchedulerLive } from "../../../src/lib/domain/persistence/Services/run-ledger-scheduler.js";
import {
	type CommitAndSignal,
	makeCommitAndSignal,
} from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../src/lib/persistence/effect/event-store-effect.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { makeSessionCreatedEvent } from "../../helpers/persistence-factories.js";

const MODEL =
	"No response for 2 minutes. The model may be unavailable or your usage quota may be used up. Stop this turn to try a different model.";
const CONTINUATION = "The continuation got no response. Stop it to try again.";
const MINUTE = 60_000;
const artifact: { held?: unknown; restart?: unknown } = {};

afterAll(() => {
	mkdirSync("test-results", { recursive: true });
	writeFileSync(
		"test-results/5dwwx-1-run-ledger-silence.json",
		`${JSON.stringify(artifact, null, 2)}\n`,
	);
});

/** One store over the file with the daemon's scheduler running until the body ends (a restart's unit). */
const open = <A, E>(
	file: string,
	body: (
		commit: CommitAndSignal,
		started: Effect.Effect<void>,
	) => Effect.Effect<A, E, PersistenceEffectContext>,
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			const started = commit.committed();
			yield* Layer.build(
				makeRunLedgerSchedulerLive(Effect.succeed(["test-project"])).pipe(
					Layer.provide(
						Layer.effect(
							UnboundEventStoreEffectTag,
							makeUnboundEventStoreEffect,
						),
					),
				),
			);
			return yield* body(commit, started);
		}),
	).pipe(Effect.provide(makePersistenceEffectLayer(file, "test-project")));

const inTempDir = <A, E, R>(body: (file: string) => Effect.Effect<A, E, R>) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-silence-"))),
		(dir) => body(join(dir, "events.db")),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

/** An input sent and its Run launched at `base + 3` (run.requested); the arm decides at each event's createdAt. */
const running = (
	sessionId: string,
	base: number,
	provider: "opencode" | "claude" = "opencode",
	continuation = false,
): CanonicalEvent[] => {
	const runId = `run-${sessionId}`;
	const inputId = `in-${sessionId}`;
	return [
		makeSessionCreatedEvent(sessionId, { provider, createdAt: base }),
		canonicalEvent(
			"input.admitted",
			sessionId,
			{
				sessionId,
				inputId,
				delivery: "queue",
				request: { text: "hi", images: [] },
				...(continuation ? { continuation: true as const } : {}),
			},
			{ createdAt: base + 1 },
		),
		canonicalEvent(
			"input.sent",
			sessionId,
			{ sessionId, inputId },
			{ createdAt: base + 2 },
		),
		canonicalEvent(
			"run.requested",
			sessionId,
			{ runId, inputId },
			{ createdAt: base + 3, metadata: { runId } },
		),
		canonicalEvent(
			"run.started",
			sessionId,
			{ inputId, requestedRunId: runId },
			{ createdAt: base + 4, metadata: { runId }, provider },
		),
	];
};

const observed = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return {
		notices: yield* sql<{
			session: string;
			at: number;
			text: string;
		}>`SELECT m.session_id AS session, p.created_at AS at, p.text FROM message_parts p
			JOIN messages m ON m.id = p.message_id
			WHERE m.id LIKE 'silence-%' ORDER BY p.created_at, m.session_id`,
		fires: yield* sql<{
			session: string;
			at: number;
		}>`SELECT session_id AS session, created_at AS at FROM events
			WHERE type = 'evidence.alarm_fired' ORDER BY sequence`,
		// 5: an activity event that folded an entry would show here.
		activityEntries: yield* sql<{
			type: string;
		}>`SELECT e.type FROM run_ledger_entries r JOIN events e ON e.sequence = r.event_sequence
			WHERE e.type IN ('message.created', 'text.delta', 'provider.alive')`,
	};
});

/**
 * Runs the scheduler and `script` on the TestClock to `until`. Each step is the earlier of the next
 * scripted commit and the earliest alarm, and a fire is awaited as its own commit.
 */
const play = (
	commit: CommitAndSignal,
	script: readonly (readonly [number, readonly CanonicalEvent[]])[],
	until: number,
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const queue = [...script].sort(([a], [b]) => a - b);
		let now = yield* Clock.currentTimeMillis;
		for (;;) {
			const [row] = yield* sql<{
				at: number | null;
			}>`SELECT MIN(alarm_at) AS at FROM run_ledger_sessions`;
			const alarm = row?.at ?? Number.POSITIVE_INFINITY;
			const scripted = queue[0];
			const next = scripted?.[0] ?? Number.POSITIVE_INFINITY;
			if (Math.min(alarm, next) > until) break;
			if (alarm <= next) {
				// An alarm at or before now is one the scheduler left unfired.
				expect(alarm).toBeGreaterThan(now);
				const fired = commit.committed();
				yield* TestClock.adjust(alarm - now);
				yield* fired;
				now = alarm;
			} else if (scripted) {
				queue.shift();
				yield* TestClock.adjust(next - now);
				yield* commit(scripted[1]);
				now = next;
			}
		}
		yield* TestClock.adjust(until - now);
	});

describe("Run Ledger silence deadline (D64)", () => {
	it.effect(
		"notices 2 minutes of silence once, held off by output and Claude's heartbeat, paused while a permission waits",
		() =>
			inTempDir((file) =>
				open(file, (commit) =>
					Effect.gen(function* () {
						const heartbeats = Array.from({ length: 10 }, (_, i) => {
							const at = 4000 + (i + 1) * 30_000;
							return [
								at,
								[
									canonicalEvent(
										"provider.alive",
										"heartbeat",
										{},
										{ createdAt: at, provider: "claude" },
									),
								],
							] as const;
						});
						yield* play(
							commit,
							[
								[1000, running("silent", 1000)],
								[2000, running("streaming", 2000)],
								[3000, running("asked", 3000)],
								[4000, running("heartbeat", 4000, "claude")],
								// 6: the Run's input was admitted as a usage-limit continuation.
								[5000, running("continuation", 5000, "opencode", true)],
								[
									2000 + MINUTE,
									[
										canonicalEvent(
											"message.created",
											"streaming",
											{
												messageId: "a1",
												sessionId: "streaming",
												role: "assistant",
											},
											{ createdAt: 2000 + MINUTE },
										),
										canonicalEvent(
											"text.delta",
											"streaming",
											{ messageId: "a1", partId: "p1", text: "Working" },
											{ createdAt: 2000 + MINUTE },
										),
										// 2: OpenCode's backfill appends an older message after the live text.
										canonicalEvent(
											"message.snapshot",
											"streaming",
											{
												messageId: "u0",
												digest: "backfill",
												message: {
													id: "u0",
													sessionID: "streaming",
													role: "user",
													time: { created: 2001 },
													parts: [],
												},
											},
											{ createdAt: 2001 },
										),
									],
								],
								[
									3000 + MINUTE,
									[
										// An OpenCode prompt belongs to the process its session reported last.
										canonicalEvent(
											"evidence.process_started",
											"asked",
											{
												runnerId: "rn-asked",
												label: "rn-asked:1",
												reattached: false,
											},
											{ createdAt: 3000 + MINUTE },
										),
										canonicalEvent(
											"permission.asked",
											"asked",
											{
												id: "perm-1",
												sessionId: "asked",
												toolName: "bash",
												input: { command: "ls" },
											},
											{ createdAt: 3000 + MINUTE },
										),
									],
								],
								[
									3000 + 10 * MINUTE,
									[
										canonicalEvent(
											"permission.resolved",
											"asked",
											{ id: "perm-1", decision: "once" },
											{ createdAt: 3000 + 10 * MINUTE },
										),
									],
								],
								...heartbeats,
							],
							40 * MINUTE,
						);
						return yield* observed;
					}),
				),
			).pipe(
				Effect.tap((result) =>
					Effect.sync(() => {
						artifact.held = result;
						const of = (session: string) =>
							result.notices
								.filter((notice) => notice.session === session)
								.map(({ at, text }) => ({ at, text }));
						// 1: launch + 2 minutes, then nothing at the dormant check 30 minutes on.
						expect(of("silent")).toEqual([
							{ at: 1003 + 2 * MINUTE, text: MODEL },
						]);
						expect(
							result.fires
								.filter((fire) => fire.session === "silent")
								.map((fire) => fire.at),
						).toEqual([1003 + 2 * MINUTE, 1003 + 32 * MINUTE]);
						// 2: 2 minutes from the last text, and from Claude's last heartbeat.
						expect(of("streaming")).toEqual([
							{ at: 2000 + 3 * MINUTE, text: MODEL },
						]);
						expect(of("heartbeat")).toEqual([
							{ at: 4000 + 300_000 + 2 * MINUTE, text: MODEL },
						]);
						// 3: no notice through 9 minutes of waiting, then 2 minutes after the answer.
						expect(of("asked")).toEqual([
							{ at: 3000 + 12 * MINUTE, text: MODEL },
						]);
						expect(of("continuation")).toEqual([
							{ at: 5003 + 2 * MINUTE, text: CONTINUATION },
						]);
						expect(result.activityEntries).toEqual([]);
					}),
				),
			),
	);

	it.effect(
		"keeps the deadline across a restart, fires one passed within a minute at once, and counts afresh after a longer sleep",
		() =>
			inTempDir((file) =>
				Effect.gen(function* () {
					// Deadlines: stale at 121003, late at 170003, kept at 270003.
					yield* open(file, (commit) =>
						commit([
							...running("stale", 1000),
							...running("late", 50_000),
							...running("kept", 150_000),
						]),
					);
					// The daemon is down until 200000: late is 30 s past due, stale 79 s.
					yield* TestClock.adjust(200_000);
					return yield* open(file, (commit, started) =>
						Effect.gen(function* () {
							yield* started;
							const restarted = yield* observed;
							yield* play(commit, [], 7 * MINUTE);
							return { restarted, after: yield* observed };
						}),
					);
				}),
			).pipe(
				Effect.tap((result) =>
					Effect.sync(() => {
						artifact.restart = result;
						// 4: the scheduler's first write fires both passed deadlines; only late's notices.
						expect(result.restarted.notices).toEqual([
							{ session: "late", at: 200_000, text: MODEL },
						]);
						expect(result.after.notices).toEqual([
							{ session: "late", at: 200_000, text: MODEL },
							{ session: "kept", at: 270_003, text: MODEL },
							{ session: "stale", at: 200_000 + 2 * MINUTE, text: MODEL },
						]);
					}),
				),
			),
	);
});
