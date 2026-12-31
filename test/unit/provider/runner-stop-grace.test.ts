import { it } from "@effect/vitest";
import { Clock, Data, Effect, Exit, Fiber, Schema, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import {
	makeRunnerReceiptStore,
	type RunnerRetirement,
} from "../../../src/lib/provider/runner/runner-receipts.js";
import {
	decideRunnerKill,
	makeRunnerStopReconciler,
} from "../../../src/lib/provider/runner/runner-retirement.js";
import { makeTestProcessTable } from "../../helpers/runner-process-table.js";

// Failure cases: shutdown consumes part of the grace; the Stop waiter blocks
// beyond its bound; restart discards the remaining grace; old logs stop decoding.
class RefusedSignal extends Data.TaggedError("RefusedSignal")<{
	readonly code: "EPERM";
}> {}

it.effect(
	"keeps a recorded precise start when the group listing is unreadable",
	() =>
		Effect.sync(() => {
			const member = {
				pid: 123,
				startTime: "same-second-start",
				startKey: "d:1.1",
			};
			const processes = new Map([
				[
					123,
					{
						state: "running" as const,
						startTime: member.startTime,
						startKey: member.startKey,
						pgid: 123,
					},
				],
			]);
			const table = makeTestProcessTable({ processes });
			const decision = decideRunnerKill(
				{
					runnerId: "runner",
					sessionId: "session",
					driverKind: "claude",
					identity: {
						tag: "Verified",
						pid: member.pid,
						startTime: member.startTime,
					},
					reaper: undefined,
					members: [member],
					signal: { tag: "None" },
					signalLog: [],
					retiredAt: 0,
					retirement: { tag: "Watching" },
				},
				{ processes: table.identify([123]), group: undefined, owned: true },
				"SIGKILL",
			);
			processes.set(123, {
				state: "running",
				startTime: member.startTime,
				startKey: "d:1.2",
				pgid: 123,
			});
			expect(
				table.signal({ group: 123, pins: decision.record.members }, "SIGKILL"),
			).toBe("stale");
			expect(table.calls.signals).toEqual([]);
		}),
);

it.effect(
	"observes once per kill pass and never persists a stale delivery",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const receipts = yield* makeRunnerReceiptStore(sql);
				const processes = new Map([
					[123, { state: "running" as const, startTime: "started", pgid: 123 }],
					[
						124,
						{ state: "running" as const, startTime: "child-start", pgid: 123 },
					],
				]);
				const memory = makeTestProcessTable({ processes });
				let observations = 0;
				let committedObservation = 0;
				let committedMembers: readonly { readonly pid: number }[] = [];
				const attempts: number[] = [];
				const processTable = {
					...memory,
					observe: (query: Parameters<typeof memory.observe>[0]) =>
						Effect.sync(() => {
							observations++;
							processes.set(200 + observations, {
								state: "running",
								startTime: `fork-${observations}`,
								pgid: 123,
							});
						}).pipe(Effect.andThen(memory.observe(query))),
					signal: (
						target: Parameters<typeof memory.signal>[0],
						signal: "SIGTERM" | "SIGKILL",
					) => {
						expect(committedMembers.map((member) => member.pid)).toEqual([
							...processes.keys(),
						]);
						expect(observations).toBe(committedObservation);
						attempts.push(observations);
						if (signal === "SIGKILL") {
							// Reuse after the snapshot commit, before delivery, cannot be
							// produced reliably with real process IDs.
							for (const pid of processes.keys())
								processes.set(pid, {
									state: "running",
									startTime: `reused-${pid}`,
									pgid: 123,
								});
						}
						return memory.signal(target, signal);
					},
				};
				const reconciler = yield* makeRunnerStopReconciler({
					owns: () => true,
					receipts: {
						...receipts,
						commitRetirement: (record) =>
							receipts.commitRetirement(record).pipe(
								Effect.tap(() =>
									Effect.sync(() => {
										committedMembers = record.members;
										committedObservation = observations;
									}),
								),
							),
					},
					processTable,
					committed: () => Effect.void,
					shutdown: () => Effect.void,
					evict: () => Effect.void,
					prune: () => Effect.void,
					notice: () => Effect.succeed(false),
				});
				yield* reconciler.requestStop(
					{
						runnerId: "runner",
						sessionId: "session",
						driverKind: "claude",
						identity: { tag: "Verified", pid: 123, startTime: "started" },
						reaper: undefined,
						members: [],
					},
					{ _tag: "Explicit" },
				);
				yield* TestClock.adjust("4 seconds");
				expect(attempts).toHaveLength(2);
				expect(new Set(attempts).size).toBe(2);
				expect(memory.calls.signals).toEqual([
					{ target: -123, signal: "SIGTERM" },
				]);
				const [row] = yield* sql<{
					signal_log: string;
				}>`SELECT signal_log FROM claude_runner_cursors WHERE runner_id = 'runner'`;
				expect(row).toBeDefined();
				// Copied from the prior release, independent of the current decoder.
				const previousSignalLog = Schema.fromJsonString(
					Schema.Array(
						Schema.Struct({
							signal: Schema.Literals(["SIGTERM", "SIGKILL"]),
							at: Schema.optionalKey(Schema.Number),
							target: Schema.Number.check(Schema.isInt()),
							members: Schema.Array(
								Schema.Struct({
									pid: Schema.Number,
									startTime: Schema.NonEmptyString,
								}),
							),
							outcome: Schema.Literals(["delivered", "refused", "failed"]),
						}),
					),
				);
				expect(
					Schema.decodeUnknownSync(previousSignalLog)(row?.signal_log),
				).toMatchObject([
					{ signal: "SIGTERM", target: -123, outcome: "delivered" },
				]);
			}),
		).pipe(Effect.provide(makePersistenceEffectLayer(":memory:", "project"))),
);

