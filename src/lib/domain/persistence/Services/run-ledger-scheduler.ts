/**
 * The Run Ledger's alarm scheduler (CONTRACT.md 3.7, 2.1 row 215, 12.2): a main-side fiber, outside
 * src/lib/provider, one per daemon over the shared store (82tn.16). It serves the sessions of the
 * projects `projects` names, so a removed project's alarms are left alone (82tn.14). It keeps one
 * timer on their earliest session-row `alarm_at` and, when
 * it is due, appends `evidence.alarm_fired` for each due session in one write that projects it, so
 * the arm folds the fire in that write. Its only state is the rows, so after a restart it fires the
 * ledger stop deadline from the session row with no U2 restore (L6). A commit that changes a row's
 * alarm wakes it (the arm's ledgerAlarmWakes). A fire that answers a permission at its timeout
 * records that answer and enqueues its delivery in the same write (3.10, AMENDMENT-2026-12-18).
 * It has two other appends: before its first fire, the daemon's start in each session where an
 * off-list alarm waits, so that alarm waits for the runner's next list (8.3); and an OpenCode
 * prompt's resolution its ledger decided (3.10), woken by the arm's ledgerResolutionWakes.
 */
import { Clock, Effect, Layer, Queue } from "effect";
import { SqlClient } from "effect/sql";
import * as Failure from "../../../effect/failure-classification.js";
import {
	type CommitAndSignalProject,
	makeUnboundCommitAndSignal,
} from "../../../persistence/effect/commit-and-signal.js";
import { UnboundEventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import { unansweredResolution } from "../../../persistence/effect/retire-pending-prompts.js";
import {
	ledgerAlarmWakes,
	ledgerResolutionWakes,
} from "../../../persistence/effect/run-ledger-arm.js";
import {
	dueLedgerAlarms,
	ledgerOffListAlarms,
	ledgerResolvedPrompts,
	ledgerTimedOutPermissions,
} from "../../../persistence/effect/run-ledger-store.js";
import { canonicalEvent } from "../../../persistence/events.js";
import { enqueueCommittedControlAnswers } from "../../../provider/legacy-control-outbox.js";

/** The scope's kicks from a commit wake the arm registers in `wakes` for this store. */
const takeWake = (wakes: WeakMap<SqlClient.SqlClient, Set<() => void>>) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const kicks = yield* Queue.sliding<void>(1);
		const wake = () => Queue.offerUnsafe(kicks, undefined);
		const registered = wakes.get(sql) ?? new Set<() => void>();
		wakes.set(sql, registered.add(wake));
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => registered.delete(wake)),
		);
		return Queue.take(kicks);
	});

/** Runs `step` for the scope's life. A failed write retries after a pause, not in a spin. */
const forkForever = <E, R>(
	failure: string,
	step: Effect.Effect<unknown, E, R>,
) =>
	Effect.forkScoped(
		Effect.forever(
			step.pipe(
				Effect.catchCause((cause) =>
					Failure.isInterruptedOnly(cause)
						? Effect.interrupt
						: Effect.logError(failure, cause).pipe(
								Effect.andThen(Effect.sleep("1 second")),
							),
				),
			),
		),
	);

/**
 * 3.10: OpenCode reports no resolution for an interaction its ledger resolved, so the ledger's is
 * appended here, once, in a write that re-reads it. It runs at start, for one decided while it
 * was down, and at each commit that moves a session's interactions.
 */
const forkLedgerResolutions = (projects: Effect.Effect<readonly string[]>) =>
	Effect.gen(function* () {
		const store = yield* UnboundEventStoreEffectTag;
		const commit = yield* makeUnboundCommitAndSignal;
		const kicked = yield* takeWake(ledgerResolutionWakes);
		const resolved = Effect.flatMap(projects, ledgerResolvedPrompts);
		const append = commit.write((project) =>
			Effect.gen(function* () {
				const prompts = yield* resolved;
				if (prompts.length > 0)
					yield* project(
						yield* store.appendBatch(
							prompts.map((prompt) =>
								unansweredResolution(prompt, "run-ledger"),
							),
						),
					);
			}),
		);
		yield* forkForever(
			"Run Ledger interaction resolution failed",
			Effect.gen(function* () {
				if ((yield* resolved).length > 0) yield* append;
				yield* kicked;
			}),
		);
	});

