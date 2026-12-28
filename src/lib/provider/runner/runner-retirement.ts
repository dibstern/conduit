import { dirname, join } from "node:path";
import * as SqliteNode from "@effect/sql-sqlite-node/SqliteClient";
import {
	Cause,
	Clock,
	Context,
	Data,
	Deferred,
	Effect,
	Exit,
	FiberSet,
	Layer,
	Option,
	PubSub,
	Scheduler,
	Schema,
	type Semaphore,
} from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import type { ProviderRuntimeIngestion } from "../../domain/project-services/Services/provider-runtime-ingestion-service.js";
import * as Failure from "../../effect/failure-classification.js";
import { createLogger } from "../../logger.js";
import type {
	CommitAndSignal,
	CommitAndSignalFailure,
} from "../../persistence/effect/commit-and-signal.js";
import type { UnboundEventStoreEffect } from "../../persistence/effect/event-store-effect.js";
import { PersistenceStore } from "../../persistence/effect/live.js";
import { makeEffectSqlMigrator } from "../../persistence/effect/migrations.js";
import { loadLedgerView } from "../../persistence/effect/run-ledger-store.js";
import {
	canonicalEvent,
	type EventPayloadMap,
} from "../../persistence/events.js";
import { isRecord } from "../../utils.js";
import { isClaudeResumeRefused } from "../event-sink-errors.js";
import {
	runSendCommandIdQuery,
	settleToolChildRuns,
	stopCovers,
} from "../session-run-settlement.js";
import type {
	Held,
	Hold,
	OwnerSend,
	RunRelease,
} from "./process-runner-types.js";
import {
	makeProductionProcessTable,
	type Observed,
	type ProcessTable,
	sameProcess,
} from "./process-table.js";
import {
	type Grant,
	makeRunnerAuthority,
	type RunnerIdentity,
} from "./runner-authority.js";
import { connectRunner } from "./runner-connection.js";
import type { RunnerChild } from "./runner-entry-lifecycle.js";
import * as Entry from "./runner-entry-lifecycle.js";
import {
	type RunnerSocket,
	runnerFailure,
	sendToken,
} from "./runner-protocol.js";
import {
	makeRunnerReceiptStore,
	mergeRunnerMembers,
	type RunnerCursorIdentity,
	type RunnerMember,
	type RunnerRetirement,
	RunnerRetirementDecodeError,
	type RunnerRow,
	type RunnerSignal,
	type RunnerSignalAttempt,
	RunnerSlotError,
	type StopCommit,
	type StopReason,
	type StopTarget,
	stopRecord,
} from "./runner-receipts.js";
import {
	discoverRunners,
	readRunnerEvidence,
	removeRunnerDiscovery,
	runnerDirectory,
	runnerOwnedBy,
	runnerPidAlive,
	runnerPidMatchesRegistration,
} from "./runner-registry.js";
import { retryRunnerPersistence, runnerRetrySchedule } from "./runner-retry.js";
import { readRunnerSendJournal } from "./runner-send-journal.js";
import {
	type HeldSendRef,
	retrySettlementWrite,
	type SendEvidence,
	type SettlementTx,
	type StoreFault,
	sendRetryBackoff,
	terminalTurnResult,
	toStoreFault,
} from "./send-settlement.js";
import { settleSend } from "./send-settlement-outbox.js";
import type { SessionFailure } from "./session-runner.js";

const log = createLogger("runner-retirement");

const stopWindowEnd = (record: {
	readonly retiredAt: number;
	readonly stopStartedAt?: number | null;
}) => (record.stopStartedAt ?? record.retiredAt) + 4_000;

/** Owns the hold and release writes; the generic commit seam knows no runner state. */
/** The one `run.released` constructor, for a self-release and a stop commit's releases. */
const releasedEvent = (
	input: EventPayloadMap["run.released"] & { readonly sessionId: string },
	provider: string,
) =>
	canonicalEvent(
		"run.released",
		input.sessionId,
		{
			runId: input.runId,
			runnerId: input.runnerId,
			commandId: input.commandId,
			transmission: input.transmission,
			reason: input.reason,
		},
		{ provider, metadata: { runId: input.runId } },
	);

export const makeRunnerRunLifecycle = (
	options: Omit<SettlementTx, "project" | "stamp" | "afterCommit"> & {
		readonly commit: CommitAndSignal;
		readonly eventStore: Pick<UnboundEventStoreEffect, "appendBatch">;
		readonly wakeReactor?: Effect.Effect<void>;
		/** Retirement's current holds; the hold and the release write them. */
		readonly holds?: {
			readonly held: (
				run: {
					readonly sessionId: string;
					readonly runId: string;
					readonly commandId: string;
				},
				runner: string,
				transmission: number,
			) => () => void;
			readonly released: (input: RunRelease) => Effect.Effect<void>;
		};
	},
) => {
	const { sql, commit, eventStore } = options;
	return {
		holdRun: (input: {
			readonly sessionId: string;
			readonly runId: string;
			readonly commandId: string;
			readonly observedAt?: number;
		}): Effect.Effect<Hold, StoreFault> => {
			const followUps: Effect.Effect<void>[] = [];
			let unhold: (() => void) | undefined;
			return commit
				.write<Hold, CommitAndSignalFailure | StoreFault, never>(
					(project, stamp) =>
						Effect.gen(function* () {
							followUps.length = 0;
							const observedAt =
								input.observedAt ?? (yield* Clock.currentTimeMillis);
							const [owner] = yield* sql<{
								id: string;
								provider: string;
								status: string;
								runner_id: string | null;
								joined_into: string | null;
								requested_runner_id: string | null;
							}>`SELECT owner.id, session.provider, owner.status, owner.runner_id,
							requested.joined_into, requested.runner_id AS requested_runner_id
						FROM provider_runs requested JOIN provider_runs owner
							ON owner.id = COALESCE(requested.joined_into, requested.id) AND owner.session_id = requested.session_id
						JOIN sessions session ON session.id = requested.session_id
						WHERE requested.id = ${input.runId} AND requested.session_id = ${input.sessionId}`;
							if (
								!owner ||
								(owner.status !== "pending" && owner.status !== "running")
							)
								return { _tag: "Ended" };
							// From 32.5 a joined steer is bound under its own commandId: its count,
							// hold and dispatch are its own run's, its status and coverage its
							// owner's (4.3, 4.8; CONTRACT 1535-1537, 1868-1869).
							const ownerCommandId = yield* runSendCommandIdQuery(
								sql,
								input.sessionId,
								owner.id,
							);
							const run =
								owner.joined_into !== null && input.commandId !== ownerCommandId
									? { id: input.runId, runnerId: owner.requested_runner_id }
									: { id: owner.id, runnerId: owner.runner_id };
							const commandId =
								run.id === owner.id ? ownerCommandId : input.commandId;
							if (commandId === undefined || commandId !== input.commandId)
								return { _tag: "Ended" };
							const [command] = yield* sql<{
								request_sequence: number;
								attempt_count: number;
							}>`SELECT request_sequence, attempt_count FROM provider_command_outbox
						WHERE session_id = ${input.sessionId} AND command_id = ${commandId}
							AND run_id = ${run.id} AND effect_type = 'send_turn' AND status = 'running'
						ORDER BY request_sequence DESC LIMIT 1`;
							if (!command) return { _tag: "Ended" };
							const send = {
								sessionId: input.sessionId,
								runId: run.id,
								commandId,
								requestSequence: command.request_sequence,
								attempt: command.attempt_count,
							};
							const tx: SettlementTx = {
								...options,
								project,
								stamp,
								afterCommit: (effect) => followUps.push(effect),
							};
							if (yield* stopCovers(sql, input.sessionId, owner.id)) {
								if (run.runnerId === null)
									yield* settleSend(tx, { _tag: "covered", send, observedAt });
								return { _tag: "Covered" };
							}
							if (run.runnerId !== null) return { _tag: "Busy" };
							// n counts every transmission of the commandId and never restarts, so no
							// token repeats (CONTRACT 66-67, 4.11). The cap counts only tries since the
							// input's latest reservation, so a re-queued input gets it whole again (4.8).
							const [count] = yield* sql<{
								n: number;
								tries: number;
							}>`SELECT COUNT(*) AS n, COALESCE(SUM(sequence > COALESCE((SELECT MAX(sequence) FROM events
								WHERE session_id = ${input.sessionId} AND type = 'input.sent'
									AND json_valid(data) AND json_extract(data, '$.inputId') = ${commandId}), 0)), 0) AS tries
							FROM events
						WHERE session_id = ${input.sessionId} AND type = 'run.dispatched'
							AND json_valid(data) AND json_extract(data, '$.commandId') = ${commandId}`;
							const transmission = (count?.n ?? 0) + 1;
							if ((count?.tries ?? 0) >= 5) {
								// 4.3 (CONTRACT 1521-1524): the cap's settlement, then its turn.error. The
								// ledger fails the input in this write, so the commit's sweep cancels a
								// steer instead of requeueing it (row 207).
								yield* project(
									yield* eventStore.appendBatch([
										canonicalEvent(
											"evidence.hold_exhausted",
											input.sessionId,
											{ commandId },
											{
												provider: owner.provider,
												metadata: { runId: run.id },
											},
										),
									]),
								);
								yield* settleSend(tx, {
									_tag: "failed",
									send,
									observedAt,
									failure: {
										operation: "holdRun",
										message: "Provider send attempts exhausted",
										code: "provider_send_attempts_exhausted",
									},
								});
								return { _tag: "Exhausted" };
							}
							const [serving] = yield* sql<{
								runner_id: string;
							}>`SELECT runner_id FROM claude_runner_cursors
						WHERE session_id = ${input.sessionId} AND retired_at IS NULL AND role = 'serving'`;
							// A steer redirects the Run on the runner it was sent to. With that
							// runner gone the Run has ended, so the steer fails and returns to
							// the inbox (CONTRACT 4.8) instead of starting a fresh turn on
							// another runner, as main fails it when the runner exits.
							const [steer] = yield* sql<{
								moved: number;
							}>`SELECT EXISTS (SELECT 1 FROM events
						WHERE session_id = ${input.sessionId} AND type = 'run.dispatched' AND json_valid(data)
							AND json_extract(data, '$.commandId') = ${commandId}
							AND json_extract(data, '$.runnerId') IS NOT ${serving?.runner_id ?? null}) AS moved
						FROM pending_inputs WHERE session_id = ${input.sessionId} AND input_id = ${commandId} AND state = 'steering'`;
							if (steer && (!serving || steer.moved === 1)) {
								yield* settleSend(tx, {
									_tag: "failed",
									send,
									observedAt,
									failure: {
										operation: "send-turn",
										message: "Runner exited",
										code: "runner_stopped",
									},
								});
								return { _tag: "Ended" };
							}
							if (!serving) {
								const [candidate] = yield* sql<{
									runner_id: string;
								}>`SELECT runner_id FROM claude_runner_cursors
							WHERE session_id = ${input.sessionId} AND retired_at IS NULL AND role = 'candidate' ORDER BY rowid LIMIT 1`;
								if (candidate)
									return { _tag: "Cleaning", runner: candidate.runner_id };
								const predecessors = yield* sql<{
									runner: string;
									retiredAt: number;
									stopStartedAt: number | null;
								}>`SELECT runner_id AS runner, retired_at AS retiredAt, stop_started_at AS stopStartedAt FROM claude_runner_cursors
							WHERE session_id = ${input.sessionId} AND retired_at IS NOT NULL
								AND stop_state NOT IN ('Gone', 'Settled') AND retirement_state = 'Watching'
							ORDER BY COALESCE(stop_started_at, retired_at) DESC, rowid`;
								const predecessor = predecessors
									.map((row) => ({
										runner: row.runner,
										until: stopWindowEnd(row),
									}))
									.find((row) => row.until > observedAt);
								return {
									_tag: "Unserved",
									predecessor: Option.fromUndefinedOr(predecessor),
								};
							}
							// CONTRACT 674-679, 692-698: its runner's retirement before this start's first
							// hold unlaunched the Run, so main requests it again at once, in this hold's
							// write, and the hold binds the relaunch (no hold precedes it; reported).
							const active =
								transmission === 1
									? (yield* loadLedgerView(input.sessionId).pipe(
											Effect.provideService(SqlClient.SqlClient, sql),
										))?.active
									: undefined;
							const relaunch =
								active?.tag === "Queued" &&
								active.inputs[0]?.inputId === commandId;
							yield* project(
								yield* eventStore.appendBatch([
									...(relaunch
										? [
												canonicalEvent(
													"run.requested",
													input.sessionId,
													{ runId: run.id, inputId: commandId },
													{
														provider: owner.provider,
														metadata: { runId: run.id },
													},
												),
											]
										: []),
									canonicalEvent(
										"run.dispatched",
										input.sessionId,
										{
											runId: run.id,
											runnerId: serving.runner_id,
											commandId,
											transmission,
										},
										{ provider: owner.provider, metadata: { runId: run.id } },
									),
								]),
							);
							// Inside the commit permit: a release of this transmission commits
							// only after this one, so its delete always finds the entry. A
							// rollback after this point undoes the set below.
							unhold = options.holds?.held(
								input,
								serving.runner_id,
								transmission,
							);
							return { _tag: "Held", runner: serving.runner_id, transmission };
						}),
					{
						afterCommit: Effect.suspend(() =>
							Effect.forEach(followUps, (effect) => effect, { discard: true }),
						),
					},
				)
				.pipe(
					Effect.onError(() => Effect.sync(() => unhold?.())),
					Effect.tap(() => options.wakeReactor ?? Effect.void),
					Effect.mapError(toStoreFault),
				);
		},
		releaseRun: (
			input: EventPayloadMap["run.released"] & { readonly sessionId: string },
			failed?: Extract<SendEvidence, { readonly _tag: "failed" }>,
		) => {
			let released = false;
			const followUps: Effect.Effect<void>[] = [];
			return commit
				.write(
					(project, stamp) =>
						Effect.gen(function* () {
							released = false;
							followUps.length = 0;
							if (failed) {
								const { send } = failed;
								if (
									input.reason !== "NotSent" ||
									send.sessionId !== input.sessionId ||
									send.runId !== input.runId ||
									send.commandId !== input.commandId
								)
									return { released: false };
								const [current] =
									yield* sql`SELECT 1 FROM provider_command_outbox command
									JOIN provider_runs run ON run.id = command.run_id AND run.session_id = command.session_id
									JOIN sessions session ON session.id = command.session_id AND session.project_id = command.project_key
									WHERE command.request_sequence = ${send.requestSequence} AND command.attempt_count = ${send.attempt}
									AND command.session_id = ${send.sessionId} AND command.command_id = ${send.commandId}
									AND command.run_id = ${send.runId} AND command.effect_type = 'send_turn' AND command.status = 'running'
									AND command.request_sequence = (SELECT MAX(latest.request_sequence) FROM provider_command_outbox latest WHERE latest.project_key = command.project_key AND latest.command_id = command.command_id)
									AND run.status IN ('pending', 'running') AND run.joined_into IS NULL
									AND run.runner_id = ${input.runnerId} AND run.held_transmission = ${input.transmission}`;
								if (!current) return { released: false };
							}
							const [held] = yield* sql<{
								runner_id: string | null;
								held_transmission: number | null;
							}>`SELECT runner_id, held_transmission FROM provider_runs
					WHERE id = ${input.runId} AND session_id = ${input.sessionId}`;
							released =
								held?.runner_id === input.runnerId &&
								held.held_transmission === input.transmission;
							const [session] = yield* sql<{
								provider: string;
							}>`SELECT provider FROM sessions WHERE id = ${input.sessionId}`;
							yield* project(
								yield* eventStore.appendBatch([
									releasedEvent(input, session?.provider ?? "conduit"),
								]),
							);
							if (released && failed)
								yield* settleSend(
									{
										...options,
										project,
										stamp,
										afterCommit: (effect) => followUps.push(effect),
									},
									failed,
								);
							return { released };
						}),
					{
						afterCommit: Effect.gen(function* () {
							if (released)
								yield* options.holds?.released(input) ?? Effect.void;
							yield* Effect.forEach(followUps, (effect) => effect, {
								discard: true,
							});
						}),
					},
				)
				.pipe(
					Effect.tap(() =>
						failed ? (options.wakeReactor ?? Effect.void) : Effect.void,
					),
					Effect.mapError(toStoreFault),
				);
		},
		/**
		 * One stop transaction (4.5, 6.3): the Stop mutation, then a release for
		 * each run its transaction reads held on the runner that `evidence` names.
		 * Its failures pass through unmapped, so the commit worker still tells a
		 * rejection from a store fault.
		 */
		commitStop: <E>(
			stop: Effect.Effect<StopCommit, E>,
			runnerId: string,
			evidence: (held: {
				readonly sessionId: string;
				readonly runId: string;
				readonly commandId: string;
				readonly transmission: number;
			}) => Pick<RunRelease, "reason" | "refusalReason"> | undefined,
		) => {
			let released: RunRelease[] = [];
			return commit.write(
				(project) =>
					Effect.gen(function* () {
						released = [];
						const committed = yield* stop;
						if (committed._tag !== "Requested")
							return { stop: committed, released };
						// A joined steer's hold is its own run's while its owner's Run is open (CONTRACT 2021-2025).
						const held = yield* sql<{
							session_id: string;
							id: string;
							command_id: string;
							held_transmission: number;
							provider: string | null;
						}>`SELECT * FROM (SELECT run.session_id, run.id, run.held_transmission, session.provider,
								(SELECT json_extract(dispatched.data, '$.commandId') FROM events dispatched
									WHERE dispatched.session_id = run.session_id AND dispatched.type = 'run.dispatched' AND json_valid(dispatched.data)
									AND json_extract(dispatched.data, '$.runId') = run.id AND json_extract(dispatched.data, '$.runnerId') = run.runner_id
									AND json_extract(dispatched.data, '$.transmission') = run.held_transmission
									ORDER BY dispatched.sequence DESC LIMIT 1) AS command_id
							FROM provider_runs run LEFT JOIN sessions session ON session.id = run.session_id
							JOIN provider_runs owner ON owner.id = COALESCE(run.joined_into, run.id) AND owner.session_id = run.session_id
							WHERE run.runner_id = ${runnerId} AND run.held_transmission IS NOT NULL AND owner.status IN ('pending', 'running'))
							WHERE command_id IS NOT NULL`;
						const providers = new Map<string, string>();
						for (const row of held) {
							const input = {
								sessionId: row.session_id,
								runId: row.id,
								runnerId,
								commandId: row.command_id,
								transmission: row.held_transmission,
							};
							const release = evidence(input);
							if (!release) continue;
							released.push({ ...input, ...release });
							providers.set(row.id, row.provider ?? "conduit");
						}
						// The releases precede the loss, so the arm reads them first (6.5 2399).
						const events = [
							...released.map((input) =>
								releasedEvent(input, providers.get(input.runId) ?? "conduit"),
							),
							...committed.evidence,
						];
						if (events.length > 0)
							yield* project(yield* eventStore.appendBatch(events));
						return { stop: committed, released };
					}),
				{
					afterCommit: Effect.suspend(() =>
						Effect.forEach(
							released,
							(input) => options.holds?.released(input) ?? Effect.void,
							{ discard: true },
						),
					),
				},
			);
		},
	};
};

