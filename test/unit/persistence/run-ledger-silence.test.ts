// The silence deadline (D64) end to end over real SQLite: main's write folds each event through the
// arm, the daemon's one scheduler fires the ledger's alarm on the TestClock, and the arm posts the
// notice. How it could fail:
// 1. a run silent for 2 minutes gets no notice, two, or a notice in other words;
// 2. streamed text or Claude's heartbeat does not hold the notice off, or holds it off forever;
// 3. it fires while a permission waits, or counts the wait as silence after the answer;
// 4. a restart loses the deadline, or posts a stale notice after a long sleep instead of counting afresh;
// 5. activity writes the ledger (the event log owns when activity happened);
// 6. a continuation's silence reads as the model's.
// Open tools (5dwwx.4):
// 7. an open tool lets the model's 2 minutes post, or is noticed before 30 minutes without progress;
// 8. a busy parallel tool hides a quiet one, or the quiet one is noticed twice in one stretch;
// 9. a resumed tool that hangs again is not noticed again, or the model's 2 minutes do not count
//    from the last tool's close;
// 10. the notice does not name the tool, or its words ignore whether the provider streams output;
// 11. a backgrounded tool holds off the model's 2 minutes or is noticed as hung.
// Subagents (5dwwx.5), in each provider's stored shape:
// 12. a working subagent lets its parent's 2 minutes post, or a side thread's activity holds them off;
// 13. a subagent's progress does not hold off its Task row's 30 minutes, or its heartbeats (Claude's
//     pings on the Task row, provider.alive) hide a stuck subagent;
// 14. a busy subagent hides a quiet tool beside its Task;
// 15. with parent and subagent both silent, the rules do not apply as usual.
// Every provider's asks (5dwwx.46):
// 16. a Codex permission does not pause the deadline, or its answer does not end the pause;
// 17. a Codex async question, which no process waits on, pauses it.
// Withdrawal (5dwwx.32.2):
// 18. activity after a model notice leaves it shown, or a replay from scratch withdraws differently;
// 19. a Stop, or activity after the Run ended, withdraws the notice;
// 20. a second model notice leaves the first shown;
// 21. a notice the ledger never tracked (written before this change) is withdrawn;
// 22. activity with no notice outstanding writes the ledger.
// Tool notices (5dwwx.32.3):
// 23. a tool's own output or end leaves its notice shown;
// 24. a parallel tool's output, a ping or provider.alive withdraws it;
// 25. a Task row's own tool.running (Claude's ping) withdraws it, or its subagent's progress does not;
// 26. a replay from scratch withdraws differently.
// Nested subagents (5dwwx.32.1), in Claude's stored shape (a grandchild's session row names the root):
// 27. Claude's pings on a nested Task row hold off its grandparent's Task notice, or withdraw it;
// 28. a working grandchild under a quiet subagent lets its grandparent's Task notice post;
// 29. a grandchild resuming after its grandparent's Task notice leaves it shown (5dwwx.32.8);
// 30. 29's misses hold when the subagent opened its Task before its own Task named it (5dwwx.32.10).
// Each run writes its notices and fires to test-results/5dwwx-1-run-ledger-silence.json, the open
// tools' to test-results/5dwwx-4-run-ledger-tool-silence.json and the subagents' to
// test-results/5dwwx-5-run-ledger-subagent-silence.json, and the withdrawals' to
// test-results/5dwwx-32-2-run-ledger-silence-withdrawn.json, and the tool notices' to
// test-results/5dwwx-32-3-run-ledger-tool-notice-withdrawn.json, and the nested subagents' to
// test-results/5dwwx-32-1-run-ledger-nested-subagent-silence.json.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Clock, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { afterAll, expect } from "vitest";
import {
	type CanonicalEvent,
	CanonicalEvents,
} from "../../../src/lib/contracts/stored-event.js";
import { makeRunLedgerSchedulerLive } from "../../../src/lib/domain/persistence/Services/run-ledger-scheduler.js";
import {
	type CommitAndSignal,
	makeCommitAndSignal,
} from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	EventStoreEffectTag,
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../src/lib/persistence/effect/event-store-effect.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { makeSessionCreatedEvent } from "../../helpers/persistence-factories.js";

const MODEL =
	"No response for 2 minutes. The model may be unavailable or your usage quota may be used up. Stop this turn to try a different model.";
