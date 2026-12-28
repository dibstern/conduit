// The Run Ledger's alarm scheduler (CONTRACT.md 3.7, L6, 2.1 row 215) against real SQLite and the
// arm. How it could fail:
// 1. it fires before a row's alarm_at, or never at it;
// 2. a commit that opens an alarm earlier than its timer does not re-arm it, so it fires late;
// 3. a fire the arm finds nothing due for is fired again and again;
// 4. it appends something other than alarm_fired, or appends it in a write that does not fold it;
// 5. after a restart it does not fire the ledger stop deadline from the session row (no U2 restore).
// 6. its alarm forces a wake an observer already ended at its Stop's dispose (trace W, L6, A.21).
// 7. one daemon scheduler over the shared store misses a project no tab has opened since a restart;
// 8. or it fires a removed project's alarm (82tn.14: removal leaves that project's work alone);
// 9. a later fire in a session rejects a permission its timeout already answered, again.
// A daemon start (hyx7k.17), whose runners have yet to reattach and list their tasks again:
// 10. an off-list alarm that came due while the daemon was down ends a live run lost at the start,
//     or one still ahead does before a slow reattach;
// 11. the start holds back a Stop's or a send's deadline that came due too;
// 12. a second start before the list fires it after all, or records the start again;
// 13. a start with no off-list alarm writes an event, once per stored session;
// 14. a project registered only later in the daemon's life fires its stored alarm at once;
// 15. the start's write fails and an alarm fires anyway;
// 16. a run the runner's next list names stays checking, or one it omits ends before a fresh 60 s,
//     or never;
// 17. a runner that never comes back leaves its runs open for good;
// 18. a run whose outcome waited in the spool ends lost instead of with that outcome.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import type { CanonicalEvent } from "../../../src/lib/contracts/stored-event.js";
import { makeRunLedgerSchedulerLive } from "../../../src/lib/domain/persistence/Services/run-ledger-scheduler.js";
import { ENV } from "../../../src/lib/env.js";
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
import { loadLedgerView } from "../../../src/lib/persistence/effect/run-ledger-store.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { makeSessionCreatedEvent } from "../../helpers/persistence-factories.js";

/** The daemon's one scheduler over the store, serving the named projects. */
const scheduler = (served: readonly string[]) =>
	makeRunLedgerSchedulerLive(Effect.succeed(served)).pipe(
		Layer.provide(
			Layer.effect(UnboundEventStoreEffectTag, makeUnboundEventStoreEffect),
		),
	);

/**
 * One store over the file, with the scheduler running until the body ends (a restart's unit). A
 * test sees the scheduler only through its commits, so the body gets the commit seam, whose
 * `committed()` captures the next commit when called, and the scheduler's first commit, captured
 * before the scheduler starts.
 */
const open = <A, E>(
	file: string,
	body: (
		commit: CommitAndSignal,
		started: Effect.Effect<void>,
	) => Effect.Effect<A, E, PersistenceEffectContext>,
	served: readonly string[] = ["test-project"],
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			const started = commit.committed();
			yield* Layer.build(scheduler(served));
			return yield* body(commit, started);
		}),
	).pipe(Effect.provide(makePersistenceEffectLayer(file, "test-project")));

/** Appends into a named project, as another project's session does on the shared store. */
const inProject = (
	commit: CommitAndSignal,
	projectId: string,
	events: readonly CanonicalEvent[],
) =>
	commit.write((project) =>
		Effect.gen(function* () {
			const store = yield* makeUnboundEventStoreEffect;
			yield* project(yield* store.appendBatch(events, projectId));
		}),
	);