export type RunnerStop =
	| { readonly _tag: "Running" }
	| {
			readonly _tag: "Committing";
			readonly waiters: Deferred.Deferred<
				"Requested" | "Ignored",
				SessionFailure
			>;
	  }
	| { readonly _tag: "Requested"; readonly record: RunnerRetirement }
	| { readonly _tag: "Escalating"; readonly record: RunnerRetirement }
	| { readonly _tag: "Escalated"; readonly record: RunnerRetirement }
	| { readonly _tag: "Gone"; readonly record: RunnerRetirement }
	| { readonly _tag: "Settled"; readonly record: RunnerRetirement };

const shutdownReady: unique symbol = Symbol("ShutdownReady");
type ShutdownReady = {
	readonly [shutdownReady]: true;
	readonly record: RunnerRetirement;
	readonly membership: "committed" | "unverified";
};
type StopAction =
	| { readonly _tag: "SendShutdown"; readonly ready: ShutdownReady }
	| { readonly _tag: "Signal"; readonly signal: "SIGTERM" | "SIGKILL" }
	| { readonly _tag: "Settle" | "Evict" | "Prune" | "Notice" };
type StopObservation = {
	readonly _tag: "Observe";
	readonly now: number;
	readonly processes: RunnerRetirementObservation;
	readonly retry: boolean;
	readonly notice: boolean;
	readonly shutdown?: ShutdownReady;
};

const stoppedState = (record: RunnerRetirement): RunnerStop => ({
	_tag:
		record.retirement.tag !== "Watching"
			? "Gone"
			: // Legacy retirement was written after its Stop window. Delete with 32.13.
				record.stopState === "Requested" &&
					record.stopStartedAt === undefined &&
					record.stopReason === "Provider process stopped"
				? "Escalated"
				: (record.stopState ?? "Requested"),
	record,
});

/** The row is the fence; this decision has no process or persistence effects. */
export const decideRunnerStop = (
	state: RunnerStop,
	observation: StopObservation,
): { readonly state: RunnerStop; readonly actions: readonly StopAction[] } => {
	// Committing belongs to the reconciler's commit worker: it never sends
	// shutdown, signals, settles or prunes.
	if (
		state._tag === "Running" ||
		state._tag === "Committing" ||
		state._tag === "Settled"
	)
		return { state, actions: [] };
	const { record } = state;
	if (state._tag === "Gone")
		return {
			state: { _tag: "Settled", record: { ...record, stopState: "Settled" } },
			actions: [{ _tag: "Settle" }, { _tag: "Evict" }, { _tag: "Prune" }],
		};
	const { gone, signals } = decideRunnerKill(
		record,
		observation.processes,
		"SIGKILL",
	);
	const elapsed = observation.now - (record.stopStartedAt ?? record.retiredAt);
	const term = record.signalLog.find(
		(attempt) => attempt.signal === "SIGTERM" && attempt.at !== undefined,
	);
	const kill = record.signalLog.some((attempt) => attempt.signal === "SIGKILL");
	// The bounded Stop waiter can finish while Gone/settlement writes retry.
	// This transition uses the intent's durable timestamp even if a log failed.
	// An unverifiable or unowned process is never signalled; its window ends (F19).
	if (
		(state._tag === "Escalating" || gone) &&
		elapsed >= 4_000 &&
		(gone || kill || signals.length === 0) &&
		state._tag !== "Escalated"
	)
		return {
			state: {
				_tag: "Escalated",
				record: { ...record, stopState: "Escalated" },
			},
			actions: [],
		};
	if (gone)
		return {
			state: { _tag: "Gone", record: { ...record, stopState: "Gone" } },
			actions: [],
		};
	if (state._tag === "Requested") {
		if (!observation.shutdown) return { state, actions: [] };
		return {
			state: {
				_tag: "Escalating",
				record: {
					...record,
					stopState: "Escalating",
					stopStartedAt: record.stopStartedAt ?? record.retiredAt,
				},
			},
			actions: [{ _tag: "SendShutdown", ready: observation.shutdown }],
		};
	}
	if (state._tag === "Escalating") {
		const termElapsed =
			term?.at === undefined ? elapsed : observation.now - term.at;
		if (term && !kill && termElapsed >= 3_000)
			return { state, actions: [{ _tag: "Signal", signal: "SIGKILL" }] };
		if (!term)
			return { state, actions: [{ _tag: "Signal", signal: "SIGTERM" }] };
		if (!kill) return { state, actions: [] };
	}
	return {
		state,
		actions: [
			...(observation.retry
				? [{ _tag: "Signal", signal: "SIGKILL" } as const]
				: []),
			...(observation.notice ? [{ _tag: "Notice" } as const] : []),
		],
	};
};

