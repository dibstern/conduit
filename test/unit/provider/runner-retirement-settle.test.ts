import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";
import { ProviderRuntimeIngestionTag } from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { SessionEventBusLive } from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import type { RunRelease } from "../../../src/lib/provider/runner/process-runner-types.js";
import {
	runnerBuildId,
	runnerFailure,
	sendToken,
} from "../../../src/lib/provider/runner/runner-protocol.js";
import {
	makeRunnerReceiptStore,
	type StopReason,
} from "../../../src/lib/provider/runner/runner-receipts.js";
import * as RunnerRegistry from "../../../src/lib/provider/runner/runner-registry.js";
import {
	prepareRunnerDirectory,
	registerRunner,
} from "../../../src/lib/provider/runner/runner-registry.js";
import {
	makeRunnerRunLifecycle,
	makeRunnerStopReconciler,
} from "../../../src/lib/provider/runner/runner-retirement.js";
import { RunnerSendJournal } from "../../../src/lib/provider/runner/runner-send-journal.js";
import type { SendEvidence } from "../../../src/lib/provider/runner/send-settlement.js";
import { settleSend } from "../../../src/lib/provider/runner/send-settlement-outbox.js";
import type { TurnResult } from "../../../src/lib/provider/types.js";
import { ProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";
import { makeTestProcessTable } from "../../helpers/runner-process-table.js";

// Settle at the reconciler's interface over a real store: a gone runner's held
// send with no journal is released only when the runner journals before it
// executes. Every runner this build attaches does; only a cursor an older
// build recorded as not journalling first reads 0 (BC-1).
// Each committed evidence settles through main's Send Settlement, and a
// sendless owner through the runner's settleRuns, so a test reads the label
// each lost run ends with.
const runnerId = "0123456789ab";
const settle = (
	journals: boolean,
	buildId: string,
	reason: StopReason = { _tag: "Explicit" },
	answer?: TurnResult | "unfinished",
	steer = false,
	recovery?: "before-first-recovery-tick" | "after-recovery-kill",
) =>
	Effect.gen(function* () {
		const configDir = mkdtempSync(join(tmpdir(), "settle-config-"));
		const root = mkdtempSync(join(tmpdir(), "settle-root-"));
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				rmSync(configDir, { recursive: true, force: true });
				rmSync(root, { recursive: true, force: true });
			}),
		);
		const sql = yield* SqlClient.SqlClient;
		const receipts = yield* makeRunnerReceiptStore(sql);
		const commit = yield* makeCommitAndSignal;
		yield* commit([
			canonicalEvent("session.created", "session", {
				sessionId: "session",
				title: "session",
				provider: "claude",
			}),
			...["run", "owner"].map((runId) =>
				canonicalEvent(
					"run.requested",
					"session",
					{ runId, inputId: runId },
					{ provider: "claude", metadata: { runId } },
				),
			),
		]);
		// A sendless owner, such as a wake run, held by the runner.
		yield* sql`UPDATE provider_runs SET runner_id = ${runnerId}, status = 'running' WHERE id = 'owner'`;
		yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id, project_key, session_id, provider_id, effect_type, payload_json, run_id, recorded_status, attempt_count, requested_at, updated_at) VALUES (1, 'send', 'project', 'session', 'claude', 'send_turn', '{"prompt":"text"}', 'run', 'running', 1, 1, 1)`;
		const ingestion = yield* ProviderRuntimeIngestionTag;
		const lifecycle = makeRunnerRunLifecycle({
			sql,
			commit,
			eventStore: yield* EventStoreEffectTag,
		});
		// The runner's identity outlives its process; its journal holds at most
		// the answer the agent gave before it went.
		const directory = prepareRunnerDirectory(root, configDir);
		registerRunner({
			runnerId,
			sessionId: "session",
			socketPath: join(directory, runnerId),
			buildId,
			pid: 123,
			startTime: "started",
		});
		if (answer)
			yield* new RunnerSendJournal(directory, "session", "claude")
				.execute(
					sendToken("hold", "send", 1),
					answer === "unfinished" ? Effect.never : Effect.succeed(answer),
				)
				.pipe(Effect.forkScoped({ startImmediately: true }));
		const released: RunRelease[] = [];
		const committed: SendEvidence[] = [];
		let alive = recovery === "after-recovery-kill";
		const signals: string[] = [];
		if (recovery) {
			const liveness = vi
				.spyOn(RunnerRegistry, "runnerPidAlive")
				.mockImplementation(() => alive);
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => liveness.mockRestore()),
			);
		}
		const reconciler = yield* makeRunnerStopReconciler({
			owns: () => true,
			receipts,
			processTable: makeTestProcessTable({
				processes: () =>
					new Map(
						alive
							? [
									[
										123,
										{
											state: "running",
											startTime: "started",
											startKey: "d:1.1",
											pgid: 123,
										},
									],
								]
							: [],
					),
				signal: (_, signal) => signals.push(signal),
			}),
			holdRun: (sessionId, runId, commandId) =>
				lifecycle.holdRun({ sessionId, runId, commandId }),
			release: (input) =>
				lifecycle
					.releaseRun(input)
					.pipe(
						Effect.mapError((cause) => runnerFailure("release run", cause)),
					),
			released: (input) => Effect.sync(() => released.push(input)),
			committed: () => Effect.void,
			shutdown: () => Effect.void,
			settlement: {
				sql,
				configDir,
				driverKind: "claude",
				closeSends: () => Effect.void,
				entry: () => undefined,
				ingestion: () => Effect.succeed(ingestion),
				projectRoot: () => Effect.succeed(root),
				commit: (evidence) =>
					Effect.sync(() => committed.push(evidence)).pipe(
						Effect.andThen(
							commit.write((project, stamp) =>
								settleSend({ sql, project, stamp }, evidence),
							),
						),
					),
				wake: () => Effect.void,
			},
			evict: () => Effect.void,
			prune: (record) =>
				recovery ? receipts.pruneRetired(record.runnerId) : Effect.void,
			notice: () => Effect.succeed(true),
		});
		yield* reconciler.register(
			runnerId,
			{ sessionId: "session", pid: 123, startTime: "started" },
			"serving",
		);
		if (reason._tag === "Superseded")
			yield* reconciler.register(
				reason.successor,
				{ sessionId: "session", pid: 124, startTime: "started" },
				"candidate",
			);
		yield* receipts.attach(runnerId, "attachment", { sessionId: "session" });
		// An older build recorded 0 for a runner that did not journal first.
		if (!journals)
			yield* sql`UPDATE claude_runner_cursors SET journals_before_execution = 0 WHERE runner_id = ${runnerId}`;
		expect(
			yield* lifecycle.holdRun({
				sessionId: "session",
				runId: "run",
				commandId: "send",
			}),
		).toMatchObject({ _tag: "Held", runner: runnerId });
		// A steer joined into the held send's Run, held under its own run id (CONTRACT 2021-2025).
		if (steer) {
			yield* commit([
				canonicalEvent(
					"run.requested",
					"session",
					{ runId: "steer-run", inputId: "steer" },
					{ provider: "claude", metadata: { runId: "steer-run" } },
				),
			]);
			yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id, project_key, session_id, provider_id, effect_type, payload_json, run_id, recorded_status, attempt_count, requested_at, updated_at) VALUES (2, 'steer', 'project', 'session', 'claude', 'send_turn', '{"prompt":"steer"}', 'steer-run', 'running', 1, 1, 1)`;
			yield* sql`UPDATE provider_runs SET status = 'joined', joined_into = 'run' WHERE id = 'steer-run'`;
			expect(
				yield* lifecycle.holdRun({
					sessionId: "session",
					runId: "steer-run",
					commandId: "steer",
				}),
			).toMatchObject({ _tag: "Held", runner: runnerId, transmission: 1 });
		}
		const members = [
			{ pid: 123, startTime: "started" },
			{ pid: 123, startTime: "started", startKey: "d:1.1" },
		];
		if (recovery) {
			const log = [
				{ signal: "SIGKILL", target: -123, members, outcome: "refused" },
			];
			yield* sql`UPDATE provider_runs SET status = 'running' WHERE id = 'run'`;
			yield* sql`UPDATE claude_runner_cursors SET retired_at = 0,
				stop_started_at = 0, stop_state = 'Escalated', stop_reason = ${JSON.stringify(reason)},
				retirement_state = 'Watching', signal_state = 'TermSent',
				member_snapshot = ${JSON.stringify(members)}, signal_log = ${JSON.stringify(log)}
				WHERE runner_id = ${runnerId}`;
			yield* TestClock.adjust("10 seconds");
			expect(
				(yield* receipts.retirements([runnerId])).rows[0]?.members,
			).toEqual([members[1]]);
			yield* reconciler.recover();
			if (alive) {
				yield* TestClock.adjust("10 seconds");
				expect(signals).toEqual(["SIGKILL"]);
				expect(
					yield* sql`SELECT status FROM provider_runs WHERE id = 'run'`,
				).toEqual([{ status: "running" }]);
				alive = false;
			}
			yield* TestClock.adjust("250 millis");
			expect(reconciler.state(runnerId)._tag).toBe("Settled");
			expect(
				yield* sql`SELECT runner_id FROM claude_runner_cursors WHERE runner_id = ${runnerId}`,
			).toEqual([]);
		}
		const stopped = recovery
			? Exit.succeed("Requested")
			: yield* Effect.exit(
					reconciler.requestStop(
						{
							runnerId,
							sessionId: "session",
							driverKind: "claude",
							identity: { tag: "Verified", pid: 123, startTime: "started" },
							reaper: undefined,
							members: [],
						},
						reason,
					),
				);
		const stop = Exit.isSuccess(stopped) ? stopped.value : "Failed";
		if (stop === "Requested") {
			if (!recovery) yield* TestClock.adjust("10 seconds");
			expect(reconciler.state(runnerId)._tag).toBe("Settled");
			// A fresh serving runner holds the send again only if the stop left
			// its run open.
			yield* reconciler.register(
				"fedcba987654",
				{ sessionId: "session", pid: 125, startTime: "started" },
				"serving",
			);
			yield* receipts.attach("fedcba987654", "next-attachment", {
				sessionId: "session",
			});
		}
		const ended = (runId: string) =>
			sql<{
				type: string;
				code: string | null;
			}>`SELECT type, json_extract(data, '$.code') AS code FROM events
				WHERE type IN ('turn.completed', 'turn.error', 'turn.interrupted')
				AND json_extract(metadata, '$.runId') = ${runId}`;
		return {
			stop,
			released: released.map(({ reason, runId }) => ({ reason, runId })),
			committed: committed.map(({ _tag, send }) => ({
				_tag,
				runId: send.runId,
			})),
			ended: yield* ended("run"),
			owner: yield* ended("owner"),
			again: yield* lifecycle.holdRun({
				sessionId: "session",
				runId: "run",
				commandId: "send",
			}),
			steerAgain: steer
				? yield* lifecycle.holdRun({
						sessionId: "session",
						runId: "steer-run",
						commandId: "steer",
					})
				: undefined,
			send: yield* sql<{
				status: string;
				error_code: string | null;
			}>`SELECT status, error_code FROM provider_command_outbox WHERE command_id = 'send'`,
		};
	}).pipe(Effect.scoped, (effect) => {
		const persistence = makePersistenceEffectLayer(":memory:", "project").pipe(
			Layer.provideMerge(SessionEventBusLive),
		);
		return Effect.provide(
			effect,
			Layer.merge(
				persistence,
				ProviderRuntimeIngestionLive.pipe(Layer.provide(persistence)),
			),
		);
	});