for (const restart of [false, true])
	for (const refused of [false, true])
		it.effect(
			`keeps three seconds after TERM while bounding the Stop waiter, restart=${restart}, refused=${refused}`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						const receipts = yield* makeRunnerReceiptStore(sql);
						const clock = yield* Clock.Clock;
						const signals: Array<{ signal: string; at: number }> = [];
						const record: RunnerRetirement = {
							runnerId: "runner",
							sessionId: "session",
							driverKind: "claude",
							identity: { tag: "Verified", pid: 123, startTime: "started" },
							reaper: undefined,
							members: [],
							signalLog: [],
							signal: { tag: "None" },
							retirement: { tag: "Watching" },
							retiredAt: 0,
						};
						const options = {
							owns: () => true,
							receipts,
							processTable: makeTestProcessTable({
								processes: new Map([
									[123, { state: "running", startTime: "started", pgid: 123 }],
								]),
								signal: (_pid: number, signal: NodeJS.Signals | 0) => {
									signals.push({
										signal: String(signal),
										at: clock.currentTimeMillisUnsafe(),
									});
									if (refused && signal === "SIGTERM")
										throw new RefusedSignal({ code: "EPERM" });
								},
							}),
							committed: () => Effect.void,
							shutdown: () => Effect.never,
							evict: () => Effect.void,
							prune: () => Effect.void,
							notice: () => Effect.succeed(false),
						} satisfies Parameters<typeof makeRunnerStopReconciler>[0];
						let owner = yield* Scope.make();
						yield* Effect.addFinalizer(() => Scope.close(owner, Exit.void));
						let reconciler = yield* makeRunnerStopReconciler(options).pipe(
							Effect.provideService(Scope.Scope, owner),
						);
						yield* reconciler.register(
							"runner",
							{ sessionId: "session", pid: 123, startTime: "started" },
							"serving",
						);
						yield* reconciler.requestStop(record, { _tag: "Explicit" });
						yield* TestClock.adjust("1 second");
						expect(signals).toEqual([{ signal: "SIGTERM", at: 1_000 }]);
						if (restart) {
							yield* Scope.close(owner, Exit.void);
							owner = yield* Scope.make();
							reconciler = yield* makeRunnerStopReconciler(options).pipe(
								Effect.provideService(Scope.Scope, owner),
							);
							yield* reconciler.recover();
						}
						const waiter = yield* Effect.forkChild(
							reconciler.awaitStop("runner", "Escalated"),
						);
						yield* TestClock.adjust("2 seconds");
						expect(signals).toEqual([{ signal: "SIGTERM", at: 1_000 }]);
						yield* TestClock.adjust("1 second");
						yield* Fiber.join(waiter);
						expect(signals).toEqual([
							{ signal: "SIGTERM", at: 1_000 },
							{ signal: "SIGKILL", at: 4_000 },
						]);
					}),
				).pipe(
					Effect.provide(makePersistenceEffectLayer(":memory:", "project")),
				),
		);