/**
 * A serving row's host is gone: its process is, or it names none and no registration locates one,
 * so nothing else would end its runs.
 */
const hostExited = (
	{ runnerId, identity }: RunnerRow,
	observed: ReturnType<ProcessTable["identify"]>,
	located: ReadonlySet<string> | undefined,
) =>
	identity.pid === undefined
		? located?.has(runnerId) === false
		: sameProcess(
				{ ...identity, pid: identity.pid },
				observed.get(identity.pid),
			) === "gone";

/** One controller owns both the live Stop window and durable recovery retries. */
export const makeRunnerStopReconciler = (options: {
	readonly receipts:
		| Effect.Success<ReturnType<typeof makeRunnerReceiptStore>>
		| undefined;
	readonly processTable: ProcessTable;
	readonly owns: (record: RunnerRetirement) => boolean;
	readonly holdRun?: (
		sessionId: string,
		runId: string,
		commandId: string,
	) => Effect.Effect<Hold, StoreFault>;
	readonly release?: (
		input: RunRelease,
	) => Effect.Effect<{ readonly released: boolean }, SessionFailure>;
	readonly released?: (input: RunRelease) => Effect.Effect<void>;
	/**
	 * The stop transaction that carries the releases its evidence names (4.5,
	 * 6.3). `journalAbsent` keys `[runId, transmission]` of a confirmed-exited
	 * target's held transmissions whose journal reads Absent.
	 */
	readonly commitStop?: (
		target: StopTarget,
		mutation: Effect.Effect<StopCommit, unknown>,
		journalAbsent: ReadonlySet<string>,
	) => Effect.Effect<
		{ readonly stop: StopCommit; readonly released: readonly RunRelease[] },
		unknown
	>;
	readonly committed: (
		record: RunnerRetirement,
	) => Effect.Effect<void, unknown>;
	readonly shutdown: (record: RunnerRetirement) => Effect.Effect<void, unknown>;
	/** Without it, Settle waits for the owner that will settle on recovery. */
	readonly settlement?: {
		readonly sql: SqlClient.SqlClient | undefined;
		readonly configDir: string;
		readonly driverKind: string;
		readonly entry: (runnerId: string) => RunnerChild | undefined;
		/** Closes the sends still dispatched to a runner once Settle ended its holds. */
		readonly closeSends: (runnerId: string) => Effect.Effect<void>;
		readonly ingestion: (
			sessionId: string,
			entry: RunnerChild | undefined,
		) => Effect.Effect<
			Pick<ProviderRuntimeIngestion, "ingestBatch"> | undefined,
			unknown
		>;
		readonly projectRoot: (
			sessionId: string,
		) => Effect.Effect<string | undefined, unknown>;
		readonly commit: (evidence: SendEvidence) => Effect.Effect<void, unknown>;
		readonly wake: (sessionId: string) => Effect.Effect<void, unknown>;
	};
	readonly evict: (record: RunnerRetirement) => Effect.Effect<void, unknown>;
	readonly prune: (record: RunnerRetirement) => Effect.Effect<void, unknown>;
	readonly notice: (
		record: RunnerRetirement,
	) => Effect.Effect<boolean, unknown>;
	readonly waitForExit?: (
		record: RunnerRetirement,
	) => Effect.Effect<void> | undefined;
}) =>
	Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const runFork = yield* FiberSet.makeRuntime<never, void, never>();
		const states = new Map<string, RunnerStop>();
		const rows = new Map<string, RunnerRow>();
		const watching = new Set<string>();
		const get = (runnerId: string): RunnerStop =>
			states.get(runnerId) ?? { _tag: "Running" };
		// Every Stop state write wakes awaitStop, so End resolves at the exit,
		// and wakes the write gate's waiters (4.4).
		let stopChanged = Deferred.makeUnsafe<void>();
		const wake = () => {
			const changed = stopChanged;
			stopChanged = Deferred.makeUnsafe<void>();
			Deferred.doneUnsafe(changed, Effect.void);
		};
		const setStop = (runnerId: string, state: RunnerStop) => {
			states.set(runnerId, state);
			wake();
		};
		const serving = (sessionId: string) =>
			[...rows.values()].find(
				(row) =>
					row.sessionId === sessionId &&
					row.role === "serving" &&
					row.retiredAt === null,
			)?.runnerId;
		const knownPids = (record: RunnerRetirement) =>
			[
				record.identity.pid,
				record.reaper?.pid,
				...record.members.map((member) => member.pid),
			].filter((pid) => pid !== undefined);
		/** Fills the routing cache; no Stop decision reads it. */
		const refreshRows = () =>
			Effect.gen(function* () {
				if (!options.receipts)
					return { rows: [...rows.values()], rejected: [] };
				const recovered = yield* options.receipts.runners();
				rows.clear();
				for (const row of recovered.rows) rows.set(row.runnerId, row);
				return recovered;
			});
		const commitShutdownMembership = (
			record: RunnerRetirement,
		): Effect.Effect<
			ShutdownReady,
			import("effect/sql/SqlError").SqlError | Schema.SchemaError
		> =>
			Effect.gen(function* () {
				if (options.receipts) yield* options.receipts.commitRetirement(record);
				return { [shutdownReady]: true, record, membership: "committed" };
			});
		/** The durable commit; without a store the routing rows are the store. */
		const commitStop = (
			target: StopTarget,
			reason: StopReason,
			inWrite: boolean,
		): Effect.Effect<StopCommit, unknown> => {
			if (options.receipts)
				return (
					inWrite
						? options.receipts.requestStopMutation
						: options.receipts.requestStop
				)(target, reason);
			return Effect.suspend(() => {
				const row = rows.get(target.runnerId);
				if (row && row.retiredAt !== null)
					return reason._tag === "Superseded" &&
						serving(target.sessionId) !== reason.successor
						? Effect.fail("A different Stop won the swap")
						: Effect.succeed<StopCommit>({
								_tag: "Requested",
								record: {
									...stopRecord(target, row.retiredAt),
									stopReason: JSON.stringify(reason),
								},
								candidates: [],
								session: [...rows.values()].filter(
									(cached) => cached.sessionId === target.sessionId,
								),
								evidence: [],
							});
				if (row?.role === "serving" && reason._tag === "CandidateAbandoned")
					return Effect.succeed<StopCommit>({ _tag: "Ignored" });
				const retiredAt = clock.currentTimeMillisUnsafe();
				const candidates =
					row?.role === "serving" && reason._tag !== "Superseded"
						? [...rows.values()]
								.filter(
									(candidate) =>
										candidate.sessionId === target.sessionId &&
										candidate.role === "candidate" &&
										candidate.retiredAt === null,
								)
								.map((candidate) =>
									stopRecord({ ...candidate, members: [] }, retiredAt),
								)
						: [];
				const retired = new Set([
					target.runnerId,
					...candidates.map((candidate) => candidate.runnerId),
				]);
				return Effect.succeed<StopCommit>({
					_tag: "Requested",
					record: {
						...stopRecord({ ...target, members: [] }, retiredAt),
						stopReason: JSON.stringify(reason),
					},
					candidates,
					session: [...rows.values()]
						.filter((cached) => cached.sessionId === target.sessionId)
						.map((cached) =>
							retired.has(cached.runnerId)
								? { ...cached, retiredAt }
								: reason._tag === "Superseded" &&
										cached.runnerId === reason.successor
									? { ...cached, role: "serving" as const }
									: cached,
						),
					// Without a store there is no event log to record a loss in.
					evidence: [],
				});
			});
		};
		// A joined steer's hold is its own run's while its owner's Run is open (CONTRACT 2021-2025).
		const heldCommands = (
			sql: SqlClient.SqlClient,
			retirement: Pick<StopTarget, "runnerId" | "sessionId">,
		) =>
			sql<{
				request_sequence: number;
				project_key: string;
				session_id: string;
				command_id: string;
				attempt_count: number;
				provider_id: string;
				run_id: string;
				payload_json: string;
				transmission: number;
			}>`SELECT command.request_sequence, command.project_key, command.session_id, command.command_id, command.attempt_count, command.provider_id, command.run_id, command.payload_json, run.held_transmission AS transmission FROM provider_command_outbox command JOIN provider_runs run ON run.id = command.run_id AND run.session_id = command.session_id JOIN provider_runs owner ON owner.id = COALESCE(run.joined_into, run.id) AND owner.session_id = run.session_id WHERE command.session_id = ${retirement.sessionId} AND command.effect_type = 'send_turn' AND run.runner_id = ${retirement.runnerId} AND run.held_transmission IS NOT NULL AND owner.status IN ('pending', 'running')`;
		/** Settle's journal read (7.3), typed Absent, Present or Unreadable. */
		const readJournal = (
			settlement: NonNullable<typeof options.settlement>,
			sql: SqlClient.SqlClient,
			retirement: Pick<StopTarget, "runnerId" | "sessionId">,
			entry: RunnerChild | undefined,
			command: {
				readonly command_id: string;
				readonly transmission: number;
				readonly payload_json: string;
			},
		) =>
			Effect.gen(function* () {
				const root =
					entry?.registrationRoot ??
					(yield* settlement.projectRoot(retirement.sessionId));
				const directory = entry
					? dirname(entry.socketPath)
					: root
						? runnerDirectory(root, settlement.configDir)
						: undefined;
				const evidence = readRunnerEvidence(
					settlement.configDir,
					retirement.runnerId,
					retirement.sessionId,
				);
				const [cursor] = yield* sql<{
					journals_before_execution: number | null;
				}>`SELECT journals_before_execution FROM claude_runner_cursors WHERE runner_id = ${retirement.runnerId}`;
				// Only a cursor an older build recorded as not journalling first reads 0.
				const journalBuild = cursor?.journals_before_execution !== 0;
				const journalDirectory = evidence
					? dirname(evidence.socketPath)
					: directory;
				const decodedPayload = yield* Effect.result(
					Effect.try((): unknown => JSON.parse(command.payload_json)),
				);
				const payload =
					decodedPayload._tag === "Success"
						? decodedPayload.success
						: undefined;
				// A runner refused as an older build: its journal answers read as
				// Unreadable, never Absent (CONTRACT 7.3: "Unreadable, or a runner
				// from an older build: delivery_indeterminate, never re-sent").
				const journal =
					journalDirectory &&
					entry?.lifecycle.failure?.code !== "runner_incompatible"
						? readRunnerSendJournal({
								directory: journalDirectory,
								sessionId: retirement.sessionId,
								driverKind: settlement.driverKind,
								token: sendToken(
									"hold",
									command.command_id,
									command.transmission,
								),
								commandId: command.command_id,
							})
						: { _tag: "Unreadable" as const };
				return { journalBuild, journal, payload };
			});
		/**
		 * The stop commit's JournalAbsent evidence (4.5): each held transmission
		 * of a target already confirmed exited whose journal reads Absent.
		 */
		const journalAbsent = (target: StopTarget) =>
			Effect.gen(function* () {
				const absent = new Set<string>();
				const settlement = options.settlement;
				const { identity } = target;
				if (!settlement?.sql || identity.tag !== "Verified") return absent;
				const observed = options.processTable.identify([identity.pid]);
				if (sameProcess(identity, observed.get(identity.pid)) !== "gone")
					return absent;
				const entry = settlement.entry(target.runnerId);
				for (const command of yield* heldCommands(settlement.sql, target)) {
					const { journalBuild, journal } = yield* readJournal(
						settlement,
						settlement.sql,
						target,
						entry,
						command,
					);
					if (journalBuild && journal._tag === "Absent")
						absent.add(JSON.stringify([command.run_id, command.transmission]));
				}
				return absent;
			});
		// One observation per held transmission survives a failed commit for the retry.
		const pendingGoneSettlements = new Map<string, SendEvidence>();
		const settle = (retirement: RunnerRetirement) =>
			Effect.gen(function* () {
				const settlement = options.settlement;
				if (!settlement) return false;
				const { sql } = settlement;
				if (!sql) return true;
				const entry = settlement.entry(retirement.runnerId);
				const sessionIngestion = yield* settlement.ingestion(
					retirement.sessionId,
					entry,
				);
				if (!sessionIngestion) {
					// Deleting a session deletes its runs, so nothing is left to settle.
					const [session] = yield* sql<{
						id: string;
					}>`SELECT id FROM sessions WHERE id = ${retirement.sessionId}`;
					return !session;
				}
				const commands = yield* heldCommands(sql, retirement);
				for (const command of commands) {
					const key = JSON.stringify([
						retirement.runnerId,
						command.run_id,
						command.request_sequence,
						command.attempt_count,
						command.transmission,
					]);
					let observed = pendingGoneSettlements.get(key);
					if (!observed) {
						const { journalBuild, journal, payload } = yield* readJournal(
							settlement,
							sql,
							retirement,
							entry,
							command,
						);
						if (journalBuild && journal._tag === "Absent") {
							yield* release({
								sessionId: retirement.sessionId,
								runId: command.run_id,
								runnerId: retirement.runnerId,
								commandId: command.command_id,
								transmission: command.transmission,
								reason: "JournalAbsent",
							});
							continue;
						}
						if (
							journal._tag === "Present" &&
							journal.state.status === "finished" &&
							!(
								isRecord(payload) && payload["nativeResumeFallback"] === true
							) &&
							(journal.state.result?.nativeResumeRejected ||
								isClaudeResumeRefused(
									journal.state.failure ?? journal.state.result?.error,
								))
						) {
							yield* release({
								sessionId: retirement.sessionId,
								runId: command.run_id,
								runnerId: retirement.runnerId,
								commandId: command.command_id,
								transmission: command.transmission,
								reason: "ResumeRejected",
							});
							continue;
						}
						const send: HeldSendRef = {
							sessionId: retirement.sessionId,
							runId: command.run_id,
							commandId: command.command_id,
							requestSequence: command.request_sequence,
							attempt: command.attempt_count,
							runnerId: retirement.runnerId,
							transmission: command.transmission,
						};
						const observedAt = clock.currentTimeMillisUnsafe();
						const answer =
							journal._tag === "Present" ? journal.state : undefined;
						const finished = answer?.status === "finished" ? answer : undefined;
						// A send the agent accepted lost its runner: process lost for every
						// StopReason (3.8 reason 2.3). An uncertain journal is process lost
						// under a deliberate stop; after an exit it, like missing or
						// unreadable evidence, remains delivery unknown (7.3).
						const reached =
							finished?.result?.status === "accepted" ||
							finished?.result?.status === "joined";
						if (
							finished &&
							(finished.failure || terminalTurnResult(finished.result))
						) {
							observed = {
								_tag: "journal_finished",
								send,
								answer: finished,
								observedAt,
							};
						} else if (
							reached ||
							(answer?.status === "uncertain" &&
								retirement.stopReason !== '{"_tag":"Exited"}')
						) {
							const reason: StopReason = yield* Schema.decodeUnknownEffect(
								Schema.fromJsonString(
									Schema.Union([
										Schema.Struct({
											_tag: Schema.Literals([
												"Explicit",
												"ProjectRemoved",
												"Idle",
												"Exited",
												"CandidateAbandoned",
											]),
										}),
										Schema.Struct({
											_tag: Schema.Literal("EndSession"),
											orphan: Schema.optionalKey(Schema.Literal(true)),
										}),
										Schema.Struct({
											_tag: Schema.Literal("Superseded"),
											successor: Schema.String,
										}),
									]),
								),
							)(retirement.stopReason);
							observed = { _tag: "process_lost", send, reason, observedAt };
						} else observed = { _tag: "delivery_unknown", send, observedAt };
						pendingGoneSettlements.set(key, observed);
					}
					yield* settlement.commit(observed);
					pendingGoneSettlements.delete(key);
					yield* settlement.wake(retirement.sessionId);
				}
				const owners = (sessionId: string) => sql<{
					runId: string;
				}>`SELECT DISTINCT owner.id AS runId
			FROM provider_runs requested JOIN provider_runs owner
			ON owner.id = COALESCE(requested.joined_into, requested.id) AND owner.session_id = requested.session_id
			WHERE requested.session_id = ${sessionId} AND owner.status IN ('pending', 'running')
			AND NOT EXISTS (SELECT 1 FROM provider_command_outbox command
				JOIN provider_runs send_run ON send_run.id = command.run_id AND send_run.session_id = command.session_id
				WHERE command.session_id = requested.session_id AND command.effect_type = 'send_turn'
				AND COALESCE(send_run.joined_into, send_run.id) = owner.id)
			AND owner.runner_id = ${retirement.runnerId}`;
				// Every retirement but the user's End ends its launched runs process
				// lost, an error as on main (3.8, 3.11). An orphan's EndSession
				// carries `orphan`, so only the user's End reads interrupted. A crash
				// keeps its failure code; an idle exit that commits Exited is
				// runner_stopped like every other stop (3.8 reason 2.3).
				const errorCode =
					retirement.stopReason === '{"_tag":"EndSession"}'
						? undefined
						: retirement.stopReason === '{"_tag":"Exited"}' &&
								!entry?.lifecycle.idleExiting
							? String(entry?.lifecycle.failure?.code ?? "provider_error")
							: "runner_stopped";
				// Claude's durable backstop: tool-linked child runs absent from memory.
				if (settlement.driverKind === "claude")
					yield* settleToolChildRuns(
						sql,
						retirement.sessionId,
						"Provider process stopped",
						(events) => sessionIngestion.ingestBatch(events),
					);
				yield* sessionIngestion.ingestBatch([], {
					settleRuns: {
						sessionId: retirement.sessionId,
						reason: "Provider process stopped",
						owners: owners(retirement.sessionId),
						...(errorCode ? { errorCode } : {}),
					},
				});
				return true;
			});
		const tick = (runnerId: string, retry = false, notice = false) =>
			Effect.gen(function* () {
				let retryPending = retry;
				let noticePending = notice;
				let state = get(runnerId);
				if (!("record" in state)) return;
				if (options.receipts) {
					const rows = yield* options.receipts.retirements([runnerId]);
					if (rows.rejected.length) return;
					if (rows.rows[0]) state = stoppedState(rows.rows[0]);
				}
				if (!("record" in state)) return;
				yield* options.committed(state.record);
				for (let step = 0; step < 5; step++) {
					if (!("record" in state) || state._tag === "Settled") return;
					const processes = yield* observeRunnerRetirement(
						state.record,
						options.processTable,
						options.owns(state.record),
					);
					const membership = decideRunnerKill(state.record, processes);
					const observed = membership.record;
					const row = rows.get(runnerId);
					let shutdown: ShutdownReady | undefined;
					// Phase-2 Stops can have signals but no retired_at yet. Normalize
					// that legacy intent so progress and pruning can update its row.
					if (state._tag === "Requested" && membership.membershipVerified)
						shutdown = yield* commitShutdownMembership(observed);
					else if (
						options.receipts &&
						(observed.members.length > state.record.members.length ||
							row?.retiredAt === null)
					) {
						yield* options.receipts.commitRetirement(observed);
						if (row?.retiredAt === null)
							rows.set(runnerId, { ...row, retiredAt: observed.retiredAt });
					}
					// Unknown membership delays the polite exit, but never extends the
					// durable Stop window. Recovery uses the same original deadline.
					if (
						state._tag === "Requested" &&
						!shutdown &&
						clock.currentTimeMillisUnsafe() >= stopWindowEnd(observed)
					)
						shutdown = {
							[shutdownReady]: true,
							record: observed,
							membership: "unverified",
						};
					state = { ...state, record: observed };
					const decision = decideRunnerStop(state, {
						_tag: "Observe",
						now: clock.currentTimeMillisUnsafe(),
						processes,
						retry: retryPending,
						notice: noticePending,
						...(shutdown ? { shutdown } : {}),
					});
					let record: RunnerRetirement = state.record;
					for (const action of decision.actions) {
						switch (action._tag) {
							case "SendShutdown":
								if (action.ready.membership === "unverified")
									yield* Effect.logWarning(
										`Runner Stop membership unverified: runnerId=${runnerId}`,
									);
								yield* options
									.shutdown(action.ready.record)
									.pipe(
										Effect.interruptible,
										Effect.timeout("1 second"),
										Effect.ignore,
									);
								break;
							case "Signal": {
								const killed: ReturnType<typeof decideRunnerKill> =
									yield* runRunnerKill(
										record,
										options.processTable,
										options.receipts,
										action.signal,
										processes,
									);
								record = killed.record;
								retryPending = false;
								break;
							}
							case "Settle":
								if (!(yield* settle(record))) return;
								// A run still held at the commit kept its send (6.11); Settle
								// ended it at Gone, so its send closes now.
								if (options.settlement)
									yield* options.settlement.closeSends(record.runnerId);
								break;
							case "Evict":
								yield* options.evict(record);
								break;
							case "Prune":
								yield* options.prune(record);
								break;
							case "Notice":
								if (!(yield* options.notice(record))) return false;
								noticePending = false;
								break;
						}
					}
					const next: RunnerStop =
						"record" in decision.state
							? {
									...decision.state,
									record: {
										...decision.state.record,
										members: record.members,
										signal: record.signal,
										signalLog: record.signalLog,
									},
								}
							: decision.state;
					if (
						"record" in next &&
						next._tag !== state._tag &&
						next._tag !== "Settled" &&
						options.receipts
					)
						yield* options.receipts.stopProgress(next.record);
					setStop(runnerId, next);
					if (
						next._tag === "Escalated" &&
						state._tag !== "Escalated" &&
						!processes.owned
					)
						yield* Effect.logWarning(
							`Runner Stop ended unsignalled: this config dir cannot show runner ${runnerId} is its own`,
						);
					if (
						next._tag === state._tag &&
						!decision.actions.some((action) => action._tag === "Signal")
					)
						return;
					state = next;
				}
				return true;
			});
		const safeTick = (runnerId: string, retry = false, notice = false) =>
			tick(runnerId, retry, notice).pipe(
				Effect.map((result) => result !== false),
				Effect.repeat({
					while: (complete) => !complete,
					schedule: runnerRetrySchedule,
				}),
				retryRunnerPersistence,
			);

		const watch = (runnerId: string) => {
			if (watching.has(runnerId)) return;
			watching.add(runnerId);
			runFork(
				Effect.gen(function* () {
					const startedAt = clock.currentTimeMillisUnsafe();
					let tickedAt = startedAt;
					let healthy = yield* safeTick(runnerId);
					let observeExit = true;
					let leaderObserved = false;
					const waitUntil = (until: number) =>
						Effect.gen(function* () {
							while (
								clock.currentTimeMillisUnsafe() < until &&
								get(runnerId)._tag !== "Settled"
							) {
								const current = get(runnerId);
								const leaderExit =
									observeExit && !leaderObserved && "record" in current
										? options.waitForExit?.(current.record)
										: undefined;
								// Cheap liveness only wakes a full pass. Identity and zombie
								// checks stay there, so the ps fallback never spawns while waiting.
								const exited = observeExit
									? Effect.gen(function* () {
											do {
												yield* Effect.sleep("250 millis");
												const state = get(runnerId);
												if (
													!("record" in state) ||
													knownPids(state.record).every(
														(pid) => !runnerPidAlive(pid),
													)
												)
													return;
											} while (true);
										}).pipe(Effect.as("absent" as const))
									: Effect.never;
								const changed = leaderExit
									? Effect.raceFirst(
											leaderExit.pipe(Effect.as("leader" as const)),
											exited,
										)
									: exited;
								const delay = Math.max(
									0,
									until - clock.currentTimeMillisUnsafe(),
								);
								const wake = yield* healthy
									? Effect.raceFirst(
											changed,
											Effect.sleep(delay).pipe(Effect.as("deadline" as const)),
										)
									: Effect.sleep(delay).pipe(Effect.as("deadline" as const));
								if (wake === "deadline") return;
								if (wake === "leader") leaderObserved = true;
								// An inconclusive full pass retries at its scheduled deadline.
								if (wake === "absent") observeExit = false;
								healthy = yield* safeTick(runnerId);
							}
						});
					while (
						get(runnerId)._tag === "Escalating" ||
						get(runnerId)._tag === "Requested"
					) {
						const current = get(runnerId);
						const leaderExit =
							"record" in current
								? options.waitForExit?.(current.record)
								: undefined;
						const termAt =
							"record" in current
								? current.record.signalLog.find(
										(attempt) =>
											attempt.signal === "SIGTERM" && attempt.at !== undefined,
									)?.at
								: undefined;
						const termRemaining =
							termAt !== undefined
								? termAt + 3_000 - clock.currentTimeMillisUnsafe()
								: 0;
						// Leave only after a tick that began past the durable window end,
						// so that tick decided Escalated.
						if (
							tickedAt >=
								("record" in current
									? stopWindowEnd(current.record)
									: startedAt + 4_000) &&
							termRemaining <= 0
						)
							break;
						const delay = healthy
							? leaderExit && termRemaining > 0
								? termRemaining
								: 250
							: Math.max(
									250,
									startedAt + 4_000 - clock.currentTimeMillisUnsafe(),
								);
						yield* waitUntil(clock.currentTimeMillisUnsafe() + delay);
						if (get(runnerId)._tag === "Settled") return;
						tickedAt = clock.currentTimeMillisUnsafe();
						healthy = yield* safeTick(runnerId);
					}
					for (const offset of [10_000, 30_000, 60_000]) {
						if (get(runnerId)._tag === "Settled") return;
						yield* waitUntil(startedAt + offset);
						if (get(runnerId)._tag === "Settled") return;
						healthy = yield* safeTick(runnerId, true);
					}
					let noticed = false;
					while (get(runnerId)._tag !== "Settled") {
						if (yield* safeTick(runnerId, false, !noticed)) noticed = true;
						if (get(runnerId)._tag === "Settled") return;
						yield* waitUntil(clock.currentTimeMillisUnsafe() + 60_000);
					}
				}).pipe(Effect.ensuring(Effect.sync(() => watching.delete(runnerId)))),
			);
		};
		const afterStop = (
			commit: Extract<StopCommit, { readonly _tag: "Requested" }>,
			waiters: Deferred.Deferred<"Requested" | "Ignored", SessionFailure>,
		) =>
			Effect.gen(function* () {
				const { record } = commit;
				// The committing transaction's rows replace the session's routing
				// cache before cleanup can release admission waiters.
				for (const row of rows.values())
					if (row.sessionId === record.sessionId) rows.delete(row.runnerId);
				for (const row of commit.session) rows.set(row.runnerId, row);
				setStop(record.runnerId, stoppedState(record));
				yield* options
					.committed(record)
					.pipe(
						Effect.catchCause((cause) =>
							Effect.logWarning(
								"Runner stop fence cleanup failed; retaining intent",
								cause,
							),
						),
					);
				yield* Deferred.succeed(waiters, "Requested");
				watch(record.runnerId);
				for (const candidate of commit.candidates) {
					setStop(candidate.runnerId, stoppedState(candidate));
					watch(candidate.runnerId);
				}
			});
		/**
		 * The one owner of a Stop commit. A store fault leaves the runner
		 * Committing and re-runs the whole commit after the 4.8 backoff. Only a
		 * per-row decode or identity rejection, a refused swap or a defect fails
		 * the waiters.
		 */
		const commitWorker = (
			target: StopTarget,
			reason: StopReason,
			waiters: Deferred.Deferred<"Requested" | "Ignored", SessionFailure>,
		) =>
			Effect.gen(function* () {
				for (let attempt = 1; ; attempt++) {
					const result = yield* Effect.exit(
						Effect.gen(function* () {
							const sql = options.settlement?.sql;
							// A deleted session deleted its runs, so its stop carries no
							// release and needs no session-scoped commit.
							const deleted =
								sql !== undefined &&
								(yield* sql`SELECT id FROM sessions WHERE id = ${target.sessionId}`)
									.length === 0;
							if (!options.commitStop || !options.receipts || deleted)
								return {
									stop: yield* commitStop(target, reason, false),
									released: [],
								};
							// The evidence is read before the transaction, again on each
							// retry (4.5, 6.3).
							return yield* options.commitStop(
								target,
								options.receipts.requestStopMutation(target, reason),
								yield* journalAbsent(target),
							);
						}).pipe(
							Effect.uninterruptible,
							Effect.provideService(Scheduler.PreventSchedulerYield, true),
						),
					);
					if (Exit.isSuccess(result)) {
						const { stop, released } = result.value;
						if (stop._tag === "Requested") {
							// The handle leaves the runner before cleanup can fail its waiters.
							for (const input of released)
								yield* options.released?.(input) ?? Effect.void;
							return yield* afterStop(stop, waiters);
						}
						setStop(target.runnerId, { _tag: "Running" });
						return yield* Deferred.succeed(waiters, "Ignored");
					}
					const cause = Option.getOrUndefined(
						Failure.firstFailure(result.cause),
					);
					if (
						reason._tag === "Superseded" ||
						cause === undefined ||
						cause instanceof RunnerRetirementDecodeError ||
						cause instanceof RunnerSlotError
					) {
						setStop(target.runnerId, { _tag: "Running" });
						yield* Effect.logError(
							`Runner stop commit rejected: runnerId=${target.runnerId}`,
							result.cause,
						);
						return yield* Deferred.fail(
							waiters,
							runnerFailure("stop runner", result.cause),
						);
					}
					yield* Effect.logWarning(
						`Runner stop commit failed; retrying: runnerId=${target.runnerId} attempt=${attempt}`,
						result.cause,
					);
					yield* Effect.sleep(sendRetryBackoff(attempt));
				}
			}).pipe(Effect.onInterrupt(() => Deferred.interrupt(waiters)));
		/** Registers a Stop intent; the reconciler scope owns its commit. */
		const registerStop = (target: StopTarget, reason: StopReason) => {
			const waiters = Deferred.makeUnsafe<
				"Requested" | "Ignored",
				SessionFailure
			>();
			setStop(target.runnerId, { _tag: "Committing", waiters });
			runFork(commitWorker(target, reason, waiters));
			return waiters;
		};
		/**
		 * Registers the intent before yielding. Cancelling a caller cancels only
		 * its wait; the reconciler scope owns the commit.
		 */
		const requestStop = (
			target: StopTarget,
			reason: StopReason = { _tag: "Explicit" },
		): Effect.Effect<"Requested" | "Ignored", SessionFailure> =>
			Effect.gen(function* () {
				while (true) {
					const current = get(target.runnerId);
					if (current._tag === "Committing") {
						// After Ignored a joiner commits its own reason.
						yield* Deferred.await(current.waiters);
						continue;
					}
					if (current._tag !== "Running") {
						// A repeated swap is checked against the committed row.
						if (reason._tag === "Superseded")
							yield* commitStop(target, reason, false).pipe(
								Effect.mapError((cause) => runnerFailure("stop runner", cause)),
							);
						return "Requested";
					}
					const waiters = registerStop(target, reason);
					// The swap's caller must learn whether its promotion committed.
					return yield* reason._tag === "Superseded"
						? Effect.uninterruptible(Deferred.await(waiters))
						: Deferred.await(waiters);
				}
			});
		/**
		 * A write fiber's release (4.5). An exiting or retiring refusal joins the
		 * runner's Committing stop, or raises one while Running (6.4); it never
		 * sets Committing itself. Once the stop leaves Committing the release
		 * commits; it is stale when that stop's commit carried it, and raises no
		 * second stop.
		 */
		const release = (input: RunRelease): Effect.Effect<void, SessionFailure> =>
			Effect.uninterruptible(
				Effect.gen(function* () {
					const persistRelease = options.release;
					if (!persistRelease)
						return yield* Effect.fail(
							runnerFailure(
								"release run",
								"Release persistence is unavailable",
							),
						);
					const reason: StopReason | undefined =
						input.reason === "Refused"
							? input.refusalReason === "exiting"
								? { _tag: "Idle" }
								: input.refusalReason === "retiring"
									? { _tag: "Exited" }
									: undefined
							: undefined;
					const current = get(input.runnerId);
					if (reason && current._tag === "Committing")
						yield* Effect.exit(Deferred.await(current.waiters));
					else if (reason && current._tag === "Running") {
						// Durable role changes need not have reached the route cache.
						const row =
							rows.get(input.runnerId) ??
							(options.receipts &&
								(yield* options.receipts.runners(input.sessionId).pipe(
									Effect.map(({ rows }) =>
										rows.find(
											(candidate) =>
												candidate.runnerId === input.runnerId &&
												candidate.retiredAt === null,
										),
									),
									Effect.orElseSucceed(() => undefined),
								)));
						if (row)
							yield* Effect.exit(requestStop({ ...row, members: [] }, reason));
					}
					const committed = yield* persistRelease(input);
					if (committed.released)
						yield* options.released?.(input) ?? Effect.void;
				}),
			);
		return {
			state: get,
			/** The next Stop state write or wake, captured when called. */
			changed: () => Deferred.await(stopChanged),
			/** Wakes the gate's waiters when a hold ends without a Stop write. */
			wake,
			serving,
			register: (
				runnerId: string,
				identity: RunnerCursorIdentity,
				role: RunnerRow["role"],
			): Effect.Effect<"Registered" | "Lost", StoreFault> =>
				Effect.gen(function* () {
					if (options.receipts) {
						const registered = yield* options.receipts.register(
							runnerId,
							identity,
							role,
						);
						if (registered === "Lost") return "Lost";
						yield* refreshRows();
						return "Registered";
					} else {
						const current = serving(identity.sessionId);
						if (
							(role === "serving" &&
								current !== undefined &&
								current !== runnerId) ||
							(role === "candidate" && current === undefined)
						)
							return "Lost";
					}
					rows.set(runnerId, {
						runnerId,
						sessionId: identity.sessionId,
						driverKind: identity.driverKind ?? "claude",
						identity:
							identity.pid !== undefined && identity.startTime !== undefined
								? {
										tag: "Verified",
										pid: identity.pid,
										startTime: identity.startTime,
										...(identity.startKey === undefined
											? {}
											: { startKey: identity.startKey }),
									}
								: {
										tag: "Unverifiable",
										...(identity.pid === undefined
											? {}
											: { pid: identity.pid }),
									},
						reaper: identity.reaper,
						role,
						retiredAt: null,
						sequence: 0,
					});
					return "Registered";
				}).pipe(Effect.mapError(toStoreFault)),
			holdRun: (
				sessionId: string,
				runId: string,
				commandId: string,
			): Effect.Effect<Hold, StoreFault> =>
				options.holdRun
					? options.holdRun(sessionId, runId, commandId)
					: Effect.suspend(() => {
							const holder = serving(sessionId);
							return Effect.succeed<Hold>(
								holder === undefined
									? { _tag: "Unserved", predecessor: Option.none() }
									: { _tag: "Held", runner: holder, transmission: 1 },
							);
						}),
			requestStop,
			release,
			recover: (
				/** The runners whose live host the registry locates. */
				located?: ReadonlySet<string>,
				recoverable?: (row: {
					readonly sessionId: string;
					readonly driverKind: string;
				}) => Effect.Effect<boolean, SessionFailure>,
			) =>
				Effect.gen(function* () {
					const recovered = yield* refreshRows();
					const retirements = yield* options.receipts?.retirements(
						recovered.rows.map((row) => row.runnerId),
					) ?? Effect.succeed({ rows: [], rejected: [] });
					const observed = options.processTable.identify(
						recovered.rows.flatMap((row) =>
							row.identity.pid === undefined ? [] : [row.identity.pid],
						),
					);
					for (const record of retirements.rows) {
						if (recoverable && !(yield* recoverable(record))) continue;
						if (get(record.runnerId)._tag !== "Running") continue;
						setStop(record.runnerId, stoppedState(record));
						watch(record.runnerId);
					}
					// Startup registers these intents and does not wait on their
					// commits; a busy store must not hold up reattachment.
					for (const row of recovered.rows) {
						if (recoverable && !(yield* recoverable(row))) continue;
						if (row.retiredAt !== null || get(row.runnerId)._tag !== "Running")
							continue;
						if (row.role === "candidate")
							registerStop(
								{ ...row, members: [] },
								{ _tag: "CandidateAbandoned" },
							);
						else if (hostExited(row, observed, located))
							registerStop({ ...row, members: [] }, { _tag: "Exited" });
					}
					return {
						rows: [...rows.values()],
						rejected: [...recovered.rejected, ...retirements.rejected],
					};
				}),
			awaitStop: (runnerId: string, target: "Escalated" | "Settled") =>
				Effect.gen(function* () {
					const observe = Effect.suspend(() => {
						const state = get(runnerId);
						return state._tag === "Committing"
							? Deferred.await(state.waiters).pipe(
									Effect.map(() => get(runnerId)),
								)
							: Effect.succeed(state);
					});
					const until = (done: (state: RunnerStop) => boolean) =>
						Effect.gen(function* () {
							while (true) {
								const changed = stopChanged;
								const state = yield* observe;
								if (done(state)) return state;
								yield* Deferred.await(changed);
							}
						});
					const wait = until(
						(state) =>
							state._tag === "Settled" ||
							(target === "Escalated" &&
								(state._tag === "Escalated" || state._tag === "Gone")),
					).pipe(Effect.asVoid);
					if (target === "Settled") return yield* wait;
					const state = yield* until(
						(state) => state._tag !== "Running" && state._tag !== "Committing",
					);
					if ("record" in state) {
						const deadline = stopWindowEnd(state.record);
						// Escalation retries cannot extend the normal Stop window.
						return yield* wait.pipe(
							Effect.timeoutOption(
								Math.max(0, deadline - clock.currentTimeMillisUnsafe()),
							),
							// A scoped caller must let Requested send shutdown before it
							// releases the watcher. A dead watcher gets one further Stop
							// window, then fails explicitly instead of reporting success.
							Effect.andThen(
								until((current) => current._tag !== "Requested").pipe(
									Effect.asVoid,
									Effect.timeoutOrElse({
										duration: "4 seconds",
										orElse: () =>
											Effect.fail(
												runnerFailure("stop runner", {
													code: "runner_stop_timeout",
													message: `Runner Stop did not leave Requested: runnerId=${runnerId}`,
												}),
											),
									}),
								),
							),
						);
					}
					return yield* wait;
				}),
		};
	});