/** A Claude wake running with no main run, then a Stop commit whose ledger stop deadline is at. */
const wakeThenStop = (sessionId: string, deadlineAt: number) => [
	makeSessionCreatedEvent(sessionId, { provider: "claude", createdAt: 100 }),
	canonicalEvent(
		"evidence.process_started",
		sessionId,
		{
			runnerId: `rn-${sessionId}`,
			label: `rn-${sessionId}:1`,
			reattached: false,
		},
		{ provider: "claude", createdAt: 101 },
	),
	canonicalEvent(
		"evidence.turn_started",
		sessionId,
		{ label: `rn-${sessionId}:1` },
		{ provider: "claude", createdAt: 102 },
	),
	canonicalEvent(
		"interrupt.requested",
		sessionId,
		{
			providerProcessId: "p1",
			stop: {
				deadlineAt,
				owners: [],
				turnIds: [],
				runnerBacked: true,
				retainedSteers: false,
			},
		},
		{
			provider: "claude",
			createdAt: 103,
			metadata: { commandId: `stop-${sessionId}` },
		},
	),
];

const listed = (
	sessionId: string,
	createdAt: number,
	runs: readonly string[],
): CanonicalEvent =>
	canonicalEvent(
		"evidence.tasks_snapshot",
		sessionId,
		{
			label: `rn-${sessionId}:1`,
			tasks: runs.map((taskId) => ({
				key: { taskId, runId: "r1" },
				taskType: "local_agent",
				description: "Review",
				ambient: false,
			})),
		},
		{ provider: "claude", createdAt },
	);

/** A background Task Run its runner's list omits from `at`, so its off-list alarm is due at at + 60 s. */
const offList = (sessionId: string, at: number): CanonicalEvent[] => [
	makeSessionCreatedEvent(sessionId, { provider: "claude", createdAt: at - 3 }),
	canonicalEvent(
		"evidence.process_started",
		sessionId,
		{
			runnerId: `rn-${sessionId}`,
			label: `rn-${sessionId}:1`,
			reattached: false,
		},
		{ provider: "claude", createdAt: at - 2 },
	),
	canonicalEvent(
		"evidence.task_event",
		sessionId,
		{
			label: `rn-${sessionId}:1`,
			key: { taskId: "t", runId: "r1" },
			event: {
				tag: "started",
				taskType: "local_agent",
				description: "Review",
				backgrounded: true,
				ambient: false,
			},
		},
		{ provider: "claude", createdAt: at - 1 },
	),
	listed(sessionId, at, []),
];

/** The runner's own reattach, at the label it had. */
const reattached = (sessionId: string, createdAt: number) =>
	canonicalEvent(
		"evidence.process_started",
		sessionId,
		{
			runnerId: `rn-${sessionId}`,
			label: `rn-${sessionId}:1`,
			reattached: true,
		},
		{ provider: "claude", createdAt },
	);

/** An OpenCode send of unknown delivery, whose recovery deadline follows `at`. */
const unknownSend = (sessionId: string, at: number): CanonicalEvent[] => [
	makeSessionCreatedEvent(sessionId, { provider: "opencode", createdAt: at }),
	canonicalEvent(
		"input.admitted",
		sessionId,
		{
			sessionId,
			inputId: "u1",
			delivery: "queue",
			request: { text: "hi", images: [] },
		},
		{ createdAt: at },
	),
	canonicalEvent(
		"input.sent",
		sessionId,
		{ sessionId, inputId: "u1" },
		{ createdAt: at },
	),
	canonicalEvent(
		"run.requested",
		sessionId,
		{ runId: "run-1", inputId: "u1" },
		{ createdAt: at, metadata: { runId: "run-1" } },
	),
	canonicalEvent(
		"evidence.delivery_indeterminate",
		sessionId,
		{ runId: "run-1", commandId: "u1" },
		{ createdAt: at },
	),
];

const taskRun = (sessionId: string) =>
	Effect.map(loadLedgerView(sessionId), (view) => view?.taskRuns?.[0]);

/** The sessions each named event was stored for, in order. */
const sessionsOf = (type: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.map(
			sql<{
				session_id: string;
			}>`SELECT session_id FROM events WHERE type = ${type} ORDER BY sequence`,
			(rows) => rows.map((row) => row.session_id),
		),
	);