const CONTINUATION = "The continuation got no response. Stop it to try again.";
const MINUTE = 60_000;
const artifact: { held?: unknown; codex?: unknown; restart?: unknown } = {};
let toolArtifact: unknown;
let subagentArtifact: unknown;
let withdrawnArtifact: unknown;
let toolWithdrawnArtifact: unknown;
let nestedArtifact: unknown;

afterAll(() => {
	mkdirSync("test-results", { recursive: true });
	writeFileSync(
		"test-results/5dwwx-1-run-ledger-silence.json",
		`${JSON.stringify(artifact, null, 2)}\n`,
	);
	writeFileSync(
		"test-results/5dwwx-4-run-ledger-tool-silence.json",
		`${JSON.stringify(toolArtifact, null, 2)}\n`,
	);
	writeFileSync(
		"test-results/5dwwx-5-run-ledger-subagent-silence.json",
		`${JSON.stringify(subagentArtifact, null, 2)}\n`,
	);
	writeFileSync(
		"test-results/5dwwx-32-2-run-ledger-silence-withdrawn.json",
		`${JSON.stringify(withdrawnArtifact, null, 2)}\n`,
	);
	writeFileSync(
		"test-results/5dwwx-32-3-run-ledger-tool-notice-withdrawn.json",
		`${JSON.stringify(toolWithdrawnArtifact, null, 2)}\n`,
	);
	writeFileSync(
		"test-results/5dwwx-32-1-run-ledger-nested-subagent-silence.json",
		`${JSON.stringify(nestedArtifact, null, 2)}\n`,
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
	provider: "opencode" | "claude" | "codex" | "cursor" = "opencode",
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

/** Bash call `name`'s event in `sessionId`, scripted at `at`; each call has its own message. */
const bash = (
	sessionId: string,
	name: string,
	at: number,
	step: "started" | "output" | "backgrounded" | "completed",
): readonly [number, readonly CanonicalEvent[]] => {
	const partId = `${sessionId}-${name}`;
	const messageId = `m-${partId}`;
	const ids = { messageId, partId };
	const event = {
		started: canonicalEvent(
			"tool.started",
			sessionId,
			{
				...ids,
				toolName: "Bash",
				callId: partId,
				input: { tool: "Bash", command: "make" },
			},
			{ createdAt: at },
		),
		output: canonicalEvent(
			"tool.running",
			sessionId,
			{ ...ids, metadata: { output: "building" } },
			{ createdAt: at },
		),
		backgrounded: canonicalEvent(
			"tool.running",
			sessionId,
			{ ...ids, metadata: { backgrounded: true } },
			{ createdAt: at },
		),
		completed: canonicalEvent(
			"tool.completed",
			sessionId,
			{ ...ids, result: "ok" },
			{ createdAt: at },
		),
	}[step];
	return [
		at,
		step === "started"
			? [
					canonicalEvent(
						"message.created",
						sessionId,
						{ messageId, sessionId, role: "assistant" },
						{ createdAt: at },
					),
					event,
				]
			: [event],
	];
};

/** Subagent session `childId`, its session row naming `parentId`; a side thread when `sideThread`. */
const subagent = (
	parentId: string,
	childId: string,
	at: number,
	sideThread = false,
): readonly [number, readonly CanonicalEvent[]] => [
	at,
	[
		canonicalEvent(
			"session.created",
			childId,
			{
				sessionId: childId,
				title: "Explore",
				provider: "opencode",
				parentId,
				...(sideThread ? { sideThread: true } : {}),
			},
			{ createdAt: at },
		),
	],
];

/** A line of text in `sessionId` at `at`, in a message of its own. */
const said = (
	sessionId: string,
	at: number,
): readonly [number, readonly CanonicalEvent[]] => {
	const messageId = `m-${sessionId}-${at}`;
	return [
		at,
		[
			canonicalEvent(
				"message.created",
				sessionId,
				{ messageId, sessionId, role: "assistant" },
				{ createdAt: at },
			),
			canonicalEvent(
				"text.delta",
				sessionId,
				{ messageId, partId: `${messageId}-text`, text: "Looking" },
				{ createdAt: at },
			),
		],
	];
};

/**
 * `sessionId`'s Task row for subagent `childId`, opened at `at` with the child's session and linked
 * under the provider's metadata key (OpenCode's is `sessionId`), or only opened, or only linked
 * (`named`); or Claude's ping on it for the subagent's running tool. Claude parents a nested
 * subagent's session to the root (`parentId`).
 */
const task = (
	sessionId: string,
	childId: string,
	at: number,
	step: "opened" | "named" | "linked" | "pinged",
	key: "childSessionId" | "sessionId" = "childSessionId",
	parentId = sessionId,
): readonly [number, readonly CanonicalEvent[]] => {
	const partId = `${sessionId}-task`;
	const messageId = `m-${partId}`;
	const running = (metadata: Record<string, unknown>) =>
		canonicalEvent(
			"tool.running",
			sessionId,
			{ messageId, partId, metadata },
			{ createdAt: at },
		);
	if (step === "pinged")
		return [
			at,
			[
				running({
					activeToolUseId: `${childId}-grep`,
					activeToolName: "Grep",
					elapsedTimeSeconds: 5,
				}),
			],
		];
	const named = running({ [key]: childId });
	if (step === "named") return [at, [named]];
	return [
		at,
		[
			canonicalEvent(
				"message.created",
				sessionId,
				{ messageId, sessionId, role: "assistant" },
				{ createdAt: at },
			),
			canonicalEvent(
				"tool.started",
				sessionId,
				{
					messageId,
					partId,
					toolName: "Task",
					callId: partId,
					input: { tool: "Task", description: "Explore", prompt: "Look" },
				},
				{ createdAt: at },
			),
			...subagent(parentId, childId, at)[1],
			...(step === "linked" ? [named] : []),
		],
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
									3000 + 5 * MINUTE,
									[
										canonicalEvent(
											"permission.resolved",
											"asked",
											{ id: "perm-1", decision: "once" },
											{ createdAt: 3000 + 5 * MINUTE },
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
						// 3: no notice through 4 minutes of waiting (under the permission's 5-minute timeout), then 2
						// minutes after the answer.
						expect(of("asked")).toEqual([
							{ at: 3000 + 7 * MINUTE, text: MODEL },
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
		"pauses for a Codex permission until its answer, and never for a Codex async question",
		() =>
			inTempDir((file) =>
				open(file, (commit) =>
					Effect.gen(function* () {
						// A runner's prompt names its runner (project-event-sink.ts recordInteraction).
						const started = (sessionId: string, at: number) =>
							canonicalEvent(
								"evidence.process_started",
								sessionId,
								{
									runnerId: `rn-${sessionId}`,
									label: `rn-${sessionId}:1`,
									reattached: false,
								},
								{ createdAt: at, provider: "codex" },
							);
						yield* play(
							commit,
							[
								[1000, running("codex-asked", 1000, "codex")],
								[2000, running("codex-async", 2000, "codex")],
								[
									1000 + MINUTE,
									[
										started("codex-asked", 1000 + MINUTE),
										canonicalEvent(
											"permission.asked",
											"codex-asked",
											{
												id: "perm-codex",
												providerProcessId: "rn-codex-asked",
												sessionId: "codex-asked",
												toolName: "bash",
												input: { command: "make" },
											},
											{ createdAt: 1000 + MINUTE, provider: "codex" },
										),
									],
								],
								[
									2000 + MINUTE,
									[
										started("codex-async", 2000 + MINUTE),
										canonicalEvent(
											"question.asked",
											"codex-async",
											{
												id: "q-async",
												providerProcessId: "rn-codex-async",
												sessionId: "codex-async",
												delivery: "async",
												questions: [
													{
														question: "Which branch?",
														header: "Branch",
														options: [],
													},
												],
											},
											{ createdAt: 2000 + MINUTE, provider: "codex" },
										),
									],
								],
								[
									1000 + 5 * MINUTE,
									[
										canonicalEvent(
											"permission.resolved",
											"codex-asked",
											{
												id: "perm-codex",
												providerProcessId: "rn-codex-asked",
												decision: "once",
											},
											{ createdAt: 1000 + 5 * MINUTE, provider: "codex" },
										),
									],
								],
							],
							20 * MINUTE,
						);
						return yield* observed;
					}),
				),
			).pipe(
				Effect.tap((result) =>
					Effect.sync(() => {
						artifact.codex = result;
						const of = (session: string) =>
							result.notices
								.filter((notice) => notice.session === session)
								.map(({ at, text }) => ({ at, text }));
						// 16: no notice through 4 minutes of waiting, then 2 minutes after the answer.
						expect(of("codex-asked")).toEqual([
							{ at: 1000 + 7 * MINUTE, text: MODEL },
						]);
						// 17: launch + 2 minutes, as if no question were open.
						expect(of("codex-async")).toEqual([
							{ at: 2003 + 2 * MINUTE, text: MODEL },
						]);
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

	// Each session launches at base + 3 and opens its first tool a minute later, at T(base).
	const T = (base: number) => base + MINUTE;
	it.effect(
		"notices each open tool after 30 minutes without progress, in its provider's words, and the model 2 minutes after the last closes",
		() =>
			inTempDir((file) =>
				open(file, (commit) =>
					Effect.gen(function* () {
						yield* play(
							commit,
							[
								[1000, running("codex", 1000, "codex")],
								bash("codex", "make", T(1000), "started"),
								bash("codex", "make", T(1000) + 4 * MINUTE, "output"),
								[2000, running("claude", 2000, "claude")],
								bash("claude", "make", T(2000), "started"),
								[3000, running("parallel", 3000)],
								bash("parallel", "quiet", T(3000), "started"),
								bash("parallel", "busy", T(3000) + 1, "started"),
								...[10, 20, 30, 40].map((m) =>
									bash("parallel", "busy", T(3000) + m * MINUTE, "output"),
								),
								bash("parallel", "quiet", T(3000) + 45 * MINUTE, "completed"),
								bash("parallel", "busy", T(3000) + 50 * MINUTE, "completed"),
								[4000, running("resumed", 4000, "codex")],
								bash("resumed", "make", T(4000), "started"),
								bash("resumed", "make", T(4000) + 35 * MINUTE, "output"),
								[5000, running("background", 5000, "claude")],
								bash("background", "server", T(5000), "started"),
								bash("background", "server", T(5000) + 1, "backgrounded"),
							],
							100 * MINUTE,
						);
						return yield* observed;
					}),
				),
			).pipe(
				Effect.tap((result) =>
					Effect.sync(() => {
						toolArtifact = result;
						const of = (session: string) =>
							result.notices
								.filter((notice) => notice.session === session)
								.map(({ at, text }) => ({ at, text }));
						// 7, 10: Codex streams output, so its notice says how long the tool has been quiet.
						expect(of("codex")).toEqual([
							{
								at: T(1000) + 34 * MINUTE,
								text: "Bash has run 34m with no output for 30m",
							},
						]);
						// 10: Claude shares no output while a tool runs; the notice says so.
						expect(of("claude")).toEqual([
							{
								at: T(2000) + 30 * MINUTE,
								text: "Bash has been running 30m. Claude doesn't share output while it runs",
							},
						]);
						// 8, 9: only the quiet tool, once; the model 2 minutes after the last tool closed.
						expect(of("parallel")).toEqual([
							{
								at: T(3000) + 30 * MINUTE,
								text: "Bash has run 30m with no output for 30m",
							},
							{ at: T(3000) + 52 * MINUTE, text: MODEL },
						]);
						// 9: noticed again when it hangs again after resuming.
						expect(of("resumed")).toEqual([
							{
								at: T(4000) + 30 * MINUTE,
								text: "Bash has run 30m with no output for 30m",
							},
							{
								at: T(4000) + 65 * MINUTE,
								text: "Bash has run 65m with no output for 30m",
							},
						]);
						// 11: a backgrounded tool is not the Run's wait.
						expect(of("background")).toEqual([
							{ at: T(5000) + 1 + 2 * MINUTE, text: MODEL },
						]);
					}),
				),
			),
	);

	// Per provider: `<p>-wait`'s subagent works 5 minutes with no row open in the parent (Codex's
	// wait item is not stored); `<p>-task`'s works 40 minutes under its Task row, then goes quiet.
	const subagents = [
		{ provider: "claude", key: "childSessionId", base: 1000 },
		{ provider: "codex", key: "childSessionId", base: 2000 },
		{ provider: "cursor", key: "childSessionId", base: 3000 },
		{ provider: "opencode", key: "sessionId", base: 4000 },
	] as const;
	const busy = (base: number) => T(base + 10_000);
	it.effect(
		"counts a subagent's activity for its parent and its progress for its Task row, never its pings",
		() =>
			inTempDir((file) =>
				open(file, (commit) =>
					Effect.gen(function* () {
						yield* play(
							commit,
							[
								...subagents.flatMap(({ provider, key, base }) => {
									const wait = `${provider}-wait`;
									const parent = `${provider}-task`;
									const child = `${parent}-child`;
									const at = busy(base);
									return [
										[base, running(wait, base, provider)] as const,
										subagent(wait, `${wait}-child`, base + 5),
										...[1, 2, 3, 4, 5].map((m) =>
											said(`${wait}-child`, base + m * MINUTE),
										),
										[
											base + 10_000,
											running(parent, base + 10_000, provider),
										] as const,
										task(parent, child, at, "linked", key),
										...[5, 10, 15, 20, 25, 30, 35].map((m) =>
											said(child, at + m * MINUTE),
										),
										bash(child, "grep", at + 38 * MINUTE, "started"),
										bash(child, "grep", at + 40 * MINUTE, "completed"),
									];
								}),
								// 13: Claude pings the Task row while the subagent's tool runs, and the
								// subagent's unseen work is stored as provider.alive; neither is progress.
								...Array.from({ length: 39 }, (_, i) =>
									task(
										"claude-task",
										"claude-task-child",
										busy(1000) + (i + 1) * 2 * MINUTE,
										"pinged",
									),
								),
								...Array.from({ length: 19 }, (_, i) => {
									const at = busy(1000) + (41 + i * 2) * MINUTE;
									return [
										at,
										[
											canonicalEvent(
												"provider.alive",
												"claude-task-child",
												{},
												{ createdAt: at, provider: "claude" },
											),
										],
									] as const;
								}),
								// 14: a quiet tool beside OpenCode's busy subagent.
								bash("opencode-task", "make", busy(4000), "started"),
								// 12: a side thread is not a subagent.
								[5000, running("side", 5000)] as const,
								subagent("side", "side-thread", 5005, true),
								...[1, 2, 3, 4, 5].map((m) =>
									said("side-thread", 5000 + m * MINUTE),
								),
							],
							100 * MINUTE,
						);
						return yield* observed;
					}),
				),
			).pipe(
				Effect.tap((result) =>
					Effect.sync(() => {
						subagentArtifact = result;
						const of = (session: string) =>
							result.notices
								.filter((notice) => notice.session === session)
								.map(({ at, text }) => ({ at, text }));
						for (const { provider, base } of subagents) {
							// 12, 15: 2 minutes after the subagent's last line, not the parent's launch.
							expect(of(`${provider}-wait`)).toEqual([
								{ at: base + 7 * MINUTE, text: MODEL },
							]);
							expect(of(`${provider}-wait-child`)).toEqual([]);
							expect(of(`${provider}-task-child`)).toEqual([]);
						}
						// 13, 15: 30 minutes after the subagent's last progress, its tool's end.
						expect(of("claude-task")).toEqual([
							{
								at: busy(1000) + 70 * MINUTE,
								text: "Task has been running 70m. Claude doesn't share output while it runs",
							},
						]);
						for (const { provider, base } of subagents.slice(1, 3))
							expect(of(`${provider}-task`)).toEqual([
								{
									at: busy(base) + 70 * MINUTE,
									text: "Task has run 70m with no output for 30m",
								},
							]);
						// 14: the quiet tool on time, the Task once its subagent goes quiet.
						expect(of("opencode-task")).toEqual([
							{
								at: busy(4000) + 30 * MINUTE,
								text: "Bash has run 30m with no output for 30m",
							},
							{
								at: busy(4000) + 70 * MINUTE,
								text: "Task has run 70m with no output for 30m",
							},
						]);
						expect(of("side")).toEqual([
							{ at: 5003 + 2 * MINUTE, text: MODEL },
						]);
					}),
				),
			),
	);
	it.effect(
		"withdraws a model notice at its Run's next activity or next notice, keeps it through Stop, and replays the same",
		() =>
			inTempDir((file) =>
				Effect.gen(function* () {
					const rows = Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						return {
							notices: yield* sql<{
								id: string;
								session: string;
								at: number;
								by: string | null;
								byAt: number | null;
							}>`SELECT m.id, m.session_id AS session, m.created_at AS at, e.type AS by,
									e.created_at AS byAt
								FROM messages m LEFT JOIN events e ON e.sequence = m.withdrawn_sequence
								WHERE m.id LIKE 'silence-%' ORDER BY m.created_at, m.session_id`,
							activityEntries: (yield* observed).activityEntries,
						};
					});
					const stoppedRun = { runId: "run-stopped" };
					const { rows: live, events } = yield* open(file, (commit) =>
						Effect.gen(function* () {
							const script = [
								[1000, running("resumed", 1000)],
								said("resumed", 1003 + 3 * MINUTE),
								[2000, running("alive", 2000, "claude")],
								[
									2003 + 3 * MINUTE,
									[
										canonicalEvent(
											"provider.alive",
											"alive",
											{},
											{ createdAt: 2003 + 3 * MINUTE, provider: "claude" },
										),
									],
								],
								[3000, running("stopped", 3000, "claude")],
								[
									3003 + 3 * MINUTE,
									[
										canonicalEvent(
											"turn.interrupted",
											"stopped",
											{ messageId: "m-stopped" },
											{
												createdAt: 3003 + 3 * MINUTE,
												metadata: stoppedRun,
												provider: "claude",
											},
										),
									],
								],
								said("stopped", 3003 + 4 * MINUTE),
								[4000, running("stacked", 4000)],
								[
									4003 + 3 * MINUTE,
									[
										canonicalEvent(
											"evidence.process_started",
											"stacked",
											{
												runnerId: "rn-stacked",
												label: "rn-stacked:1",
												reattached: false,
											},
											{ createdAt: 4003 + 3 * MINUTE },
										),
										canonicalEvent(
											"permission.asked",
											"stacked",
											{
												id: "perm-stacked",
												sessionId: "stacked",
												toolName: "bash",
												input: { command: "ls" },
											},
											{ createdAt: 4003 + 3 * MINUTE },
										),
									],
								],
								[
									4000 + 7 * MINUTE,
									[
										canonicalEvent(
											"permission.resolved",
											"stacked",
											{ id: "perm-stacked", decision: "once" },
											{ createdAt: 4000 + 7 * MINUTE },
										),
									],
								],
							] as const;
							yield* play(commit, script, 2.5 * MINUTE);
							// 21: a notice posted before the ledger tracked its notices.
							const sql = yield* SqlClient.SqlClient;
							yield* sql`INSERT INTO messages
								(id, session_id, role, text, is_streaming, created_at, updated_at, version, ordinal, kind)
								VALUES ('silence-legacy', 'resumed', 'assistant', '', 0, ${2.5 * MINUTE},
									${2.5 * MINUTE}, 0, 100, 'notice')`;
							yield* play(
								commit,
								script.filter(([at]) => at > 2.5 * MINUTE),
								15 * MINUTE,
							);
							return {
								rows: yield* rows,
								events: yield* (yield* EventStoreEffectTag).readFromSequence(0),
							};
						}),
					);
					// 18: the same events appended and replayed from scratch on a second file.
					const replayed = yield* Effect.gen(function* () {
						const store = yield* EventStoreEffectTag;
						yield* store.appendBatch(
							events.filter(
								(event): event is (typeof events)[number] & CanonicalEvent =>
									CanonicalEvents[event.type].status === "live",
							),
						);
						yield* (yield* ProjectionRunnerEffectTag).recover();
						return yield* rows;
					}).pipe(
						Effect.provide(
							makePersistenceEffectLayer(`${file}.replay`, "test-project"),
						),
					);
					return { live, replayed };
				}),
			).pipe(
				Effect.tap(({ live, replayed }) =>
					Effect.sync(() => {
						withdrawnArtifact = live;
						expect(
							live.notices.map(({ id: _id, ...notice }) => notice),
						).toEqual([
							// 18: the Run's next activity, by the fold of message.created and of a heartbeat.
							{
								session: "resumed",
								at: 1003 + 2 * MINUTE,
								by: "message.created",
								byAt: 1003 + 3 * MINUTE,
							},
							{
								session: "alive",
								at: 2003 + 2 * MINUTE,
								by: "provider.alive",
								byAt: 2003 + 3 * MINUTE,
							},
							// 19: Stop keeps the notice; activity after the Run ended does not withdraw it.
							{
								session: "stopped",
								at: 3003 + 2 * MINUTE,
								by: null,
								byAt: null,
							},
							// 20: the second notice's alarm withdraws the first.
							{
								session: "stacked",
								at: 4003 + 2 * MINUTE,
								by: "evidence.alarm_fired",
								byAt: 4000 + 9 * MINUTE,
							},
							// 21: untouched by the activity that withdrew the tracked notice.
							{ session: "resumed", at: 2.5 * MINUTE, by: null, byAt: null },
							{
								session: "stacked",
								at: 4000 + 9 * MINUTE,
								by: null,
								byAt: null,
							},
						]);
						// 22: only the two withdrawing activity events wrote the ledger.
						expect(live.activityEntries.map(({ type }) => type).sort()).toEqual(
							["message.created", "provider.alive"],
						);
						expect(replayed.notices).toEqual(
							live.notices.filter(({ id }) => id !== "silence-legacy"),
						);
						expect(replayed.activityEntries).toEqual(live.activityEntries);
					}),
				),
			),
	);
	it.effect(
		"withdraws a tool notice by its own tool's output or end, or a Task's by its subagent's progress, never by other activity, and replays the same",
		() =>
			inTempDir((file) =>
				Effect.gen(function* () {
					const rows = Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						return {
							notices: yield* sql<{
								id: string;
								session: string;
								at: number;
								by: string | null;
								bySession: string | null;
								byAt: number | null;
							}>`SELECT m.id, m.session_id AS session, m.created_at AS at, e.type AS by,
									e.session_id AS bySession, e.created_at AS byAt
								FROM messages m LEFT JOIN events e ON e.sequence = m.withdrawn_sequence
								WHERE m.id LIKE 'silence-%' ORDER BY m.created_at, m.session_id`,
							// 24: an activity event that folded an entry would show here.
							activityEntries: yield* sql<{
								type: string;
							}>`SELECT e.type FROM run_ledger_entries r JOIN events e ON e.sequence = r.event_sequence
								WHERE e.type IN ('message.created', 'text.delta', 'provider.alive',
									'tool.started', 'tool.running', 'tool.completed')`,
						};
					});
					const alive = (sessionId: string, at: number) =>
						[
							at,
							[
								canonicalEvent(
									"provider.alive",
									sessionId,
									{},
									{ createdAt: at, provider: "claude" },
								),
							],
						] as const;
					const { rows: live, events } = yield* open(file, (commit) =>
						Effect.gen(function* () {
							yield* play(
								commit,
								[
									// 23: Codex streams output; the tool's next output withdraws its notice.
									[1000, running("codex", 1000, "codex")],
									bash("codex", "make", T(1000), "started"),
									bash("codex", "make", T(1000) + 31 * MINUTE, "output"),
									// 23, 24: Claude shares no output; pings pass, the tool's end withdraws.
									[2000, running("claude", 2000, "claude")],
									bash("claude", "make", T(2000), "started"),
									alive("claude", T(2000) + 31 * MINUTE),
									alive("claude", T(2000) + 33 * MINUTE),
									bash("claude", "make", T(2000) + 35 * MINUTE, "completed"),
									// 24: the busy tool's output never withdraws the quiet one's notice.
									[3000, running("parallel", 3000)],
									bash("parallel", "quiet", T(3000), "started"),
									bash("parallel", "busy", T(3000) + 1, "started"),
									...[10, 20, 30, 33].map((m) =>
										bash("parallel", "busy", T(3000) + m * MINUTE, "output"),
									),
									bash("parallel", "quiet", T(3000) + 36 * MINUTE, "completed"),
									// 25: Claude's ping on the Task row and provider.alive pass; the subagent's
									// next line withdraws the Task's notice.
									[4000, running("task", 4000, "claude")],
									task("task", "task-child", T(4000), "linked"),
									task("task", "task-child", T(4000) + 31 * MINUTE, "pinged"),
									alive("task-child", T(4000) + 32 * MINUTE),
									alive("task", T(4000) + 33 * MINUTE),
									said("task-child", T(4000) + 34 * MINUTE),
								],
								T(4000) + 40 * MINUTE,
							);
							return {
								rows: yield* rows,
								events: yield* (yield* EventStoreEffectTag).readFromSequence(0),
							};
						}),
					);
					// 26: the same events appended and replayed from scratch on a second file.
					const replayed = yield* Effect.gen(function* () {
						const store = yield* EventStoreEffectTag;
						yield* store.appendBatch(
							events.filter(
								(event): event is (typeof events)[number] & CanonicalEvent =>
									CanonicalEvents[event.type].status === "live",
							),
						);
						yield* (yield* ProjectionRunnerEffectTag).recover();
						return yield* rows;
					}).pipe(
						Effect.provide(
							makePersistenceEffectLayer(`${file}.replay`, "test-project"),
						),
					);
					return { live, replayed };
				}),
			).pipe(
				Effect.tap(({ live, replayed }) =>
					Effect.sync(() => {
						toolWithdrawnArtifact = live;
						expect(
							live.notices.map(({ id: _id, ...notice }) => notice),
						).toEqual([
							{
								session: "codex",
								at: T(1000) + 30 * MINUTE,
								by: "tool.running",
								bySession: "codex",
								byAt: T(1000) + 31 * MINUTE,
							},
							{
								session: "claude",
								at: T(2000) + 30 * MINUTE,
								by: "tool.completed",
								bySession: "claude",
								byAt: T(2000) + 35 * MINUTE,
							},
							{
								session: "parallel",
								at: T(3000) + 30 * MINUTE,
								by: "tool.completed",
								bySession: "parallel",
								byAt: T(3000) + 36 * MINUTE,
							},
							{
								session: "task",
								at: T(4000) + 30 * MINUTE,
								by: "message.created",
								bySession: "task-child",
								byAt: T(4000) + 34 * MINUTE,
							},
						]);
						// 24: only the four withdrawing events wrote the ledger.
						expect(live.activityEntries.map(({ type }) => type).sort()).toEqual(
							[
								"message.created",
								"tool.completed",
								"tool.completed",
								"tool.running",
							],
						);
						expect(replayed).toEqual(live);
					}),
				),
			),
	);
	it.effect(
		"dates a Task from its nested subagents' progress, a grandchild's withdraws its notice, and a nested Task's pings neither hold off nor withdraw it",
		() =>
			inTempDir((file) =>
				open(file, (commit) =>
					Effect.gen(function* () {
						// `root`'s subagent opens a Task for a grandchild, whose steps start at `steps`
						// minutes while its launcher stays quiet and Claude pings the launcher's Task.
						const nested = (
							root: string,
							base: number,
							steps: number[],
							late = false,
						) => {
							const child = `${root}-child`;
							const grandchild = `${root}-grandchild`;
							const at = T(base);
							return [
								[base, running(root, base, "claude")] as const,
								task(root, child, at, late ? "opened" : "linked"),
								task(child, grandchild, at + MINUTE, "linked", undefined, root),
								// 30: the root's Task names the child after the grandchild's first step.
								...(late ? [task(root, child, at + 6 * MINUTE, "named")] : []),
								...steps.map((m) =>
									bash(grandchild, `step-${m}`, at + m * MINUTE, "started"),
								),
								...Array.from({ length: 44 }, (_, i) =>
									task(child, grandchild, at + (i + 1) * 2 * MINUTE, "pinged"),
								),
							];
						};
						yield* play(
							commit,
							[
								// 27: the grandchild hangs on its first step.
								...nested("stuck", 1000, [5]),
								// 28: the grandchild steps every 15 minutes, then hangs.
								...nested("working", 2000, [5, 20, 35, 50]),
								// 29: the grandchild hangs on its first step, then steps again after the notice.
								...nested("resumed", 3000, [5, 40]),
								// 30: as 29, with the root's Task naming the child late.
								...nested("late", 4000, [5, 40], true),
							],
							T(4000) + 90 * MINUTE,
						);
						const sql = yield* SqlClient.SqlClient;
						return yield* sql<{
							session: string;
							at: number;
							text: string;
							by: string | null;
							bySession: string | null;
						}>`SELECT m.session_id AS session, p.created_at AS at, p.text,
								e.type AS by, e.session_id AS bySession FROM message_parts p
							JOIN messages m ON m.id = p.message_id
							LEFT JOIN events e ON e.sequence = m.withdrawn_sequence
							WHERE m.id LIKE 'silence-%' ORDER BY p.created_at, m.session_id`;
					}),
				),
			).pipe(
				Effect.tap((notices) =>
					Effect.sync(() => {
						nestedArtifact = notices;
						const running = (minutes: number) =>
							`Task has been running ${minutes}m. Claude doesn't share output while it runs`;
						const shown = { by: null, bySession: null };
						// 27, 28: 30 minutes after the grandchild's last step, through the pings after it.
						// 29, 30: the grandchild's next step withdraws its grandparent's notice.
						expect(notices).toEqual([
							{
								session: "stuck",
								at: T(1000) + 35 * MINUTE,
								text: running(35),
								...shown,
							},
							{
								session: "resumed",
								at: T(3000) + 35 * MINUTE,
								text: running(35),
								by: "message.created",
								bySession: "resumed-grandchild",
							},
							{
								session: "late",
								at: T(4000) + 35 * MINUTE,
								text: running(35),
								by: "message.created",
								bySession: "late-grandchild",
							},
							{
								session: "resumed",
								at: T(3000) + 70 * MINUTE,
								text: running(70),
								...shown,
							},
							{
								session: "late",
								at: T(4000) + 70 * MINUTE,
								text: running(70),
								...shown,
							},
							{
								session: "working",
								at: T(2000) + 80 * MINUTE,
								text: running(80),
								...shown,
							},
						]);
					}),
				),
			),
	);
});