type ReconcilerOptions = Parameters<typeof makeRunnerStopReconciler>[0];

/** The attachment a grant was read for; adoption moves only the latest one. */
export interface RunnerAttachment {
	readonly runnerId: string;
}

/**
 * Retirement owns process authority and every runner stop: the reconciler,
 * the grants an entry and its latest attachment write with, the End command a
 * stop keeps, and the manager's recovery and closing flags.
 */
export const makeRunnerRetirement = (
	options: Omit<
		ReconcilerOptions,
		"committed" | "waitForExit" | "settlement" | "owns"
	> & {
		readonly driverKind: string;
		readonly settlement: Omit<
			NonNullable<ReconcilerOptions["settlement"]>,
			"driverKind" | "entry"
		>;
		readonly sessionCommit: (sessionId: string) => Effect.Effect<
			{
				readonly commit: Pick<CommitAndSignal, "committed">;
				readonly lifecycle: Pick<
					ReturnType<typeof makeRunnerRunLifecycle>,
					"releaseRun" | "commitStop"
				>;
			},
			unknown
		>;
		readonly close: {
			readonly lock: Semaphore.Semaphore;
			readonly sends: Effect.Effect<void>;
			readonly detach: (entry: RunnerChild) => void;
		};
	},
) =>
	Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const authority = yield* makeRunnerAuthority<RunnerChild>(
			options.receipts,
			(runnerId) => retirementOf(runnerId),
		);
		const grants = new WeakMap<RunnerChild | RunnerAttachment, Grant>();
		const attachments = new WeakMap<RunnerChild, RunnerAttachment>();
		const endCommands = new Map<string, string>();
		const recoveredRunnerIds = new Set<string>();
		// The transmission each held run may write, until its release commits,
		// and the write evidence a stop's read takes (4.5): whether this daemon
		// wrote it, and its connection's refusal reader.
		const currentHolds = new Map<
			string,
			{
				readonly runner: string;
				readonly transmission: number;
				written?: () => RunRelease["refusalReason"];
			}
		>();
		const releases = yield* PubSub.unbounded<RunRelease>();
		const holdKey = (
			run: Pick<OwnerSend, "sessionId" | "runId" | "commandId">,
		) => JSON.stringify([run.sessionId, run.runId, run.commandId]);
		let recovering = false;
		let closing = false;
		const retirementOf = (runnerId: string): RunnerRetirement | undefined => {
			const state = stops.state(runnerId);
			return "record" in state ? state.record : undefined;
		};
		const identityFor = (entry: RunnerChild): RunnerIdentity<RunnerChild> => {
			const retirement = retirementOf(entry.runnerId);
			return {
				runnerId: entry.runnerId,
				sessionId: entry.sessionId,
				driverKind: options.driverKind,
				pid: entry.pid ?? entry.child?.pid,
				startTime: entry.startTime,
				startKey: entry.startKey,
				reaper: entry.reaper,
				members: retirement?.members ?? [],
				signalLog: retirement?.signalLog ?? [],
				registeredAt: entry.registeredAt ?? 0,
				socketPath: entry.socketPath,
				attachmentId: entry.attachmentId,
				signalled: retirement !== undefined && retirement.signal.tag !== "None",
				signal: retirement?.signal ?? { tag: "None" },
				entry,
			};
		};
		const retirementForIdentity = (
			identity: RunnerIdentity<RunnerChild>,
		): RunnerRetirement =>
			retirementOf(identity.runnerId) ?? {
				runnerId: identity.runnerId,
				sessionId: identity.sessionId,
				driverKind: identity.driverKind,
				identity:
					identity.pid !== undefined && identity.startTime !== undefined
						? {
								tag: "Verified",
								pid: identity.pid,
								startTime: identity.startTime,
								...(identity.startKey === undefined
									? {}
									: { startKey: identity.startKey }),
							}
						: {
								tag: "Unverifiable",
								...(identity.pid === undefined ? {} : { pid: identity.pid }),
							},
				reaper: identity.reaper,
				members: identity.members,
				signalLog: identity.signalLog,
				signal: identity.signal,
				retirement: { tag: "Watching" },
				retiredAt: clock.currentTimeMillisUnsafe(),
				stopReason: "runner retired",
			};
		const retirementFor = (entry: RunnerChild): RunnerRetirement =>
			retirementForIdentity(identityFor(entry));
		const entryOf = (runnerId: string) =>
			authority.records.get(runnerId)?.identity.entry;
		// Ownership never changes, so a proof outlives the leader and files it read.
		const owned = new Set<string>();
		const stops: Effect.Success<ReturnType<typeof makeRunnerStopReconciler>> =
			yield* makeRunnerStopReconciler({
				...options,
				owns: ({ runnerId, identity }) => {
					if (
						!owned.has(runnerId) &&
						entryOf(runnerId)?.child === undefined &&
						!runnerOwnedBy(
							options.settlement.configDir,
							{ runnerId, pid: identity.pid },
							options.processTable,
						)
					)
						return false;
					owned.add(runnerId);
					return true;
				},
				settlement: {
					...options.settlement,
					driverKind: options.driverKind,
					entry: entryOf,
				},
				commitStop: (target, mutation, journalAbsent) =>
					Effect.gen(function* () {
						// The evidence read (4.5): each of this daemon's holds on the
						// runner, written or not, with the refusal its connection read.
						// The closed gate keeps the set fixed while this stop commits.
						const read = new Map(
							[...currentHolds]
								.filter(([, hold]) => hold.runner === target.runnerId)
								.map(([key, hold]) => [
									key,
									{
										transmission: hold.transmission,
										written: hold.written !== undefined,
										refusal: hold.written?.(),
									},
								]),
						);
						const { lifecycle } = yield* options.sessionCommit(
							target.sessionId,
						);
						return yield* lifecycle.commitStop(
							mutation,
							target.runnerId,
							(
								held,
							): Pick<RunRelease, "reason" | "refusalReason"> | undefined => {
								const key = holdKey(held);
								const evidence = read.get(key);
								const live = currentHolds.get(key);
								if (evidence?.transmission === held.transmission) {
									if (evidence.refusal)
										return {
											reason: "Refused",
											refusalReason: evidence.refusal,
										};
									if (!evidence.written) return { reason: "NotSent" };
								} else if (
									live?.runner === target.runnerId &&
									live.transmission === held.transmission &&
									!live.written
								)
									// Held after the read: the closed gate kept it unwritten.
									return { reason: "NotSent" };
								// Possibly written, or an earlier daemon's hold, which waits
								// for adoption's hello or the journal.
								return journalAbsent.has(
									JSON.stringify([held.runId, held.transmission]),
								)
									? { reason: "JournalAbsent" }
									: undefined;
							},
						);
					}),
				waitForExit: (retirement) => {
					const child = entryOf(retirement.runnerId)?.child;
					if (!child || child.exitCode !== null || child.signalCode !== null)
						return undefined;
					return Effect.callback<void>((resume) => {
						if (child.exitCode !== null || child.signalCode !== null) {
							resume(Effect.void);
							return;
						}
						const exited = () => resume(Effect.void);
						child.once("exit", exited);
						return Effect.sync(() => {
							child.off("exit", exited);
						});
					});
				},
				committed: (retirement) =>
					Effect.gen(function* () {
						const record = authority.records.get(retirement.runnerId);
						const entry = record?.identity.entry;
						if (entry) {
							Entry.transition(entry, { _tag: "Stop" });
							authority.captureBeforeRevoke(entry.runnerId, identityFor(entry));
						}
						authority.recordRetirement(retirement);
						if (!entry)
							log.warn(
								`Retired surviving runner ${retirement.runnerId} for session ${retirement.sessionId}`,
							);
						if (record && record.tag._tag !== "Retired")
							yield* authority.revoke(record.grant, "retired");
						// A swap's promote closes old's scope after upgrade-activate (6.9).
						if (
							entry &&
							!retirement.stopReason?.startsWith('{"_tag":"Superseded"')
						)
							yield* Entry.close(entry);
					}),
				prune: (retirement) =>
					options.prune(retirement).pipe(
						Effect.andThen(
							Effect.sync(() => {
								endCommands.delete(retirement.runnerId);
								recoveredRunnerIds.delete(retirement.runnerId);
								authority.forget(retirement.runnerId);
								// A hold ended without a release (settled, joined, deleted)
								// leaves its entry until its runner is pruned.
								for (const [key, hold] of currentHolds)
									if (hold.runner === retirement.runnerId)
										currentHolds.delete(key);
								stops.wake();
							}),
						),
					),
			});
		return {
			...stops,
			get records() {
				return authority.records;
			},
			/** The serving runner's entry, else the one still starting unbound. */
			currentEntry: (sessionId: string) => {
				const serving = stops.serving(sessionId);
				if (serving) return authority.records.get(serving)?.identity.entry;
				for (const record of authority.records.values())
					if (
						record.identity.sessionId === sessionId &&
						record.tag._tag === "Starting" &&
						record.identity.entry?.pid === undefined &&
						!record.identity.entry?.lifecycle.candidate
					)
						return record.identity.entry;
				return undefined;
			},
			pidAlive: (
				pid: number,
				start?: Pick<RunnerCursorIdentity, "startTime" | "startKey">,
			) => {
				const current = options.processTable.identify([pid]).get(pid);
				return sameProcess({ pid, ...start }, current) !== "gone";
			},
			processTable: options.processTable,
			/** Recovery restores live authority to durable serving rows only. */
			adopt: (identities: Parameters<typeof authority.adopt>[0]) =>
				authority
					.adopt(identities, "live")
					.pipe(Effect.map(({ grants: adopted }) => adopted)),
			guarded: authority.guarded,
			observe: authority.observe,
			detach: authority.detach,
			identityFor,
			retirementFor,
			retirementForIdentity,
			/** Adopts the entry and moves its grant to the entry's latest attachment. */
			adoptEntry: (entry: RunnerChild, phase: "starting" | "live") =>
				authority.adopt([identityFor(entry)], phase).pipe(
					Effect.mapError((cause) => runnerFailure("adopt runner", cause)),
					Effect.flatMap(({ grants: adopted }) => {
						const grant = adopted.get(entry.runnerId);
						const attachment = attachments.get(entry);
						for (const holder of attachment ? [entry, attachment] : [entry])
							if (grant) grants.set(holder, grant);
							else grants.delete(holder);
						return grant
							? Effect.void
							: Effect.fail(
									runnerFailure("adopt runner", "Runner authority was revoked"),
								);
					}),
				),
			/** A new attachment writes with the entry's grant until a later adoption. */
			attach: (entry: RunnerChild): RunnerAttachment => {
				const attachment = { runnerId: entry.runnerId };
				const grant = grants.get(entry);
				if (grant) grants.set(attachment, grant);
				attachments.set(entry, attachment);
				return attachment;
			},
			grantOf: (holder: RunnerChild | RunnerAttachment) => grants.get(holder),
			stopRunner: (
				entry: RunnerChild,
				exceptCommandId?: string,
				intent: "stop" | "failure" = "stop",
				reason: StopReason = {
					_tag: intent === "failure" ? "Exited" : "Explicit",
				},
			): Effect.Effect<void, SessionFailure> =>
				Effect.gen(function* () {
					if (intent === "failure")
						yield* entry.outputs.withPermits(1)(Effect.void);
					if (exceptCommandId) endCommands.set(entry.runnerId, exceptCommandId);
					const stop = yield* stops
						.requestStop(retirementFor(entry), reason)
						.pipe(
							Effect.tapError(() =>
								Effect.sync(() => {
									if (exceptCommandId) endCommands.delete(entry.runnerId);
								}),
							),
						);
					if (stop === "Requested")
						yield* stops.awaitStop(entry.runnerId, "Escalated");
				}),
			/** The End command a runner's stop keeps answering, until it is pruned. */
			endCommand: (runnerId: string) => endCommands.get(runnerId),
			recoveredRunnerIds: recoveredRunnerIds as ReadonlySet<string>,
			/** Without a store a hold is in memory only, so it is current at once. */
			holdRun: options.holdRun
				? stops.holdRun
				: (sessionId: string, runId: string, commandId: string) =>
						stops.holdRun(sessionId, runId, commandId).pipe(
							Effect.tap((hold) =>
								Effect.sync(() => {
									if (hold._tag === "Held")
										currentHolds.set(holdKey({ sessionId, runId, commandId }), {
											runner: hold.runner,
											transmission: hold.transmission,
										});
								}),
							),
						),
			/** The lifecycle's writers: the hold sets, its rollback undoes the set, a release deletes. */
			holds: {
				held: (
					run: Pick<OwnerSend, "sessionId" | "runId" | "commandId">,
					runner: string,
					transmission: number,
				) => {
					const key = holdKey(run);
					const hold = { runner, transmission };
					currentHolds.set(key, hold);
					// Identity, not transmission: a later hold may reuse an uncommitted number.
					return () => {
						if (currentHolds.get(key) !== hold) return;
						currentHolds.delete(key);
						stops.wake();
					};
				},
				released: (input: RunRelease) =>
					Effect.suspend(() => {
						const key = holdKey(input);
						if (currentHolds.get(key)?.transmission === input.transmission) {
							currentHolds.delete(key);
							stops.wake();
						}
						return PubSub.publish(releases, input);
					}).pipe(Effect.asVoid),
			},
			currentHold: (
				run: Pick<OwnerSend, "sessionId" | "runId" | "commandId">,
			) => currentHolds.get(holdKey(run))?.transmission,
			/** The write gate (4.4): a held frame writes only while its runner's stop is Running. */
			gate: {
				/** Called in the write's synchronous step; `take` is the write permission. */
				write: (
					run: Pick<OwnerSend, "sessionId" | "runId" | "commandId">,
					transmission: number,
					take: () => boolean,
					refusal: () => RunRelease["refusalReason"],
				) => {
					const hold = currentHolds.get(holdKey(run));
					if (
						hold?.transmission !== transmission ||
						stops.state(hold.runner)._tag !== "Running" ||
						!take()
					)
						return false;
					hold.written = refusal;
					return true;
				},
				/** True once the runner is Running again, false once the hold ended. */
				reopened: (
					run: Pick<OwnerSend, "sessionId" | "runId" | "commandId">,
					transmission: number,
				) =>
					Effect.gen(function* () {
						while (true) {
							const changed = stops.changed();
							const hold = currentHolds.get(holdKey(run));
							if (hold?.transmission !== transmission) return false;
							if (stops.state(hold.runner)._tag === "Running") return true;
							yield* changed;
						}
					}),
			},
			/** Every committed release, for the feeder's re-enqueue only. */
			releases,
			/** Settles the send as failed; a held send is released in the same commit. */
			refuse: (input: OwnerSend, failure: SessionFailure, held?: Held) => {
				const {
					sql,
					commit: commitSettlement,
					wake: wakeReactor,
				} = options.settlement;
				const observedAt = clock.currentTimeMillisUnsafe();
				return Effect.gen(function* () {
					if (!sql) return;
					yield* retrySettlementWrite(
						Effect.gen(function* () {
							const [row] = yield* sql<{
								request_sequence: number;
								attempt_count: number;
							}>`SELECT request_sequence, attempt_count FROM provider_command_outbox
							WHERE session_id = ${input.sessionId} AND run_id = ${input.runId} AND command_id = ${input.commandId}
							AND (${input.requestSequence ?? null} IS NULL OR request_sequence = ${input.requestSequence ?? null})
							AND (${input.attempt ?? null} IS NULL OR attempt_count = ${input.attempt ?? null}) ORDER BY request_sequence DESC LIMIT 1`;
							if (!row) return;
							if (!held)
								return yield* commitSettlement({
									_tag: "failed",
									observedAt,
									failure,
									send: {
										...input,
										requestSequence: row.request_sequence,
										attempt: row.attempt_count,
									},
								});
							// A held send is released unwritten and settled in one commit, so
							// its ref is unheld even when the input was built by a release.
							const { lifecycle } = yield* options.sessionCommit(
								input.sessionId,
							);
							yield* lifecycle.releaseRun(
								{
									sessionId: input.sessionId,
									runId: input.runId,
									commandId: input.commandId,
									runnerId: held.runner,
									transmission: held.transmission,
									reason: "NotSent",
								},
								{
									_tag: "failed",
									observedAt,
									failure,
									send: {
										sessionId: input.sessionId,
										runId: input.runId,
										commandId: input.commandId,
										requestSequence: row.request_sequence,
										attempt: row.attempt_count,
									},
								},
							);
						}),
					);
					yield* wakeReactor(input.sessionId);
				}).pipe(
					Effect.mapError((cause) =>
						runnerFailure("settle start refusal", cause),
					),
				);
			},
			awaitRun: (
				input: Pick<OwnerSend, "sessionId" | "runId" | "commandId">,
				includeCoverage = false,
			) =>
				Effect.gen(function* () {
					const { sql } = options.settlement;
					if (!sql) return yield* Effect.never;
					let ordinal = 0;
					while (true) {
						const snapshot = yield* Effect.result(
							Effect.gen(function* () {
								const { commit } = yield* options.sessionCommit(
									input.sessionId,
								);
								const changed = commit.committed();
								// A joined steer lives as long as its owner's Run (4.1; CONTRACT 1413), and
								// its send until its own command settles: a recall settles the steer alone
								// and leaves its owner's Run open (CONTRACT 1625-1632, 2021-2025).
								const [run] = yield* sql<{
									status: string;
									steerSettled: number;
								}>`SELECT owner.status, requested.joined_into IS NOT NULL AND NOT EXISTS (
										SELECT 1 FROM provider_command_outbox command
										WHERE command.session_id = requested.session_id AND command.run_id = requested.id
											AND command.command_id = ${input.commandId} AND command.effect_type = 'send_turn'
											AND command.status = 'running') AS steerSettled
									FROM provider_runs requested JOIN provider_runs owner
									ON owner.id = COALESCE(requested.joined_into, requested.id) AND owner.session_id = requested.session_id
									WHERE requested.id = ${input.runId} AND requested.session_id = ${input.sessionId}`;
								const ended =
									!run ||
									!["pending", "running"].includes(run.status) ||
									run.steerSettled === 1 ||
									(includeCoverage &&
										(yield* stopCovers(sql, input.sessionId, input.runId)));
								return { ended, changed };
							}),
						);
						if (snapshot._tag === "Failure") {
							const fault = toStoreFault(snapshot.failure);
							if (fault._tag === "StoreRejected") return yield* fault;
							yield* Effect.sleep(sendRetryBackoff(++ordinal));
							continue;
						}
						ordinal = 0;
						if (snapshot.success.ended) return;
						yield* snapshot.success.changed;
					}
				}),
			clean: (runnerId: string) =>
				Effect.gen(function* () {
					if (!options.receipts) return;
					const { rows } = yield* options.receipts.runners();
					const row = rows.find((candidate) => candidate.runnerId === runnerId);
					if (!row) return;
					// The reconciler owns an unavailable commit; this waits for it.
					yield* stops.requestStop(
						{ ...row, members: [] },
						{ _tag: "CandidateAbandoned" },
					);
				}).pipe(Effect.mapError(toStoreFault)),
			park: (predecessor: {
				readonly runner: string;
				readonly until: number;
			}) => {
				const window = Effect.sleep(
					Math.max(0, predecessor.until - clock.currentTimeMillisUnsafe()),
				);
				// The Stop state is read once, here. Only a Stop in progress has an
				// end to await. An unloaded (Running), legacy (already Escalated) or
				// ended (Gone, Settled) predecessor holds the gate until its window
				// ends; awaiting it would poll or return at once and re-step. A
				// rejected commit fails only the Stop's waiters, so the window ends
				// the park.
				const stop = stops.state(predecessor.runner)._tag;
				return stop === "Requested" ||
					stop === "Escalating" ||
					stop === "Committing"
					? Effect.raceFirst(
							stops
								.awaitStop(predecessor.runner, "Escalated")
								.pipe(Effect.catch(() => Effect.never)),
							window,
						)
					: window;
			},
			recover: (
				...scope: Parameters<typeof stops.recover>
			): ReturnType<typeof stops.recover> =>
				stops.recover(...scope).pipe(
					Effect.tap((recovered) =>
						Effect.sync(() => {
							for (const row of recovered.rows)
								recoveredRunnerIds.add(row.runnerId);
						}),
					),
				),
			/** A whole-manager recovery holds back upgrades until it exits. */
			recovering: <A, E, R>(
				sessionIds: ReadonlySet<string> | undefined,
				body: Effect.Effect<A, E, R>,
			): Effect.Effect<A, E, R> =>
				sessionIds
					? body
					: Effect.suspend(() => {
							recovering = true;
							return body;
						}).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									recovering = false;
								}),
							),
						),
			get inRecovery() {
				return recovering;
			},
			get closing() {
				return closing;
			},
			shutdown: options.close.lock
				.withPermits(1)(
					Effect.gen(function* () {
						closing = true;
						const entries = [...authority.records.values()].flatMap((record) =>
							record.identity.entry && record.tag._tag !== "Retired"
								? [record.identity.entry]
								: [],
						);
						for (const entry of entries) Entry.notifyEntry(entry);
						yield* options.close.sends;
						const release = Effect.forEach(
							entries,
							(entry) =>
								Entry.close(
									entry,
									Cause.fail(
										runnerFailure("shutdown", "Runners are shutting down"),
									),
								),
							{ discard: true },
						);
						return yield* Effect.forEach(
							entries,
							(entry) => Effect.sync(() => options.close.detach(entry)),
							{ discard: true, concurrency: 4 },
						).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									for (const runnerId of authority.records.keys())
										authority.forget(runnerId);
								}),
							),
							Effect.ensuring(release),
						);
					}),
				)
				.pipe(Effect.uninterruptible),
		};
	});

