// conduit-test-hyx7k.16 (CONTRACT 8.3): delivery alone keeps a runner's task facts in order and
// applies each once, so the ledger keeps no position. A recorded run goes out through the real
// host, spool and connection into the real ingestion and store, cut at every output in turn.
// How it could fail (F15):
// 1. a fact in flight at the cut is lost, or one already stored is stored again;
// 2. facts spooled while nothing was connected arrive out of order;
// 3. the confirmation lands ahead of facts the runner had yet to deliver, or never;
// 4. a daemon restart leaves the runner's tasks Unknown, or an off-list alarm it waited for fires;
// 5. a connection dropped before the confirmation's receipt holds up the backlog behind it;
// 6. a query replaced behind the backlog makes the facts before it read as out of date;
// 7. a list that waited over 60 s for the daemon arms an off-list deadline that has passed.
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProviderRuntimeEvent } from "../../../src/lib/contracts/providers/provider-runtime-event.js";
import { makeRunLedgerSchedulerLive } from "../../../src/lib/domain/persistence/Services/run-ledger-scheduler.js";
import { ProviderRuntimeIngestionTag } from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	EventStoreEffectTag,
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { loadLedgerView } from "../../../src/lib/persistence/effect/run-ledger-store.js";
import { connectClaudeRunner } from "../../../src/lib/provider/claude/claude-runner-connection.js";
import { makeRunnerAuthority } from "../../../src/lib/provider/runner/runner-authority.js";
import { runnerFailure } from "../../../src/lib/provider/runner/runner-protocol.js";
import { makeRunnerReceiptStore } from "../../../src/lib/provider/runner/runner-receipts.js";
import { deriveSessionActivity } from "../../../src/lib/session/session-activity-view.js";
import { makeTestProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";
import { makeSessionCreatedEvent } from "../../helpers/persistence-factories.js";
import { startRunnerHost } from "../../helpers/runner-host-fixture.js";

const SESSION = "session-1";
const RUNNER = "r-1";

type Fact = Pick<ProviderRuntimeEvent, "type" | "data">;
type Cut = {
	readonly at: number;
	/** The daemon had the output in hand, or had stored it and not said so. */
	readonly when: "received" | "stored";
	readonly drops: "connection" | "daemon";
	/** The daemon comes back at once, or after the runner reported everything it had left. */
	readonly back: "at once" | "after the rest";
};

const recorded = (trace: string): readonly Fact[] =>
	JSON.parse(
		readFileSync(
			join(
				import.meta.dirname,
				"../../fixtures/claude-sdk-traces",
				`${trace}.facts.json`,
			),
			"utf8",
		),
	);

const openDaemon = (file: string) =>
	ManagedRuntime.make(
		Layer.mergeAll(
			makeTestProviderRuntimeIngestionLive(),
			makeRunLedgerSchedulerLive(Effect.succeed(["test-project"])).pipe(
				Layer.provide(
					Layer.effect(UnboundEventStoreEffectTag, makeUnboundEventStoreEffect),
				),
			),
		).pipe(
			Layer.provideMerge(makePersistenceEffectLayer(file, "test-project")),
		),
	);
type Daemon = ReturnType<typeof openDaemon>;

/**
 * Attaches the daemon to the runner as its starter does: its process start, then the backlog.
 * `received` may end the connection instead of taking the output; `stored` may end it before
 * the runner hears that the output was taken.
 */
const attach = (
	daemon: Daemon,
	host: { readonly socketPath: string; readonly directory: string },
	reattached: boolean,
	cuts: { readonly received: () => boolean; readonly stored: () => boolean },
) =>
	Effect.promise(() =>
		daemon.runPromise(
			Effect.gen(function* () {
				const ingestion = yield* ProviderRuntimeIngestionTag;
				const store = yield* EventStoreEffectTag;
				const commit = yield* makeCommitAndSignal;
				const receipts = yield* makeRunnerReceiptStore(
					yield* SqlClient.SqlClient,
				);
				const authority = yield* makeRunnerAuthority(receipts);
				const { grants } = yield* authority.adopt(
					[{ runnerId: RUNNER, sessionId: SESSION }],
					"live",
				);
				const grant = grants.get(RUNNER);
				if (!grant) return yield* Effect.die("The runner must have a grant");
				const confirming = yield* Deferred.make<void>();
				let drop = () => {};
				const afterStoring = () => {
					if (cuts.stored()) drop();
				};
				yield* connectClaudeRunner({
					socketPath: host.socketPath,
					sessionId: SESSION,
					runnerId: RUNNER,
					deps: {
						workspaceRoot: host.directory,
						daemonConfigDir: host.directory,
					},
					receipts,
					checkpoint: (operation) =>
						authority
							.guarded(grant, { kind: "evidence" }, operation)
							.pipe(
								Effect.map(Option.isSome),
								Effect.tap(Effect.sync(afterStoring)),
							),
					runFork: (effect) => daemon.runFork(effect),
					onHello: (hello, socket) => {
						drop = () => socket.destroy();
						return commit
							.write((project) =>
								receipts
									.processStarted(
										RUNNER,
										hello.querySeq ?? 0,
										reattached,
										false,
									)
									.pipe(
										Effect.flatMap((events) => store.appendBatch(events)),
										Effect.flatMap(project),
									),
							)
							.pipe(
								Effect.mapError((cause) => runnerFailure("start", cause)),
								Effect.asVoid,
							);
					},
					emit: (output) =>
						Effect.suspend(() => {
							if (
								output.type === "event" &&
								output.event.type === "evidence.tasks_confirmed"
							)
								Deferred.doneUnsafe(confirming, Effect.void);
							if (cuts.received()) {
								drop();
								return Effect.fail(runnerFailure("ingest", "cut"));
							}
							return output.type === "event"
								? authority
										.guarded(
											grant,
											{ kind: "output" },
											ingestion
												.ingest(output.event)
												.pipe(
													Effect.mapError((cause) =>
														runnerFailure("ingest", cause),
													),
												),
										)
										.pipe(Effect.as({}))
								: Effect.succeed({});
						}),
					onClose: () => {},
					onOutputCommitted: afterStoring,
				});
				return {
					close: Effect.sync(() => drop()),
					/** The connection's confirmation has come, behind all it delivers of the past. */
					confirming: Deferred.await(confirming),
				};
			}),
		),
	);

const stored = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const events = yield* sql<{ type: string; data: string }>`
		SELECT type, data FROM events WHERE session_id = ${SESSION} ORDER BY sequence`;
	const [ledger] = yield* sql<{ alarm_at: number | null }>`
		SELECT alarm_at FROM run_ledger_sessions WHERE session_id = ${SESSION}`;
	const view = yield* loadLedgerView(SESSION);
	return {
		facts: events
			.filter(({ type }) =>
				["evidence.task_event", "evidence.tasks_snapshot"].includes(type),
			)
			.map(({ type, data }) => {
				// When the daemon received it differs from one delivery to the next.
				const { receivedAt: _, ...said } = JSON.parse(data);
				return { type, data: said as unknown };
			}),
		types: events.map(({ type }) => type),
		runs: view?.taskRuns,
		tasks: view?.tasks,
		alarmAt: ledger?.alarm_at,
	};
});