/**
 * 3.10: the answer an alarm's fire gave each permission at its timeout, recorded as main's answer
 * is, so its card goes and a later answer finds it settled; then its delivery's outbox row.
 */
const answerTimedOutPermissions = (
	sessionIds: readonly string[],
	now: number,
	project: CommitAndSignalProject,
) =>
	Effect.gen(function* () {
		const timedOut = yield* ledgerTimedOutPermissions(sessionIds);
		if (timedOut.length === 0) return;
		const store = yield* UnboundEventStoreEffectTag;
		yield* project(
			yield* store.appendBatch(
				timedOut.map((prompt) =>
					canonicalEvent(
						"permission.resolved",
						prompt.sessionId,
						{
							id: prompt.id,
							decision: "reject",
							...(prompt.providerProcessId !== null && {
								providerProcessId: prompt.providerProcessId,
							}),
							...(prompt.providerRequestId !== null && {
								providerRequestId: prompt.providerRequestId,
							}),
						},
						{
							createdAt: now,
							metadata: {
								source: "permission-timeout",
								commandId: prompt.commandId,
							},
						},
					),
				),
			),
		);
		yield* enqueueCommittedControlAnswers({
			sql: yield* SqlClient.SqlClient,
			project,
			requestIds: timedOut.map((prompt) => prompt.id),
		});
	});

export const makeRunLedgerSchedulerLive = (
	projects: Effect.Effect<readonly string[]>,
) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const store = yield* UnboundEventStoreEffectTag;
			const commit = yield* makeUnboundCommitAndSignal;
			const kicked = yield* takeWake(ledgerAlarmWakes);
			// 3.7: a fire the arm finds nothing due for folds no entry and leaves its row as it was. It
			// is not fired again at that alarm until its ledger folds an entry, so it never spins.
			const fired = new Map<string, string>();
			const firedKey = (row: { alarm_at: number; entry_seq: number | null }) =>
				`${row.alarm_at}:${row.entry_seq ?? 0}`;
			const alarms = (dueBy: number) =>
				Effect.flatMap(projects, (ids) => dueLedgerAlarms(ids, dueBy)).pipe(
					Effect.map((rows) =>
						rows.filter((row) => fired.get(row.session_id) !== firedKey(row)),
					),
				);
			const step = Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const next = (yield* alarms(Number.MAX_SAFE_INTEGER))[0]?.alarm_at;
				if (next === undefined) return yield* kicked;
				if (next > now)
					return yield* Effect.raceFirst(kicked, Effect.sleep(next - now));
				const due = yield* commit.write((project) =>
					Effect.gen(function* () {
						// Re-read in the write: a fold since the read may have moved or closed it.
						const due = yield* alarms(now);
						if (due.length === 0) return due;
						yield* project(
							yield* store.appendBatch(
								due.map((row) =>
									canonicalEvent(
										"evidence.alarm_fired",
										row.session_id,
										{ alarmAt: row.alarm_at },
										{ provider: row.provider, createdAt: now },
									),
								),
							),
						);
						yield* answerTimedOutPermissions(
							due.map((row) => row.session_id),
							now,
							project,
						);
						return due;
					}),
				);
				for (const row of due) fired.set(row.session_id, firedKey(row));
			});
			// 8.3 (hyx7k.17): no runner has listed its tasks to this daemon, so a stored off-list alarm
			// must not fire on the list it held. Committed before the first step exists; a failure
			// fails the daemon's start, since a later retry could undo a list that arrived meanwhile.
			const offList = yield* ledgerOffListAlarms;
			if (offList.length > 0) {
				const createdAt = yield* Clock.currentTimeMillis;
				const events = offList.map(({ session_id, provider }) =>
					canonicalEvent(
						"evidence.daemon_started",
						session_id,
						{},
						{ provider, createdAt },
					),
				);
				yield* commit.write((project) =>
					Effect.flatMap(store.appendBatch(events), project),
				);
			}
			yield* forkForever("Run Ledger alarm scheduler failed", step);
			yield* forkLedgerResolutions(projects);
		}),
	);