export interface RunnerRetirementObservation {
	/** Only a runner this daemon can show is its own is ever signalled (o9z26). */
	readonly owned: boolean;
	readonly processes: ReadonlyMap<number, Observed>;
	readonly group: readonly RunnerMember[] | undefined;
}

export const observeRunnerRetirement = (
	record: RunnerRetirement,
	table: ProcessTable,
	owned: boolean,
): Effect.Effect<RunnerRetirementObservation> =>
	table
		.observe({
			pgid: record.identity.pid ?? 0,
			pids: [
				...(record.identity.pid === undefined ? [] : [record.identity.pid]),
				...(record.reaper ? [record.reaper.pid] : []),
				...record.members.map((member) => member.pid),
			],
		})
		.pipe(Effect.map((observation) => ({ ...observation, owned })));

/** Membership only grows while a verified identity pins the original group. */
export const decideRunnerKill = (
	record: RunnerRetirement,
	observation: RunnerRetirementObservation,
	signal?: "SIGTERM" | "SIGKILL",
) => {
	const leader =
		record.identity.tag === "Verified" ? record.identity : undefined;
	const pins = (member: RunnerMember | undefined) => {
		if (!member || record.identity.pid === undefined) return false;
		const current = observation.processes.get(member.pid);
		return (
			current?.state === "running" &&
			sameProcess(member, current) === "same" &&
			current.pgid === record.identity.pid
		);
	};
	const pinned =
		pins(leader) || pins(record.reaper) || record.members.some(pins);
	const members = mergeRunnerMembers(
		record.members,
		leader
			? [
					{
						pid: leader.pid,
						startTime: leader.startTime,
						...(leader.startKey === undefined
							? {}
							: { startKey: leader.startKey }),
					},
				]
			: [],
		record.reaper ? [record.reaper] : [],
		pinned ? (observation.group ?? []) : [],
	);
	const leaderTracked = members.some(
		(member) => member.pid === record.identity.pid,
	);
	const gone =
		members.every(
			(member) =>
				sameProcess(member, observation.processes.get(member.pid)) === "gone",
		) &&
		(leaderTracked ||
			(record.identity.pid === undefined && members.length === 0) ||
			(record.identity.pid !== undefined &&
				["gone", "zombie"].includes(
					observation.processes.get(record.identity.pid)?.state ?? "unknown",
				)));
	const next: RunnerRetirement = { ...record, members };
	const signals: {
		readonly signal: "SIGTERM" | "SIGKILL";
		readonly target: number;
		readonly members: readonly RunnerMember[];
	}[] = [];
	if (signal && !gone && observation.owned) {
		if (pinned && record.identity.pid !== undefined)
			signals.push({
				signal,
				target: -record.identity.pid,
				members: observation.group ?? members,
			});
		else
			for (const member of members) {
				const current = observation.processes.get(member.pid);
				if (
					record.reaper?.pid === member.pid &&
					sameProcess(record.reaper, current) === "same" &&
					!pins(record.reaper)
				)
					continue;
				if (sameProcess(member, current) === "same")
					signals.push({ signal, target: member.pid, members: [member] });
			}
	}
	const membershipVerified =
		(!pinned || observation.group !== undefined) &&
		[
			...(record.identity.pid === undefined ? [] : [record.identity.pid]),
			...members.map((member) => member.pid),
		].every((pid) => {
			const seen = observation.processes.get(pid);
			return (
				seen !== undefined &&
				seen.state !== "unknown" &&
				(seen.state !== "running" || seen.pgid !== undefined)
			);
		});
	return { record: next, signals, gone, membershipVerified };
};