/** Waits for the scheduler to have fired the session's alarm, however its commits fall. */
const untilFired = (
	commit: CommitAndSignal,
	sessionId: string,
): Effect.Effect<void, unknown, SqlClient.SqlClient> =>
	Effect.suspend(() => {
		const next = commit.committed();
		return Effect.flatMap(sessionsOf("evidence.alarm_fired"), (fired) =>
			fired.includes(sessionId)
				? Effect.void
				: Effect.andThen(next, untilFired(commit, sessionId)),
		);
	});

const inTempFile = <A, E, R>(body: (file: string) => Effect.Effect<A, E, R>) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-scheduler-"))),
		(dir) => body(join(dir, "events.db")),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

const observed = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return {
		rows: yield* sql<{
			session_id: string;
			alarm_at: number | null;
		}>`SELECT session_id, alarm_at FROM run_ledger_sessions ORDER BY session_id`,
		alarms: yield* sql<{
			session_id: string;
			created_at: number;
		}>`SELECT session_id, created_at FROM events WHERE type = 'evidence.alarm_fired'
			ORDER BY sequence`,
		// 4: every alarm_fired with a deadline due is folded by the arm in its own write.
		unfolded: yield* sql<{
			session_id: string;
		}>`SELECT e.session_id FROM events e
			WHERE e.type = 'evidence.alarm_fired' AND NOT EXISTS (SELECT 1 FROM run_ledger_entries r
				WHERE r.event_sequence = e.sequence) ORDER BY e.sequence`,
		forced: yield* sql<{ session_id: string }>`SELECT DISTINCT session_id
			FROM run_ledger_entries WHERE changes_json LIKE '%"forced":true%' ORDER BY session_id`,
	};
});