it.effect(
	"BC-1 a gone journalling runner from an older build with no journal is released JournalAbsent",
	() =>
		Effect.gen(function* () {
			expect(yield* settle(true, "previous-build")).toMatchObject({
				released: [{ reason: "JournalAbsent", runId: "run" }],
				committed: [],
			});
		}),
);

it.effect(
	"BC-1 a row that records a legacy runner is not released on a current-build journal absence",
	() =>
		Effect.gen(function* () {
			expect(yield* settle(false, runnerBuildId())).toMatchObject({
				released: [],
				committed: [{ _tag: "delivery_unknown", runId: "run" }],
			});
		}),
);

// 32.2.16 and 32.2.15 (CONTRACT 3.6 D50, 3.8, 6.3, 6.5, 7.3): Gone-time
// settlement of a held send and of a sendless owner, per StopReason that can
// retire their holder. A restart's orphan commits EndSession too, but only the
// user's End asked to end its runs (3.8 reason 2.1).
const reasons: ReadonlyArray<StopReason> = [
	{ _tag: "Explicit" },
	{ _tag: "EndSession" },
	{ _tag: "EndSession", orphan: true },
	{ _tag: "ProjectRemoved" },
	{ _tag: "Idle" },
	{ _tag: "Exited" },
	{ _tag: "Incompatible" },
];
const userEnd = (reason: StopReason) =>
	reason._tag === "EndSession" && reason.orphan !== true;