/** The durable snapshot is committed before delivery; delivery never owns membership. */
const runRunnerKill = (
	record: RunnerRetirement,
	table: ProcessTable,
	receipts:
		| Effect.Success<ReturnType<typeof makeRunnerReceiptStore>>
		| undefined,
	signal: "SIGTERM" | "SIGKILL",
	observation: RunnerRetirementObservation,
): Effect.Effect<
	ReturnType<typeof decideRunnerKill>,
	import("effect/sql/SqlError").SqlError | Schema.SchemaError
> =>
	Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const decision = decideRunnerKill(record, observation, signal);
		if (receipts && decision.record.members.length > record.members.length)
			yield* receipts.commitRetirement(decision.record);
		const attempts: RunnerSignalAttempt[] = [];
		for (const action of decision.signals) {
			const at = clock.currentTimeMillisUnsafe();
			const member = action.members[0];
			const target =
				action.target < 0
					? { group: -action.target, pins: decision.record.members }
					: member
						? { process: member }
						: undefined;
			if (!target) continue;
			const outcome = table.signal(target, action.signal);
			if (outcome === "stale") {
				log.warn(
					`Runner signal target stale: runnerId=${record.runnerId} target=${action.target} signal=${action.signal}`,
				);
				continue;
			}
			attempts.push({
				...action,
				outcome,
				...(action.signal === "SIGTERM" ? { at } : {}),
			});
		}
		const delivered = attempts.filter(
			(attempt) => attempt.outcome === "delivered",
		);
		const projection: RunnerSignal = delivered.length
			? signal === "SIGKILL"
				? {
						tag: "KillSent",
						members: decision.record.members,
						sent: mergeRunnerMembers(
							...delivered.map((attempt) => attempt.members),
						),
					}
				: { tag: "TermSent", members: decision.record.members }
			: { ...record.signal, members: decision.record.members };
		if (receipts && attempts.length) {
			// Delivery cannot roll back with SQLite. Finish this action before a
			// later Gone observation can settle and prune its row. The sole row
			// reconciler retains the attempts on its stack while retrying the log.
			yield* retryRunnerPersistence(
				Effect.suspend(() =>
					receipts.appendSignalLog(record.runnerId, attempts, projection),
				).pipe(
					Effect.tapCause((cause) =>
						Effect.logWarning("Runner signal log failed; retaining intent", {
							runnerId: record.runnerId,
							cause,
						}),
					),
				),
			);
		}
		return {
			...decision,
			record: {
				...decision.record,
				signal: projection,
				signalLog: [...record.signalLog, ...attempts],
			},
		};
	});