describe("a live runner's task facts reach the ledger once each, in order (F15)", () => {
	const directory = mkdtempSync(join(tmpdir(), "task-fact-delivery-"));
	const template = join(directory, "template.db");
	let n = 0;
	beforeAll(async () => {
		const daemon = ManagedRuntime.make(
			makePersistenceEffectLayer(template, "test-project"),
		);
		await daemon.runPromise(
			Effect.gen(function* () {
				const store = yield* EventStoreEffectTag;
				const commit = yield* makeCommitAndSignal;
				yield* commit.write((project) =>
					store
						.appendBatch([
							makeSessionCreatedEvent(SESSION, { provider: "claude" }),
						])
						.pipe(Effect.flatMap(project)),
				);
				const sql = yield* SqlClient.SqlClient;
				yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
			}),
		);
		await daemon.dispose();
	});
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	/**
	 * One recorded run delivered whole, cut once on the way or never. A query starts at each index.
	 * The facts date from `start`. The real scheduler is running: it ends a run 60 s off the list.
	 */
	const deliver = (
		run: readonly Fact[],
		start: number,
		cut?: Cut,
		queries = [0],
	) =>
		Effect.gen(function* () {
			const file = join(directory, `events-${n++}.db`);
			copyFileSync(template, file);
			const host = yield* startRunnerHost(() => {
				const executeEffect = () => Effect.die("This runner takes no commands");
				return Effect.succeed({
					hasLiveProcessEffect: () => Effect.succeed(true),
					executeEffect,
					executeNativeEffect: executeEffect,
				});
			});
			let daemon = openDaemon(file);
			yield* Effect.addFinalizer(() => Effect.promise(() => daemon.dispose()));
			let outputs = 0;
			const dropped = Deferred.makeUnsafe<void>();
			const cuts = {
				received: () => ++outputs === cut?.at && cutAt("received"),
				stored: () => outputs === cut?.at && cutAt("stored"),
			};
			const cutAt = (when: Cut["when"]) => {
				if (cut?.when !== when) return false;
				Deferred.doneUnsafe(dropped, Effect.void);
				return true;
			};
			const closed = yield* Effect.forkChild(
				host.closing(Deferred.await(dropped)),
				{ startImmediately: true },
			);
			let connection = yield* attach(daemon, host, false, cuts);
			yield* host.attached;
			const { emit } = yield* host.ready;
			const reporting = yield* Effect.forkChild(
				Effect.forEach(run, ({ type, data }, i) =>
					Effect.suspend(() => {
						if (queries.includes(i)) host.callbacks.queryStarted({});
						return emit({
							type: "event",
							sinkId: "sink-1",
							event: {
								eventId: `evt_${i}`,
								type,
								providerId: "claude",
								sessionId: SESSION,
								providerRefs: {},
								rawSource: { kind: "claude.sdk.message" },
								createdAt: start + i,
								data,
							} as ProviderRuntimeEvent,
						});
					}),
				),
			);
			if (cut) {
				yield* Fiber.join(closed);
				if (cut.back === "after the rest") yield* Fiber.join(reporting);
				if (cut.drops === "daemon") {
					yield* Effect.promise(() => daemon.dispose());
					daemon = openDaemon(file);
				}
				connection = yield* attach(daemon, host, true, cuts);
			}
			yield* Fiber.join(reporting);
			yield* connection.confirming;
			yield* host.drained;
			const result = yield* Effect.promise(() => daemon.runPromise(stored));
			yield* host.closing(connection.close);
			return result;
		}).pipe(Effect.scoped, Effect.runPromise);

	/** The first connection's confirmation is output 1, so the last fact is output `length + 1`. */
	const sameAtEveryCut = async (
		run: readonly Fact[],
		how: Omit<Cut, "at">,
		queries?: number[],
	) => {
		const start = Date.now();
		const {
			types: _,
			alarmAt: _alarm,
			...whole
		} = await deliver(run, start, undefined, queries);
		expect(whole.facts).toHaveLength(run.length);
		expect(whole.runs?.length).toBeGreaterThan(0);
		for (let at = 1; at <= run.length + 1; at++) {
			const {
				types: _,
				alarmAt: _alarm,
				...cut
			} = await deliver(run, start, { at, ...how }, queries);
			expect(cut, `cut at output ${at}`).toEqual(whole);
		}
		return whole;
	};

	const losses: readonly Omit<Cut, "at">[] = [
		{ drops: "connection", when: "received", back: "at once" },
		{ drops: "connection", when: "stored", back: "at once" },
		{ drops: "connection", when: "received", back: "after the rest" },
		{ drops: "connection", when: "stored", back: "after the rest" },
		{ drops: "daemon", when: "received", back: "at once" },
		{ drops: "daemon", when: "stored", back: "at once" },
		{ drops: "daemon", when: "received", back: "after the rest" },
		{ drops: "daemon", when: "stored", back: "after the rest" },
	];

	// The captured run: agents, a shell, a stop, and a resume through SendMessage.
	it.each(
		losses,
	)("ends a recorded run the same with the $drops lost at every output, once $when, and back $back", async (how) => {
		const { tasks } = await sameAtEveryCut(
			recorded("task-runs-send-message-resume"),
			how,
		);
		expect(tasks).toEqual({ tag: "none" });
	});

	// The captured run's query is replaced with a shell in the background and one in the foreground.
	// The next starts with an empty list, as the payload reports it, and runs its own tasks.
	it.each(
		losses.filter(({ back }) => back === "after the rest"),
	)("ends two queries' runs the same with the $drops lost at every output, once $when, until the second has reported", async (how) => {
		const first = recorded("task-runs-send-message-resume").slice(0, 12);
		const second: readonly Fact[] = [
			{ type: "evidence.tasks_snapshot", data: { label: "", tasks: [] } },
			...recorded("task-runs-resume-turn"),
		];
		const { runs } = await sameAtEveryCut([...first, ...second], how, [
			0,
			first.length,
		]);
		// The first query's runs reported no end: only the background ones left a list.
		expect(
			runs
				?.filter(({ state }) => state === "open")
				.map(({ description, checking }) => [description, checking]),
		).toEqual([
			["long sleep", true],
			["count one", true],
			["Create directory two and sleep 4 seconds", false],
		]);
	});

	// A synthetic run, for what no capture shows: a pause, a new description, an end after its list.
	it("ends a run that pauses, is renamed and leaves its list early the same after a restart at every output", async () => {
		const { tasks } = await sameAtEveryCut(recorded("task-runs-resume-turn"), {
			drops: "daemon",
			when: "stored",
			back: "after the rest",
		});
		expect(tasks).toEqual({ tag: "none" });
	});

	it("gives a run 60 s from when its list arrives, after a daemon away for longer", async () => {
		const label = "";
		const run: readonly Fact[] = [
			{
				type: "evidence.task_event",
				data: {
					label,
					key: { taskId: "a", runId: "r1" },
					event: {
						tag: "started",
						taskType: "local_agent",
						description: "long work",
						backgrounded: true,
						ambient: false,
					},
				},
			},
			{ type: "evidence.tasks_snapshot", data: { label, tasks: [] } },
		];
		const now = Date.now();
		const { runs, alarmAt } = await deliver(run, now - 180_000, {
			at: 2,
			when: "stored",
			drops: "daemon",
			back: "after the rest",
		});
		expect(runs).toMatchObject([{ state: "open", checking: true }]);
		expect(alarmAt).toBeGreaterThanOrEqual(now + 60_000);
	});

	it("reads a session that never used a task idle once its restarted daemon hears from it", async () => {
		const { types, runs, tasks } = await deliver([], Date.now(), {
			at: 1,
			when: "stored",
			drops: "daemon",
			back: "at once",
		});
		// The first confirmation's receipt was lost, so it comes again with the second's; one writes.
		expect(types).toEqual([
			"session.created",
			"evidence.process_started",
			"evidence.tasks_confirmed",
			"evidence.process_started",
			"evidence.tasks_confirmed",
		]);
		expect(tasks).toEqual({ tag: "none" });
		expect(
			deriveSessionActivity({
				runs: runs ?? [],
				...(tasks?.tag === "unknown" ? { listUnknown: true } : {}),
				servers: [],
				prompts: { approvals: 0, questions: 0 },
			}).label,
		).toBe("idle");
	});
});