describe("Run Ledger alarm scheduler", () => {
	it.effect(
		"keeps one timer on the earliest alarm, fires each once, and fires the ledger stop deadline after a restart",
		() =>
			Effect.acquireUseRelease(
				Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-scheduler-"))),
				(dir) =>
					Effect.gen(function* () {
						const file = join(dir, "events.db");
						const before = yield* open(file, (commit) =>
							Effect.gen(function* () {
								const sql = yield* SqlClient.SqlClient;
								// The scheduler is idle with no alarm; these commits must wake it.
								yield* commit(wakeThenStop("s1", 5000));
								yield* commit(wakeThenStop("s2", 3000));
								// A spurious alarm: a row due at 2000 with no deadline behind it.
								yield* commit([
									makeSessionCreatedEvent("s3", {
										provider: "claude",
										createdAt: 100,
									}),
								]);
								yield* sql`INSERT INTO run_ledger_sessions (session_id, provider, state, alarm_at)
									VALUES ('s3', 'claude', 'Open', 2000)`;
								yield* commit(wakeThenStop("s4", 9000));
								const armed = yield* observed;
								// Each wait is for the scheduler's next commit. A fire's created_at is the clock
								// it read, so a fire at 1999 shows as 1999, not 2000.
								const first = commit.committed();
								yield* TestClock.adjust(1999);
								yield* TestClock.adjust(1);
								yield* first;
								const spurious = yield* observed;
								// A refire of the spurious row would be this next commit, not s2's.
								const second = commit.committed();
								yield* TestClock.adjust(1000);
								yield* second;
								return { armed, spurious, s2: yield* observed };
							}),
						);
						// A restart before s1's deadline: a fresh graph over the same file.
						const after = yield* open(file, (commit, started) =>
							Effect.gen(function* () {
								// A fresh scheduler fires the due spurious row once more, at its start.
								yield* started;
								const deadline = commit.committed();
								yield* TestClock.adjust(2000);
								yield* deadline;
								return yield* observed;
							}),
						);
						return { ...before, after };
					}),
				(dir) =>
					Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
			).pipe(
				Effect.tap(({ armed, spurious, s2, after }) =>
					Effect.sync(() => {
						// L6: each Stop commit opened the ledger stop deadline at its deadlineAt.
						expect(armed.rows).toEqual([
							{ session_id: "s1", alarm_at: 5000 },
							{ session_id: "s2", alarm_at: 3000 },
							{ session_id: "s3", alarm_at: 2000 },
							{ session_id: "s4", alarm_at: 9000 },
						]);
						expect(armed.alarms).toEqual([]);
						// 1, 3: the spurious row fired at 2000, not before, and not again; its row is as it was.
						expect(spurious.alarms).toEqual([
							{ session_id: "s3", created_at: 2000 },
						]);
						expect(spurious.rows).toEqual(armed.rows);
						// 2: s2's alarm, committed after s1's, fired at its own time.
						expect(s2.alarms).toEqual([
							{ session_id: "s3", created_at: 2000 },
							{ session_id: "s2", created_at: 3000 },
						]);
						expect(
							s2.rows.find((row) => row.session_id === "s2")?.alarm_at,
						).toBe(null);
						expect(s2.forced).toEqual([{ session_id: "s2" }]);
						// 5: after the restart, s1's deadline fired from its row; s4's is still ahead. A fresh
						// scheduler fires the spurious row once more, found with nothing due (3.7).
						expect(after.alarms).toEqual([
							...s2.alarms,
							{ session_id: "s3", created_at: 3000 },
							{ session_id: "s1", created_at: 5000 },
						]);
						expect(after.rows).toEqual([
							{ session_id: "s1", alarm_at: null },
							{ session_id: "s2", alarm_at: null },
							{ session_id: "s3", alarm_at: 2000 },
							{ session_id: "s4", alarm_at: 9000 },
						]);
						expect(after.forced).toEqual([
							{ session_id: "s1" },
							{ session_id: "s2" },
						]);
						// Only the spurious fires fold no entry (a no-op settle, 3.7).
						expect(after.unfolded).toEqual([
							{ session_id: "s3" },
							{ session_id: "s3" },
						]);
					}),
				),
			),
	);
	it.effect(
		"forces nothing at the deadline of a Stop whose wake already ended at its dispose (trace W)",
		() =>
			Effect.acquireUseRelease(
				Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-scheduler-"))),
				(dir) =>
					open(join(dir, "events.db"), (commit) =>
						Effect.gen(function* () {
							// w: the Stop's dispose ends the wake at once, its turn_ended before deadlineAt.
							yield* commit([
								...wakeThenStop("w", 4000),
								canonicalEvent(
									"evidence.turn_ended",
									"w",
									{ label: "rn-w:1" },
									{ provider: "claude", createdAt: 104 },
								),
							]);
							// x: a wake no observer ends, whose fire at 6000 is the commit to wait for.
							yield* commit(wakeThenStop("x", 6000));
							const sql = yield* SqlClient.SqlClient;
							const ended = yield* sql<{
								changes_json: string;
							}>`SELECT changes_json FROM run_ledger_entries WHERE session_id = 'w'
								AND event_sequence = (SELECT MAX(sequence) FROM events
									WHERE session_id = 'w' AND type = 'evidence.turn_ended')`;
							const fired = commit.committed();
							yield* TestClock.adjust(6000);
							yield* fired;
							return { ended, after: yield* observed };
						}),
					),
				(dir) =>
					Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
			).pipe(
				Effect.tap(({ ended, after }) =>
					Effect.sync(() => {
						// 6: the wake's turn_ended ended its work, not forced.
						expect(
							ended
								.flatMap(
									(row) =>
										JSON.parse(row.changes_json) as {
											kind: string;
											value: { ended?: unknown } | null;
										}[],
								)
								.find((change) => change.kind === "run" && change.value?.ended)
								?.value?.ended,
						).toMatchObject({
							outcome: "interrupted",
							reason: { tag: "interrupted", forced: false },
						});
						// Only x's unobserved wake is forced; w's deadline, passed, forced nothing.
						expect(after.forced).toEqual([{ session_id: "x" }]);
						expect(after.rows).toEqual([
							{ session_id: "w", alarm_at: null },
							{ session_id: "x", alarm_at: null },
						]);
					}),
				),
			),
	);
	it.effect(
		"one daemon scheduler fires every registered project's alarms and none of a removed one's",
		() =>
			Effect.acquireUseRelease(
				Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-scheduler-"))),
				(dir) =>
					open(
						join(dir, "events.db"),
						(commit) =>
							Effect.gen(function* () {
								// 7: "cold" has no layer of its own; 8: "removed" is no longer registered.
								yield* commit(wakeThenStop("own", 3000));
								yield* inProject(commit, "cold", wakeThenStop("cold-s", 3000));
								yield* inProject(commit, "removed", wakeThenStop("gone", 2000));
								const fired = commit.committed();
								// Both due at 3000: one write fires them, the commit to wait for.
								yield* TestClock.adjust(3000);
								yield* fired;
								return yield* observed;
							}),
						["test-project", "cold"],
					),
				(dir) =>
					Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
			).pipe(
				Effect.tap(({ alarms, rows }) =>
					Effect.sync(() => {
						expect(alarms).toEqual([
							{ session_id: "cold-s", created_at: 3000 },
							{ session_id: "own", created_at: 3000 },
						]);
						expect(rows).toEqual([
							{ session_id: "cold-s", alarm_at: null },
							{ session_id: "gone", alarm_at: 2000 },
							{ session_id: "own", alarm_at: null },
						]);
					}),
				),
			),
	);
	it.effect(
		"rejects a permission left past its timeout once, in the alarm's own write, and enqueues the answer, which a later fire leaves alone",
		() =>
			Effect.acquireUseRelease(
				Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-scheduler-"))),
				(dir) =>
					open(join(dir, "events.db"), (commit) =>
						Effect.gen(function* () {
							yield* commit([
								// The wake running, without its Stop.
								...wakeThenStop("p", 0).slice(0, 3),
								canonicalEvent(
									"permission.asked",
									"p",
									{
										id: "perm-1",
										sessionId: "p",
										providerProcessId: "rn-p",
										toolName: "bash",
										input: { command: "ls" },
									},
									{ provider: "claude", createdAt: 103 },
								),
							]);
							const fired = commit.committed();
							yield* TestClock.adjust(103 + ENV.permissionTimeoutMs);
							yield* fired;
							// A later fire in the session, its Stop's deadline, leaves the answered prompt alone.
							yield* commit(
								wakeThenStop("p", 1104 + ENV.permissionTimeoutMs).slice(3),
							);
							const stopFired = commit.committed();
							yield* TestClock.adjust(1001);
							yield* stopFired;
							const sql = yield* SqlClient.SqlClient;
							return {
								alarms: (yield* observed).alarms,
								resolved: yield* sql<{
									data: string;
									metadata: string;
								}>`SELECT data, metadata FROM events WHERE type = 'permission.resolved'`,
								outbox: yield* sql<{
									command_id: string;
								}>`SELECT command_id FROM provider_command_outbox`,
							};
						}),
					),
				(dir) =>
					Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
			).pipe(
				Effect.tap(({ alarms, resolved, outbox }) =>
					Effect.sync(() => {
						expect(alarms).toEqual([
							{ session_id: "p", created_at: 103 + ENV.permissionTimeoutMs },
							{ session_id: "p", created_at: 1104 + ENV.permissionTimeoutMs },
						]);
						expect(
							resolved.map((row) => ({
								data: JSON.parse(row.data),
								metadata: JSON.parse(row.metadata),
							})),
						).toEqual([
							{
								data: {
									id: "perm-1",
									decision: "reject",
									providerProcessId: "rn-p",
								},
								metadata: expect.objectContaining({
									source: "permission-timeout",
									commandId: "permission-timeout:perm-1",
								}),
							},
						]);
						expect(outbox).toEqual([
							{ command_id: "permission-timeout:perm-1" },
						]);
					}),
				),
			),
	);
});