export class RunnerProcessError extends Data.TaggedError("RunnerProcessError")<{
	readonly message: string;
}> {}

/** Stop registered project runners for an explicit stop or project removal. */
export const stopRegisteredRunners = (
	workspaceRoot: string,
	configDir: string,
	reason: StopReason = { _tag: "Explicit" },
): Effect.Effect<void, RunnerProcessError> =>
	Effect.scoped(
		Effect.gen(function* () {
			const ambientSql = yield* Effect.serviceOption(SqlClient.SqlClient);
			const store = yield* Effect.serviceOption(PersistenceStore);
			const sql =
				Option.getOrUndefined(ambientSql) ??
				(Option.isSome(store)
					? Context.get(store.value, SqlClient.SqlClient)
					: undefined);
			// Migration 0089 owns claude_runner_cursors, so this store migrates before any read.
			if (!sql)
				return yield* makeEffectSqlMigrator().pipe(
					Effect.andThen(
						stopRegisteredRunners(workspaceRoot, configDir, reason),
					),
					Effect.provide(
						SqliteNode.layer({
							filename: join(configDir, "events.db"),
							busyTimeout: 5000,
						}).pipe(Layer.provide(Reactivity.layer)),
					),
					Effect.mapError(
						(cause) => new RunnerProcessError({ message: String(cause) }),
					),
				);
			const receipts = yield* makeRunnerReceiptStore(sql).pipe(
				Effect.mapError(
					(cause) => new RunnerProcessError({ message: String(cause) }),
				),
			);
			const connections = new Map<string, RunnerSocket>();
			const processTable = makeProductionProcessTable((message) =>
				log.warn(message),
			);
			const stops = yield* makeRunnerStopReconciler({
				receipts,
				processTable,
				// Discovery under this config dir drops files naming another dir's socket.
				owns: () => true,
				committed: () => Effect.void,
				// This connection never acknowledges output, so a runner flushing
				// output on shutdown waits for it to close, even past SIGTERM.
				// Close it when the shutdown window ends, before any signal.
				shutdown: (record) => {
					const connection = connections.get(record.runnerId);
					return connection
						? connection
								.commandEffect(`runner-stop:${record.runnerId}`, {
									type: "shutdown",
								})
								.pipe(
									Effect.asVoid,
									Effect.ensuring(Effect.sync(() => connection.destroy())),
								)
						: Effect.void;
				},
				// Project services have drained, so no settlement port: recovery
				// settles through their ingestion owner.
				evict: () => Effect.void,
				prune: () => Effect.void,
				notice: () => Effect.succeed(true),
			});
			const registrations = yield* Effect.try({
				try: () => discoverRunners(workspaceRoot, configDir, processTable),
				catch: (cause) => new RunnerProcessError({ message: String(cause) }),
			});
			const runFork = yield* FiberSet.makeRuntime<never, void, never>();
			const outcomes = yield* Effect.forEach(
				registrations,
				(registration) =>
					Effect.gen(function* () {
						let reaper: RunnerMember | undefined;
						const connection = yield* Effect.result(
							Effect.acquireRelease(
								connectRunner({
									...registration,
									driverKind: registration.driverKind ?? "claude",
									deps: { workspaceRoot, daemonConfigDir: configDir },
									runFork: (effect) =>
										runFork(effect.pipe(Effect.interruptible)),
									emit: () => Effect.never,
									onHello: (hello) =>
										Effect.sync(() => {
											reaper = hello.reaper;
										}),
									onClose: () => {},
								}),
								(connection) => Effect.sync(() => connection.destroy()),
							),
						);
						const verified =
							connection._tag === "Success" ||
							runnerPidMatchesRegistration(registration, processTable);
						if (connection._tag === "Success")
							connections.set(registration.runnerId, connection.success);
						const seen = processTable
							.identify([registration.pid])
							.get(registration.pid);
						const start = verified
							? registration.startTime !== undefined
								? registration
								: seen && "startTime" in seen
									? seen
									: undefined
							: undefined;
						yield* stops.requestStop(
							{
								runnerId: registration.runnerId,
								sessionId: registration.sessionId,
								driverKind: registration.driverKind ?? "claude",
								identity:
									start?.startTime === undefined
										? { tag: "Unverifiable", pid: registration.pid }
										: {
												tag: "Verified",
												pid: registration.pid,
												startTime: start.startTime,
												...(start.startKey === undefined
													? {}
													: { startKey: start.startKey }),
											},
								reaper,
								members: [],
							},
							reason,
						);
						yield* stops.awaitStop(registration.runnerId, "Escalated");
						// Project ingestion has drained, so Settle belongs to startup.
						// Use the reconciler's complete member/identity proof here even
						// when its next Gone observation is on the survivor cadence.
						const state = stops.state(registration.runnerId);
						if (
							"record" in state &&
							decideRunnerKill(
								state.record,
								yield* observeRunnerRetirement(
									state.record,
									processTable,
									true,
								),
							).gone
						)
							removeRunnerDiscovery(registration.socketPath);
					}).pipe(Effect.exit),
				{ concurrency: 4 },
			);
			const failures = outcomes.filter(Exit.isFailure);
			if (failures.length)
				return yield* new RunnerProcessError({
					message: failures
						.map((exit) => Failure.renderCause(exit.cause))
						.join("\n"),
				});
		}),
	);