// A crash can leave Escalating durable before its first signal was attempted.
for (const previousUntimedTerm of [false, true])
	it.effect(
		`recovery grants full TERM grace, previous untimed attempt=${previousUntimedTerm}`,
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const receipts = yield* makeRunnerReceiptStore(sql);
					const clock = yield* Clock.Clock;
					const signals: Array<{ signal: string; at: number }> = [];
					const commit = yield* receipts.requestStop(
						{
							runnerId: "runner",
							sessionId: "session",
							driverKind: "claude",
							identity: { tag: "Verified", pid: 123, startTime: "started" },
							reaper: undefined,
							members: [],
						},
						{ _tag: "Explicit" },
					);
					const record =
						commit._tag === "Requested"
							? commit.record
							: expect.unreachable("Ignored");
					yield* receipts.stopProgress({
						...record,
						stopState: "Escalating",
						stopStartedAt: 0,
					});
					if (previousUntimedTerm)
						yield* receipts.appendSignalLog(
							"runner",
							[
								{
									signal: "SIGTERM",
									target: -123,
									members: [{ pid: 123, startTime: "started" }],
									outcome: "delivered",
								},
							],
							{
								tag: "TermSent",
								members: [{ pid: 123, startTime: "started" }],
							},
						);
					yield* TestClock.adjust("10 seconds");
					const reconciler = yield* makeRunnerStopReconciler({
						owns: () => true,
						receipts,
						processTable: makeTestProcessTable({
							processes: new Map([
								[123, { state: "running", startTime: "started", pgid: 123 }],
							]),
							signal: (_pid, signal) => {
								signals.push({
									signal: String(signal),
									at: clock.currentTimeMillisUnsafe(),
								});
							},
						}),
						committed: () => Effect.void,
						shutdown: () => Effect.void,
						evict: () => Effect.void,
						prune: () => Effect.void,
						notice: () => Effect.succeed(false),
					});
					yield* reconciler.recover();
					yield* TestClock.adjust("0 millis");
					expect(signals).toEqual([{ signal: "SIGTERM", at: 10_000 }]);
					yield* TestClock.adjust("2999 millis");
					expect(signals).toEqual([{ signal: "SIGTERM", at: 10_000 }]);
					yield* TestClock.adjust("1 millis");
					expect(signals).toEqual([
						{ signal: "SIGTERM", at: 10_000 },
						{ signal: "SIGKILL", at: 13_000 },
					]);
				}),
			).pipe(Effect.provide(makePersistenceEffectLayer(":memory:", "project"))),
	);