describe("Run Ledger alarm scheduler at a daemon start (hyx7k.17)", () => {
	it.effect(
		"holds a due off-list alarm for the runner's next list, and fires the Stop and send deadlines due with it",
		() =>
			inTempFile((file) =>
				Effect.gen(function* () {
					yield* open(file, (commit) =>
						Effect.gen(function* () {
							yield* commit(offList("run", 1_000));
							// One session with both: its Stop's deadline and its off-list alarm.
							yield* commit([
								...wakeThenStop("both", 40_000),
								...offList("both", 1_000).slice(2),
							]);
							yield* commit(unknownSend("send", 1_000));
							// Still ahead at the start, due before a slow reattach would come.
							yield* commit(offList("ahead", 50_000));
						}),
					);
					// The daemon is down while the first deadlines pass.
					yield* TestClock.adjust(100_000);
					yield* open(file, (commit) =>
						Effect.gen(function* () {
							yield* untilFired(commit, "both");
							yield* untilFired(commit, "send");
							// Past "ahead"'s alarm too. A Stop due then is the fire to wait for.
							yield* commit(wakeThenStop("later", 120_000));
							yield* TestClock.adjust(20_000);
							yield* untilFired(commit, "later");
							// 10: no run ended; each shows as checking until its runner lists.
							for (const sessionId of ["run", "both", "ahead"])
								expect(yield* taskRun(sessionId), sessionId).toMatchObject({
									state: "open",
									checking: true,
								});
							// 11: the Stop's deadline forced its wake, and the send's asked again.
							expect((yield* observed).forced).toEqual([
								{ session_id: "both" },
								{ session_id: "later" },
							]);
							expect(
								(yield* sessionsOf("evidence.alarm_fired")).filter(
									(id) => id === "run" || id === "ahead",
								),
							).toEqual([]);
						}),
					);
				}),
			),
	);

	it.effect(
		"records the start once, only in a session whose off-list alarm waits, for a project not registered yet too",
		() =>
			inTempFile((file) =>
				Effect.gen(function* () {
					yield* open(file, (commit) =>
						Effect.gen(function* () {
							yield* commit(offList("run", 1_000));
							yield* inProject(commit, "later", offList("cold", 1_000));
							// 13: nothing to hold back: a listed run, a paused one, and a Stop's deadline.
							yield* commit([
								...offList("listed", 1_000),
								listed("listed", 1_001, ["t"]),
							]);
							yield* commit([
								...offList("paused", 1_000),
								canonicalEvent(
									"evidence.task_event",
									"paused",
									{
										label: "rn-paused:1",
										key: { taskId: "t", runId: "r1" },
										event: { tag: "updated", paused: true },
									},
									{ provider: "claude", createdAt: 1_001 },
								),
							]);
							yield* commit(wakeThenStop("stop", 900_000));
						}),
					);
					yield* TestClock.adjust(100_000);
					const starts = [];
					for (let start = 0; start < 2; start++)
						starts.push(
							yield* open(file, () => sessionsOf("evidence.daemon_started")),
						);
					// 12: a second start before the list has nothing left to record.
					expect(starts).toEqual([
						["cold", "run"],
						["cold", "run"],
					]);
					// 14: the project registers, and the alarm stored for it stays held.
					yield* open(
						file,
						(commit) =>
							Effect.gen(function* () {
								yield* inProject(
									commit,
									"later",
									wakeThenStop("kick", 100_000),
								);
								yield* untilFired(commit, "kick");
								for (const sessionId of ["run", "cold"])
									expect((yield* taskRun(sessionId))?.state).toBe("open");
							}),
						["test-project", "later"],
					);
				}),
			),
	);

	it.effect(
		"after the reattach, keeps a run the new list names, ends one it omits 60 s from that list, and gives one that ended meanwhile its own outcome",
		() =>
			inTempFile((file) =>
				Effect.gen(function* () {
					yield* open(file, (commit) =>
						Effect.gen(function* () {
							for (const id of ["named", "omitted", "gone", "finished"])
								yield* commit(offList(id, 1_000));
						}),
					);
					yield* TestClock.adjust(100_000);
					yield* open(file, (commit) =>
						Effect.gen(function* () {
							// The runners reattach a while after the start.
							yield* TestClock.adjust(5_000);
							yield* commit([
								reattached("named", 105_000),
								listed("named", 105_001, ["t"]),
								reattached("omitted", 105_000),
								listed("omitted", 105_001, []),
								// 18: its outcome waited in the spool, ahead of the confirmation.
								reattached("finished", 105_000),
								canonicalEvent(
									"evidence.task_event",
									"finished",
									{
										label: "rn-finished:1",
										key: { taskId: "t", runId: "r1" },
										event: { tag: "ended", outcome: "completed" },
									},
									{ provider: "claude", createdAt: 105_001 },
								),
								canonicalEvent(
									"evidence.tasks_confirmed",
									"finished",
									{ label: "rn-finished:1" },
									{ provider: "claude", createdAt: 105_002 },
								),
								// 17: "gone" never returns; its runner is recorded lost.
								canonicalEvent(
									"evidence.process_lost",
									"gone",
									{ runnerId: "rn-gone", retiredAt: 105_002 },
									{ provider: "claude", createdAt: 105_002 },
								),
							]);
							expect(yield* taskRun("named")).toMatchObject({
								state: "open",
								checking: false,
							});
							expect(yield* taskRun("gone")).toMatchObject({
								outcome: "lost",
								reason: "process ended",
							});
							expect(
								(yield* observed).rows.filter((row) => row.alarm_at !== null),
							).toEqual([{ session_id: "omitted", alarm_at: 165_001 }]);
							yield* TestClock.adjust(60_001);
							yield* untilFired(commit, "omitted");
							expect(yield* taskRun("omitted")).toMatchObject({
								state: "ended",
								outcome: "lost",
								reason: "off list",
							});
							expect((yield* taskRun("named"))?.state).toBe("open");
							expect(yield* taskRun("finished")).toMatchObject({
								state: "ended",
								outcome: "completed",
							});
						}),
					);
				}),
			),
	);

	it.effect("fires no alarm when the start's own write fails", () =>
		inTempFile((file) =>
			Effect.gen(function* () {
				yield* open(file, (commit) =>
					Effect.gen(function* () {
						yield* commit(offList("run", 1_000));
						const sql = yield* SqlClient.SqlClient;
						yield* sql`CREATE TRIGGER refuse_start BEFORE INSERT ON events
							WHEN NEW.type = 'evidence.daemon_started'
							BEGIN SELECT RAISE(ABORT, 'store refused'); END`;
					}),
				);
				yield* TestClock.adjust(100_000);
				// 15: the daemon does not start, so it runs no scheduler over the unheld alarm.
				const refused = yield* Effect.exit(open(file, () => Effect.void));
				expect(Exit.isFailure(refused)).toBe(true);
				yield* Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* sql`DROP TRIGGER refuse_start`;
					expect((yield* taskRun("run"))?.state).toBe("open");
				}).pipe(
					Effect.provide(makePersistenceEffectLayer(file, "test-project")),
				);
				// The next start holds it.
				yield* open(file, () =>
					Effect.gen(function* () {
						expect(yield* sessionsOf("evidence.daemon_started")).toEqual([
							"run",
						]);
						expect((yield* observed).rows).toEqual([
							{ session_id: "run", alarm_at: null },
						]);
					}),
				);
			}),
		),
	);
});