// Process lost for every retirement but the user's End; an exit, or a refused
// build, without a runner entry carries main's provider_error.
const ownerEnd = (reason: StopReason) =>
	userEnd(reason)
		? { type: "turn.interrupted", code: null }
		: {
				type: "turn.error",
				code:
					reason._tag === "Exited" || reason._tag === "Incompatible"
						? "provider_error"
						: "runner_stopped",
			};

for (const phase of [
	"before-first-recovery-tick",
	"after-recovery-kill",
] as const)
	it.effect(
		`settles and prunes an accepted recovered send ${phase} with duplicate pins`,
		() =>
			Effect.gen(function* () {
				const settled = yield* settle(
					true,
					runnerBuildId(),
					{ _tag: "EndSession" },
					{
						status: "accepted",
						cost: 0,
						tokens: { input: 0, output: 0 },
						durationMs: 0,
						providerStateUpdates: [],
					},
					false,
					phase,
				);
				expect(settled.committed).toEqual([
					{ _tag: "process_lost", runId: "run" },
				]);
				expect(settled.ended).toEqual([
					{ type: "turn.interrupted", code: null },
				]);
				expect(settled.owner).toEqual([
					{ type: "turn.interrupted", code: null },
				]);
				expect(settled.send).toEqual([
					{ status: "failed", error_code: "interrupted" },
				]);
				expect(settled.again).toEqual({ _tag: "Ended" });
			}),
	);