it.effect(
	"signal-log recovery retries the retained attempt without sending TERM again",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const receipts = yield* makeRunnerReceiptStore(sql);
				const clock = yield* Clock.Clock;
				const signals: Array<{ signal: string; at: number }> = [];
				const reconciler = yield* makeRunnerStopReconciler({
					owns: () => true,
					receipts,
					processTable: makeTestProcessTable({
						processes: new Map([
							[123, { state: "running", startTime: "started", pgid: 123 }],
						]),
						signal: (_pid, signal) => {
							signals.push({
								signal: String(signal),
								at: clock.currentTimeMillisUnsafe(),
							});
						},
					}),
					committed: () => Effect.void,
					shutdown: () => Effect.void,
					evict: () => Effect.void,
					prune: () => Effect.void,
					notice: () => Effect.succeed(false),
				});
				yield* reconciler.register(
					"runner",
					{ sessionId: "session", pid: 123, startTime: "started" },
					"serving",
				);
				yield* sql`CREATE TRIGGER reject_signal_log BEFORE UPDATE OF signal_log ON claude_runner_cursors BEGIN SELECT RAISE(ABORT, 'signal log temporarily unavailable'); END`;
				yield* reconciler.requestStop(
					{
						runnerId: "runner",
						sessionId: "session",
						driverKind: "claude",
						identity: { tag: "Verified", pid: 123, startTime: "started" },
						reaper: undefined,
						members: [],
					},
					{ _tag: "Explicit" },
				);
				yield* TestClock.adjust("0 millis");
				expect(signals).toEqual([{ signal: "SIGTERM", at: 0 }]);
				expect((yield* receipts.retirements()).rows[0]?.signalLog).toEqual([]);
				yield* sql`DROP TRIGGER reject_signal_log`;
				yield* TestClock.adjust("1 second");
				expect(
					(yield* receipts.retirements()).rows[0]?.signalLog,
				).toMatchObject([{ signal: "SIGTERM", at: 0 }]);
				expect(signals).toEqual([{ signal: "SIGTERM", at: 0 }]);
			}),
		).pipe(Effect.provide(makePersistenceEffectLayer(":memory:", "project"))),
);

it.effect(
	"the Stop waiter stays bounded while durable signal logging keeps retrying",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const receipts = yield* makeRunnerReceiptStore(sql);
				let gone = false;
				const reconciler = yield* makeRunnerStopReconciler({
					owns: () => true,
					receipts,
					processTable: makeTestProcessTable({
						processes: () =>
							new Map([
								[
									123,
									gone
										? { state: "gone" }
										: { state: "running", startTime: "started", pgid: 123 },
								],
							]),
					}),
					committed: () => Effect.void,
					shutdown: () => Effect.void,
					// No session row is left, so Settle has nothing to end.
					settlement: {
						sql,
						configDir: "unused",
						driverKind: "claude",
						closeSends: () => Effect.void,
						entry: () => undefined,
						ingestion: () => Effect.succeed(undefined),
						projectRoot: () => Effect.succeed(undefined),
						commit: () => Effect.void,
						wake: () => Effect.void,
					},
					evict: () => Effect.void,
					prune: () => Effect.void,
					notice: () => Effect.succeed(false),
				});
				yield* reconciler.register(
					"runner",
					{ sessionId: "session", pid: 123, startTime: "started" },
					"serving",
				);
				yield* sql`CREATE TRIGGER reject_signal_log BEFORE UPDATE OF signal_log ON claude_runner_cursors BEGIN SELECT RAISE(ABORT, 'signal log temporarily unavailable'); END`;
				yield* reconciler.requestStop(
					{
						runnerId: "runner",
						sessionId: "session",
						driverKind: "claude",
						identity: { tag: "Verified", pid: 123, startTime: "started" },
						reaper: undefined,
						members: [],
					},
					{ _tag: "Explicit" },
				);
				const escalated = yield* reconciler
					.awaitStop("runner", "Escalated")
					.pipe(Effect.forkChild);
				const settled = yield* reconciler
					.awaitStop("runner", "Settled")
					.pipe(Effect.forkChild);
				yield* TestClock.adjust("4 seconds");
				expect(escalated.pollUnsafe()?._tag).toBe("Success");
				expect(settled.pollUnsafe()).toBeUndefined();
				gone = true;
				yield* sql`DROP TRIGGER reject_signal_log`;
				yield* TestClock.adjust("60 seconds");
				expect(settled.pollUnsafe()?._tag).toBe("Success");
			}),
		).pipe(Effect.provide(makePersistenceEffectLayer(":memory:", "project"))),
);