// A hold binds only the serving runner. The swap refuses a target that holds
// a run, and an abandoned candidate that serves is Ignored (6.3), so neither
// reason retires a holder: the send stays held by it.
it.effect.each([
	{ reason: { _tag: "Superseded", successor: "abcdef012345" }, stop: "Failed" },
	{ reason: { _tag: "CandidateAbandoned" }, stop: "Ignored" },
] satisfies ReadonlyArray<{ reason: StopReason; stop: string }>)(
	"a $reason._tag stop never retires the runner holding a send",
	({ reason, stop }) =>
		Effect.gen(function* () {
			expect(yield* settle(true, runnerBuildId(), reason)).toEqual({
				stop,
				released: [],
				committed: [],
				ended: [],
				owner: [],
				again: { _tag: "Busy" },
				send: [{ status: "running", error_code: null }],
			});
		}),
);

it.effect.each(reasons)(
	"a %j stop's send that never reached the agent is held again on the next runner",
	(reason) =>
		Effect.gen(function* () {
			const settled = yield* settle(true, runnerBuildId(), reason);
			expect(settled.released).toEqual([
				{ reason: "JournalAbsent", runId: "run" },
			]);
			expect(settled.committed).toEqual([]);
			expect(settled.ended).toEqual([]);
			expect(settled.again).toMatchObject({ _tag: "Held", transmission: 2 });
			expect(settled.owner).toEqual([ownerEnd(reason)]);
		}),
);

it.effect.each(reasons)(
	"a %j stop's send the agent accepted ends process lost, interrupted only for the user's End",
	(reason) =>
		Effect.gen(function* () {
			const settled = yield* settle(true, runnerBuildId(), reason, {
				status: "accepted",
				cost: 0,
				tokens: { input: 0, output: 0 },
				durationMs: 0,
				providerStateUpdates: [],
			});
			const end = userEnd(reason);
			expect(settled.released).toEqual([]);
			expect(settled.committed).toEqual([
				{ _tag: "process_lost", runId: "run" },
			]);
			expect(settled.ended).toEqual([
				end
					? { type: "turn.interrupted", code: null }
					: { type: "turn.error", code: "runner_stopped" },
			]);
			expect(settled.send).toEqual([
				{
					status: "failed",
					error_code: end ? "interrupted" : "runner_stopped",
				},
			]);
			expect(settled.again).toEqual({ _tag: "Ended" });
			expect(settled.owner).toEqual([ownerEnd(reason)]);
		}),
);

// 7.3: nobody chose when a crash cut the send, nor when a refused build did, so the send
// stays unknown; under every stop that let the runner drain it is process lost.
it.effect.each(reasons)(
	"a %j stop's send with an unfinished journal is unknown only when the runner failed",
	(reason) =>
		Effect.gen(function* () {
			const settled = yield* settle(
				true,
				runnerBuildId(),
				reason,
				"unfinished",
			);
			expect(settled.committed).toEqual([
				{
					_tag:
						reason._tag === "Exited" || reason._tag === "Incompatible"
							? "delivery_unknown"
							: "process_lost",
					runId: "run",
				},
			]);
		}),
);

// A joined steer's own row reads `joined`, but its hold stays while its owner's Run is open, so
// Settle reads its journal like any held send (CONTRACT 2021-2025, 7.3, 4.9 `absent`).
// How it could fail: Settle reads only pending or running rows, so the steer is never released
// and its hold names the gone runner, so it is Busy on every runner after; or it is released but
// its owner's Run ends with it.
it.effect(
	"Settle releases a gone runner's held joined steer so the next runner holds it again",
	() =>
		Effect.gen(function* () {
			const settled = yield* settle(
				true,
				runnerBuildId(),
				{ _tag: "Explicit" },
				undefined,
				true,
			);
			expect(settled.released).toHaveLength(2);
			expect(settled.released).toEqual(
				expect.arrayContaining([
					{ reason: "JournalAbsent", runId: "run" },
					{ reason: "JournalAbsent", runId: "steer-run" },
				]),
			);
			expect(settled.ended).toEqual([]);
			expect(settled.again).toMatchObject({ _tag: "Held", transmission: 2 });
			expect(settled.steerAgain).toMatchObject({
				_tag: "Held",
				transmission: 2,
			});
		}),
);
