// The Run Ledger's arm (CONTRACT.md 3.1, 3.12) against real SQLite. How it could fail:
// 1. it folds nothing, or folds a fact twice when an event is projected again;
// 2. replay inserts an outbox row, or the live and replayed folds differ (LI4);
// 3. an effect insert is not keyed, so a second fold of the same token inserts twice;
// 4. its per-session row is rewritten by every activity frame in one phase (A15);
// 5. a second writer's commit leaves its cache stale, so the next fold forks the log;
// 6. a wake's non-terminal turn.completed ends the Run (F18);
// 7. a folded fact does not advance the read model (A.21).
// The ledger effects' executor (3.12, 2.1 row 216, 3.7). How it could fail:
// 8. a ledger row waits in the session lane behind a running send, so a Stop never acts;
// 9. nothing wakes the reactor after the commit that inserts one, so it waits for an unrelated drain;
// 10. its status and effect_outcome land in separate writes, or the outcome is never folded;
// 11. a probe's provider call outlives its retry deadline, or its timeout is not retryable at it;
// 12. a replay of the outcome inserts an outbox row.
// Main's control outcomes (3.4, 3.12, 2.1 row 215). How they could fail:
// 13. a writer that ends a control row (the executor, the refusal sweep, drain's removed-project
//     cancel, pending-prompt retirement) appends no effect_outcome, or appends it in another write;
// 14. an unclaimed row's outcome names a transmission other than 0, or a claimed one's another n;
// 15. the folded outcome leaves the control's issue live, or its replay inserts an outbox row.
// One transaction (3.12, S9.2). How it could fail:
// 16. a provider event commits while the ledger decision it carries fails, or the reverse.
// Transmissions (3.4, D59). How they could fail:
// 17. a runner-held send's fresh-run retry run.requested is a transmission too, so the retry counts
//     twice, once at its request and once at its dispatch;
// 18. a fresh-run retry reserves a second Run, or a direct send's retry is no transmission of its Run.
// Load (3.12). How it could fail:
// 19. a session whose only open work is unknown background tasks reads Quiescent, so a restart's
//     load, which rebuilds only Open rows, skips it.
// Run now (5.1). How it could fail:
// 20. the interrupt after main's input.interrupt_requested folds as a Stop, or a later Stop as Run now.
// Servers (8.2, 8.7). How they could fail:
// 21. a late or repeated server_gone for an older ServerKey removes the entry that replaced it;
// 22. detection of a declared server's own ServerKey overwrites its source or role, or a new
//     ServerKey on the port inherits the declaration;
// 23. a live server leaves anythingMayAct false or the row Quiescent, so a restart's load skips it.
// Driver kind (3.12). How it could fail:
// 24. a session on a named instance ("work-oc") reads as Claude's, so OpenCode's rules never apply.
// OpenCode interactions (2.1 row 205, 3.10). How they could fail:
// 25. an OpenCode permission or question is never folded, so a Stop's commit sees no Pending one;
// 26. it is folded on no label or another session's, or stays Pending after its resolution.
// Outbox outcomes (conduit-test-5dwwx.39). How they could fail:
// 27. an outcome folds but its control row keeps its claim's status, or lands in another write;
// 28. a stale outcome (an earlier transmission) or a duplicate retryable rewrites the row, or one
//     lands on a row already ended;
// 29. a final outcome cannot end a row already retryable at that transmission (refusal, Stop);
// 30. an ended row keeps its images, or a retryable one loses them.
// Task lists (8.3, conduit-test-hyx7k.2). How they could fail:
// 31. a repeated list writes an entry, or its newer display never reaches the reader.
// A list entry the ledger cannot name, and lost work read from Task Runs (conduit-test-hyx7k.14).
// How they could fail:
// 32. beside such an entry a repeated list's newer display of a named run never reaches the reader;
// 33. beside such an entry a named run's failed stop shows no notice;
// 34. a lost process's notice is missing, comes twice, or names another process's lost work;
// 35. a rebuild from the event log forgets that the current list has such an entry.
// 36. beside such an entry the browser's Stop of a named run is refused, or its Stop all is not.
// Stopping (8.4, conduit-test-hyx7k.7). How it could fail:
// 37. a Stop starts no alarm, or one that is not ten seconds from when it was recorded.
// A provider process's end (8.3, conduit-test-hyx7k.8). How they could fail:
// 38. its query's end is not folded, or the cause is dropped, so what Conduit ended reads lost;
// 39. a loss stored before it had a cause no longer decodes, or reads as something else;
// 40. a run it ended is logged without its reason, or again when its runner is lost after it;
// 41. the lost-work notice comes twice for the two, or for work Conduit ended itself.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Logger, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import type {
	EventPayloadMap,
	ProcessEndCause,
} from "../../../src/lib/contracts/stored-event.js";
import { PersistenceProjectTag } from "../../../src/lib/domain/persistence/Services/persistence-service.js";
import { stopTasks } from "../../../src/lib/handlers/background-tasks.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	EventStoreEffectTag,
	makeEventStoreEffect,
} from "../../../src/lib/persistence/effect/event-store-effect.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { makeRetireReplacedProcessPrompts } from "../../../src/lib/persistence/effect/retire-pending-prompts.js";
import {
	ENDED_ROW_COLUMNS,
	type EndedOutboxRow,
	endedRowOutcome,
	ledgerTasksWakes,
	makeRunLedgerArm,
} from "../../../src/lib/persistence/effect/run-ledger-arm.js";
import { loadLedgerView } from "../../../src/lib/persistence/effect/run-ledger-store.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../src/lib/persistence/events.js";
import {
	type ProjectGate,
	ProviderSideEffectReactor,
} from "../../../src/lib/provider/orchestration-side-effect-reactor.js";
import { ProviderRegistry } from "../../../src/lib/provider/provider-registry.js";
import { makeSessionCreatedEvent } from "../../helpers/persistence-factories.js";

const withStore = <A, E>(
	effect: Effect.Effect<A, E, PersistenceEffectContext>,
) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-arm-"))),
		(dir) =>
			effect.pipe(
				Effect.provide(
					makePersistenceEffectLayer(join(dir, "events.db"), "test-project"),
				),
			),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

const at = (createdAt: number, metadata = {}, provider?: string) => ({
	createdAt,
	metadata,
	...(provider ? { provider } : {}),
});

/** One input admitted, handed off, requested, started; then the Stop's interrupt. */
const turn = (sessionId: string, provider: "claude" | "opencode") => [
	makeSessionCreatedEvent(sessionId, { provider, createdAt: 1000 }),
	canonicalEvent(
		"input.admitted",
		sessionId,
		{
			sessionId,
			inputId: "u1",
			delivery: "queue",
			request: { text: "hi", images: [] },
		},
		at(1001),
	),
	canonicalEvent(
		"input.sent",
		sessionId,
		{ sessionId, inputId: "u1" },
		at(1002),
	),
	canonicalEvent(
		"run.requested",
		sessionId,
		{ runId: "r1", inputId: "u1" },
		at(1003, { runId: "r1" }),
	),
	canonicalEvent(
		"run.started",
		sessionId,
		{ inputId: "u1", requestedRunId: "r1" },
		at(1004, { runId: "r1" }, provider),
	),
];

const ledgerRows = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return {
		entries: yield* sql<{
			session_id: string;
			entry_seq: number;
			event_sequence: number;
			cause_json: string;
			changes_json: string;
		}>`SELECT session_id, entry_seq, event_sequence, cause_json, changes_json
			FROM run_ledger_entries ORDER BY session_id, entry_seq`,
		sessions:
			yield* sql`SELECT session_id, provider, state, alarm_at FROM run_ledger_sessions ORDER BY session_id`,
		outbox: yield* sql<{
			command_id: string;
			effect_type: string;
			status: string;
			payload_json: string;
		}>`SELECT command_id, effect_type, status, payload_json FROM provider_command_outbox
			WHERE effect_type IN ('probe', 'stop_task', 'cancel_request') ORDER BY request_sequence`,
	};
});

const projectOnline = (events: readonly CanonicalEvent[]) =>
	Effect.gen(function* () {
		const store = yield* EventStoreEffectTag;
		const runner = yield* ProjectionRunnerEffectTag;
		yield* runner.recover();
		for (const event of events)
			yield* runner.projectEvent(yield* store.append(event));
	});

describe("Run Ledger arm", () => {
	it.effect(
		"reads a session on a named OpenCode instance as OpenCode's, from its model pick's harness",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* projectOnline([
						makeSessionCreatedEvent("s1", {
							provider: "work-oc",
							createdAt: 1000,
						}),
						canonicalEvent(
							"session.model_changed",
							"s1",
							{
								sessionId: "s1",
								modelId: "claude-sonnet",
								providerId: "anthropic",
							},
							at(1000),
						),
						...turn("s1", "opencode").slice(1),
					]);
					expect((yield* ledgerRows).sessions).toMatchObject([
						{ session_id: "s1", provider: "opencode" },
					]);
				}),
			),
	);

	it.effect(
		"folds main's events in the projecting write; a wake's turn.completed ends nothing",
		() =>
			withStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* projectOnline([
						...turn("s1", "claude"),
						canonicalEvent(
							"turn.completed",
							"s1",
							{ messageId: "m1" },
							at(1005, { runId: "r1" }, "claude"),
						),
					]);
					const ended = yield* ledgerRows;
					const endedView = yield* loadLedgerView("s1");
					expect(ended.entries.length).toBeGreaterThan(0);
					expect(ended.sessions).toEqual([
						{
							session_id: "s1",
							provider: "claude",
							state: "Quiescent",
							alarm_at: null,
						},
					]);
					expect((yield* loadLedgerView("s1"))?.active).toBeUndefined();
					// A.21: the session row took the last folded event's version.
					const [session] = yield* sql<{
						version: number;
					}>`SELECT version FROM sessions WHERE id = 's1'`;
					expect(session?.version).toBeGreaterThan(0);

					// F18: a wake's turn.completed under the ended Run is main's non-terminal one; the
					// decider counts its fact and changes no other record.
					yield* projectOnline([
						canonicalEvent(
							"turn.completed",
							"s1",
							{ messageId: "m2" },
							at(1006, { runId: "r1" }, "claude"),
						),
					]);
					const woken = yield* ledgerRows;
					expect(woken.sessions).toEqual(ended.sessions);
					expect(yield* loadLedgerView("s1")).toEqual(endedView);
					expect(
						woken.entries
							.slice(ended.entries.length)
							.map((entry) =>
								(JSON.parse(entry.changes_json) as { kind: string }[]).map(
									(change) => change.kind,
								),
							),
					).toEqual([["session"]]);
				}),
			),
	);

	it.effect(
		"inserts a Stop's ledger effects once live, and replay rebuilds the same fold with no outbox row",
		() =>
			Effect.gen(function* () {
				const events = [
					...turn("s1", "opencode"),
					canonicalEvent(
						"interrupt.requested",
						"s1",
						{ providerProcessId: "p1", stop: null },
						at(1010, { commandId: "c-stop" }),
					),
				];
				const online = yield* withStore(
					Effect.gen(function* () {
						yield* projectOnline(events);
						return {
							rows: yield* ledgerRows,
							view: yield* loadLedgerView("s1"),
						};
					}),
				);
				expect(online.rows.outbox.map((row) => row.effect_type).sort()).toEqual(
					["cancel_request", "probe"],
				);
				expect(
					online.rows.outbox.every((row) => row.status === "pending"),
				).toBe(true);
				const probe = online.rows.outbox.find(
					(row) => row.effect_type === "probe",
				);
				// 3.7: a probe carries its retry deadline, issue + probeMs.
				expect(JSON.parse(probe?.payload_json ?? "{}").deadlineAt).toBe(
					1010 + 30_000,
				);

				const replayed = yield* withStore(
					Effect.gen(function* () {
						const store = yield* EventStoreEffectTag;
						const runner = yield* ProjectionRunnerEffectTag;
						for (const event of events) yield* store.append(event);
						yield* runner.recover();
						return {
							rows: yield* ledgerRows,
							view: yield* loadLedgerView("s1"),
						};
					}),
				);
				// 3.1, A.20 trace 2: replay folds the same entries and issues nothing.
				expect(replayed.rows.outbox).toEqual([]);
				expect(replayed.rows.entries).toEqual(online.rows.entries);
				expect(replayed.rows.sessions).toEqual(online.rows.sessions);
				expect(replayed.view).toEqual(online.view);
			}),
	);

	it.effect(
		"changes the session row's value only when the view does, across activity frames",
		() =>
			withStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					// Every decided event advances the row's event_sequence (LI11); its value is the rest.
					yield* sql`CREATE TABLE row_writes (n INTEGER)`;
					yield* sql`CREATE TRIGGER count_insert AFTER INSERT ON run_ledger_sessions
						BEGIN INSERT INTO row_writes VALUES (1); END`;
					yield* sql`CREATE TRIGGER count_update AFTER UPDATE ON run_ledger_sessions
						WHEN OLD.provider IS NOT NEW.provider OR OLD.state IS NOT NEW.state
							OR OLD.alarm_at IS NOT NEW.alarm_at OR OLD.active_run_id IS NOT NEW.active_run_id
						BEGIN INSERT INTO row_writes VALUES (1); END`;
					yield* projectOnline([
						...turn("s1", "claude"),
						canonicalEvent(
							"turn.completed",
							"s1",
							{ messageId: "m1" },
							at(1005, { runId: "r1" }, "claude"),
						),
					]);
					const counts = sql<{ writes: number; entries: number }>`SELECT
						(SELECT COUNT(*) FROM row_writes) AS writes,
						(SELECT COUNT(*) FROM run_ledger_entries) AS entries`;
					const [before] = yield* counts;
					// Twenty wake frames in the Ended phase: each folds a fact, none changes the row.
					yield* projectOnline(
						Array.from({ length: 20 }, (_, index) =>
							canonicalEvent(
								"turn.completed",
								"s1",
								{ messageId: `wake-${index}` },
								at(2000 + index, { runId: "r1" }, "claude"),
							),
						),
					);
					const [after] = yield* counts;
					expect(after?.entries).toBe((before?.entries ?? 0) + 20);
					expect(after?.writes).toBe(before?.writes);
					expect(
						yield* sql`SELECT l.event_sequence = (SELECT MAX(sequence) FROM events) AS decided
							FROM run_ledger_sessions l WHERE l.session_id = 's1'`,
					).toEqual([{ decided: 1 }]);
				}),
			),
	);

	it.effect(
		"reloads a session another writer folded into, never folding on a stale cache",
		() =>
			withStore(
				Effect.gen(function* () {
					const store = yield* EventStoreEffectTag;
					const sql = yield* SqlClient.SqlClient;
					const [created, ...rest] = turn("s1", "claude");
					if (!created) return;
					yield* projectOnline([created]);
					const first = makeRunLedgerArm();
					const second = makeRunLedgerArm();
					const project = (
						arm: ReturnType<typeof makeRunLedgerArm>,
						event: CanonicalEvent,
					) =>
						Effect.gen(function* () {
							const stored = yield* store.append(event);
							yield* sql.withTransaction(
								arm.project(stored, { version: stored.sequence }),
							);
						});
					const [admitted, sent, requested, started] = rest;
					if (!admitted || !sent || !requested || !started) return;
					yield* project(first, admitted);
					yield* project(first, sent);
					yield* project(second, requested);
					yield* project(first, started);
					const entries = yield* sql<{
						entry_seq: number;
					}>`SELECT entry_seq FROM run_ledger_entries WHERE session_id = 's1' ORDER BY entry_seq`;
					expect(entries.map(({ entry_seq }) => entry_seq)).toEqual(
						entries.map((_, index) => index + 1),
					);
					// The first arm folded run.started onto the second's run.requested: a Run is active.
					expect((yield* loadLedgerView("s1"))?.active).toBeDefined();
				}),
			),
	);

	it.effect(
		"D59: a runner-held fresh-run retry is one transmission, its dispatch; a direct send's run.requested is one",
		() =>
			withStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					// The direct marker's event, its token the runId it names (3.4).
					const marker = (
						sessionId: string,
						runId: string,
						createdAt: number,
					) =>
						canonicalEvent(
							"evidence.delivery_indeterminate",
							sessionId,
							{ runId, commandId: "c1" },
							at(createdAt, { runId }),
						);
					const step = (event: CanonicalEvent) =>
						Effect.gen(function* () {
							const entries = sql<{
								n: number;
							}>`SELECT COUNT(*) AS n FROM run_ledger_entries`;
							const [before] = yield* entries;
							yield* projectOnline([event]);
							const [after] = yield* entries;
							const view = yield* loadLedgerView(event.sessionId);
							return {
								folded: (after?.n ?? 0) > (before?.n ?? 0),
								runId: view?.active?.runId,
								inputs: view?.active?.inputs.map((input) => input.state.tag),
								live: view?.live.map((issue) =>
									issue.tag === "Main" ? issue.commandId : issue.token,
								),
							};
						});
					// Main's retry on a fresh run (4.8): a new runId for an input Run r1 holds.
					const retry = (sessionId: string) =>
						canonicalEvent(
							"run.requested",
							sessionId,
							{ runId: "r2", inputId: "u1" },
							at(1007, { runId: "r2" }),
						);
					// Claude: dispatched as c1's transmission 1, then released unsent (an unlaunch, 3.6).
					yield* projectOnline([
						...turn("s1", "claude").slice(0, 4),
						canonicalEvent(
							"evidence.process_started",
							"s1",
							{ runnerId: "rn", label: "rn:1", reattached: false },
							at(1004, {}, "claude"),
						),
						canonicalEvent(
							"run.dispatched",
							"s1",
							{ runId: "r1", runnerId: "rn", commandId: "c1", transmission: 1 },
							at(1005, { runId: "r1" }, "claude"),
						),
						canonicalEvent(
							"run.released",
							"s1",
							{
								runId: "r1",
								runnerId: "rn",
								commandId: "c1",
								transmission: 1,
								reason: "NotSent",
							},
							at(1006, { runId: "r1" }, "claude"),
						),
					]);
					const held = [
						yield* step(retry("s1")),
						yield* step(marker("s1", "r2", 1008)),
						yield* step(
							canonicalEvent(
								"run.dispatched",
								"s1",
								{
									runId: "r2",
									runnerId: "rn",
									commandId: "c1",
									transmission: 2,
								},
								at(1009, { runId: "r2" }, "claude"),
							),
						),
					];
					// 17, 18: the retry names Run r1 and transmits nothing; the marker naming r2 finds no
					// transmission; the dispatch is the retry's one transmission, which moves its input to
					// Dispatching (3.9, 4.11).
					expect(held).toEqual([
						{ folded: true, runId: "r1", inputs: ["Queued"], live: [] },
						{ folded: false, runId: "r1", inputs: ["Queued"], live: [] },
						{
							folded: true,
							runId: "r1",
							inputs: ["Dispatching"],
							live: ["c1"],
						},
					]);

					// OpenCode: run.requested r1 is the direct start's transmission, under its input's id.
					yield* projectOnline(turn("s2", "opencode").slice(0, 4));
					const direct = [
						yield* step(marker("s2", "r9", 1006)),
						yield* step(retry("s2")),
						yield* step(marker("s2", "r2", 1008)),
					];
					// 18: an unknown runId is no transmission; the retry names Run r1 and is one.
					expect(direct).toEqual([
						{
							folded: false,
							runId: "r1",
							inputs: ["Dispatching"],
							live: ["u1"],
						},
						{
							folded: true,
							runId: "r1",
							inputs: ["Dispatching"],
							live: ["u1"],
						},
						{ folded: true, runId: "r1", inputs: ["Delivered"], live: ["u1"] },
					]);
				}),
			),
	);

	it.effect(
		"keeps a session with only unknown background tasks Open, the row a restart's load rebuilds",
		() =>
			Effect.gen(function* () {
				const dir = mkdtempSync(join(tmpdir(), "run-ledger-arm-"));
				const file = join(dir, "events.db");
				const open = <A, E>(
					effect: Effect.Effect<A, E, PersistenceEffectContext>,
				) =>
					effect.pipe(
						Effect.provide(makePersistenceEffectLayer(file, "test-project")),
					);
				const process = (sessionId: string, reattached: boolean) =>
					canonicalEvent(
						"evidence.process_started",
						sessionId,
						{
							runnerId: `rn-${sessionId}`,
							label: `rn-${sessionId}:1`,
							reattached,
						},
						at(1004, {}, "claude"),
					);
				const observed = Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					return {
						rows: yield* sql`SELECT session_id, state FROM run_ledger_sessions ORDER BY session_id`,
						tasks: (yield* loadLedgerView("s1"))?.tasks,
					};
				});
				const before = yield* open(
					Effect.gen(function* () {
						// s1's runner survived a restart: its tasks are unknown, its only open work. s2's
						// is fresh, with none.
						yield* projectOnline([
							makeSessionCreatedEvent("s1", {
								provider: "claude",
								createdAt: 1000,
							}),
							process("s1", true),
							makeSessionCreatedEvent("s2", {
								provider: "claude",
								createdAt: 1000,
							}),
							process("s2", false),
						]);
						return yield* observed;
					}),
				);
				// A fresh graph over the same file, as a restart's.
				const after = yield* open(
					Effect.gen(function* () {
						yield* (yield* ProjectionRunnerEffectTag).recover();
						return yield* observed;
					}),
				).pipe(
					Effect.ensuring(
						Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
					),
				);
				// 19: the row is Open, so the load rebuilds s1 with its tasks unknown.
				expect(before).toEqual({
					rows: [
						{ session_id: "s1", state: "Open" },
						{ session_id: "s2", state: "Quiescent" },
					],
					tasks: { tag: "unknown", label: "rn-s1:1" },
				});
				expect(after).toEqual(before);
			}),
	);

	it.effect(
		"folds an OpenCode permission and question as Pending on the session's current label until resolved",
		() =>
			withStore(
				Effect.gen(function* () {
					const pending = Effect.map(loadLedgerView("s1"), (view) =>
						view?.interactions.filter(({ tag }) => tag === "Pending"),
					);
					yield* projectOnline([
						makeSessionCreatedEvent("s1", {
							provider: "opencode",
							createdAt: 1000,
						}),
						canonicalEvent(
							"evidence.process_started",
							"s1",
							{ runnerId: "oc-1", label: "oc-1:0", reattached: false },
							at(1001),
						),
						canonicalEvent(
							"permission.asked",
							"s1",
							{
								id: "perm-1",
								sessionId: "s1",
								toolName: "bash",
								input: { command: "ls" },
							},
							at(1002),
						),
						canonicalEvent(
							"question.asked",
							"s1",
							{ id: "q-1", sessionId: "s1", questions: [] },
							at(1003),
						),
					]);
					expect(yield* pending).toEqual([
						{ tag: "Pending", interactionId: "perm-1", kind: "permission" },
						{ tag: "Pending", interactionId: "q-1", kind: "question" },
					]);
					yield* projectOnline([
						canonicalEvent(
							"permission.resolved",
							"s1",
							{ id: "perm-1", decision: "once" },
							at(1004),
						),
						canonicalEvent(
							"question.resolved",
							"s1",
							{ id: "q-1", answers: {} },
							at(1005),
						),
					]);
					expect(yield* pending).toEqual([]);
				}),
			),
	);
	it.effect(
		"folds the interrupt after input.interrupt_requested as Run now, and the next one as a Stop",
		() =>
			withStore(
				Effect.gen(function* () {
					const interrupt = (createdAt: number, commandId: string) =>
						canonicalEvent(
							"interrupt.requested",
							"s1",
							{ providerProcessId: "p1", stop: null },
							at(createdAt, { commandId }, "claude"),
						);
					yield* projectOnline([
						...turn("s1", "claude"),
						// Dispatched on a runner, so the Run now leaves Run r1 interrupting for the Stop.
						canonicalEvent(
							"evidence.process_started",
							"s1",
							{ runnerId: "R1", label: "R1:1", reattached: false },
							at(1004, {}, "claude"),
						),
						canonicalEvent(
							"run.dispatched",
							"s1",
							{ runId: "r1", runnerId: "R1", commandId: "c1", transmission: 1 },
							at(1004, {}, "claude"),
						),
						canonicalEvent(
							"input.interrupt_requested",
							"s1",
							{ sessionId: "s1", inputId: "u1" },
							at(1005),
						),
						interrupt(1006, "k1"),
						interrupt(1007, "k2"),
					]);
					// 20: each commit interrupts Run r1 under its own kind, k1 as Run now and k2 as a Stop.
					expect(
						(yield* ledgerRows).entries.flatMap(({ changes_json }) =>
							(
								JSON.parse(changes_json) as {
									kind: string;
									value: { runId?: string; by?: string } | null;
								}[]
							).flatMap((change) =>
								change.kind === "run" && change.value?.by !== undefined
									? [{ runId: change.value.runId, by: change.value.by }]
									: [],
							),
						),
					).toEqual([
						{ runId: "r1", by: "run_now" },
						{ runId: "r1", by: "stop" },
					]);
				}),
			),
	);
	it.live(
		"runs a Stop's ledger effects beside a running send, woken by their commit, each outcome folded in its write",
		() =>
			Effect.gen(function* () {
				const interrupts: string[] = [];
				const opened = turn("s1", "opencode");
				const stop = canonicalEvent(
					"interrupt.requested",
					"s1",
					{ providerProcessId: "p1", stop: null },
					at(1010, { commandId: "c-stop" }),
				);
				const online = yield* withStore(
					Effect.scoped(
						Effect.gen(function* () {
							const sql = yield* SqlClient.SqlClient;
							const commit = yield* makeCommitAndSignal;
							yield* projectOnline(opened);
							// A running send holds the session lane (8).
							yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id,
								project_key, session_id, provider_id, effect_type, payload_json, run_id,
								provider_process_id, recorded_status, attempt_count, requested_at, updated_at)
								VALUES (1, 'send', 'test-project', 's1', 'opencode', 'send_turn', '{}', 'r1',
									NULL, 'running', 1, 1003, 1003)`;
							const reactor = new ProviderSideEffectReactor({
								sql,
								write: commit.write,
								ingestion: {
									ingest: () => Effect.die("unused"),
									ingestBatch: () => Effect.die("unused"),
								},
								registry: new ProviderRegistry([
									{
										providerId: "opencode",
										generateTextEffect: () => Effect.die("unused"),
										discoverEffect: () => Effect.die("unused"),
										sendTurnEffect: () => Effect.die("unused"),
										interruptTurnEffect: (sessionId) =>
											Effect.sync(() => {
												interrupts.push(sessionId);
											}),
										// The probe never answers: its deadline bounds it (11).
										getNativeSessionEffect: () => Effect.never,
										resolvePermissionEffect: () => Effect.void,
										resolveQuestionEffect: () => Effect.void,
										shutdownEffect: () => Effect.void,
										endSessionEffect: () => Effect.void,
									},
								]),
								scope: yield* Scope.Scope,
								// 50 ms before the probe's deadline, issue 1010 + probeMs.
								nowMs: () => 1010 + 30_000 - 50,
							});
							yield* reactor.drain();
							// The Stop's commit inserts the effects; its wake alone runs them (9).
							yield* commit([stop]);
							const ledgerOutbox = sql<{
								command_id: string;
								effect_type: string;
								status: string;
								attempt_count: number;
								next_attempt_at: number | null;
							}>`SELECT command_id, effect_type, status, attempt_count, next_attempt_at
								FROM provider_command_outbox WHERE effect_type <> 'send_turn' ORDER BY effect_type`;
							for (let tries = 0; tries < 200; tries++) {
								const rows = yield* ledgerOutbox;
								if (
									rows.length === 2 &&
									rows.every(
										(row) =>
											row.status !== "pending" && row.status !== "running",
									)
								)
									break;
								yield* Effect.sleep(10);
							}
							return {
								outbox: yield* ledgerOutbox,
								send: yield* sql`SELECT status FROM provider_command_outbox WHERE command_id = 'send'`,
								outcomes: yield* sql<{
									sequence: number;
									data: string;
								}>`SELECT sequence, data FROM events WHERE type = 'evidence.effect_outcome' ORDER BY sequence`,
								folded: yield* sql<{
									event_sequence: number;
								}>`SELECT DISTINCT event_sequence FROM run_ledger_entries ORDER BY event_sequence`,
								// The reactor's outcome events, as canonical events for the replay.
								answers: (yield* (yield* EventStoreEffectTag).readFromSequence(
									0,
								)).flatMap((event) =>
									event.type === "evidence.effect_outcome"
										? [
												canonicalEvent(
													event.type,
													event.sessionId,
													event.data,
													{
														createdAt: event.createdAt,
														provider: event.provider,
														metadata: event.metadata,
													},
												),
											]
										: [],
								),
								rows: yield* ledgerRows,
							};
						}),
					),
				);
				expect(interrupts).toEqual(["s1"]);
				expect(online.send).toEqual([{ status: "running" }]);
				expect(online.outbox.map(({ command_id: _, ...row }) => row)).toEqual([
					{
						effect_type: "cancel_request",
						status: "completed",
						attempt_count: 1,
						next_attempt_at: null,
					},
					{
						effect_type: "probe",
						status: "retryable_failed",
						attempt_count: 1,
						next_attempt_at: null,
					},
				]);
				const outcomes = online.outcomes.map((row) => JSON.parse(row.data));
				expect(outcomes).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							commandId: online.outbox[0]?.command_id,
							transmission: 1,
							outcome: { tag: "succeeded" },
						}),
						expect.objectContaining({
							commandId: online.outbox[1]?.command_id,
							transmission: 1,
							outcome: { tag: "retryable", retryAt: 1010 + 30_000 },
						}),
					]),
				);
				// 10: each outcome was folded in the write that appended it.
				for (const { sequence } of online.outcomes)
					expect(online.folded.map((row) => row.event_sequence)).toContain(
						sequence,
					);

				// 12: a cold replay of the same log folds the same entries and inserts no row.
				const replayed = yield* withStore(
					Effect.gen(function* () {
						const store = yield* EventStoreEffectTag;
						const runner = yield* ProjectionRunnerEffectTag;
						for (const event of [...opened, stop, ...online.answers])
							yield* store.append(event);
						yield* runner.recover();
						return yield* ledgerRows;
					}),
				);
				expect(replayed.outbox).toEqual([]);
				expect(replayed.entries).toEqual(online.rows.entries);
				expect(replayed.sessions).toEqual(online.rows.sessions);
			}),
	);
	it.live(
		"calls a Stop's idle probe only after its cancel_request's call returns, so the probe is issued after the abort (CONTRACT.md 3101-3103)",
		() =>
			Effect.gen(function* () {
				const calls: string[] = [];
				yield* withStore(
					Effect.scoped(
						Effect.gen(function* () {
							const sql = yield* SqlClient.SqlClient;
							const commit = yield* makeCommitAndSignal;
							yield* projectOnline(turn("s1", "opencode"));
							const reactor = new ProviderSideEffectReactor({
								sql,
								write: commit.write,
								ingestion: {
									ingest: () => Effect.die("unused"),
									ingestBatch: () => Effect.die("unused"),
								},
								registry: new ProviderRegistry([
									{
										providerId: "opencode",
										generateTextEffect: () => Effect.die("unused"),
										discoverEffect: () => Effect.die("unused"),
										sendTurnEffect: () => Effect.die("unused"),
										// The abort's call blocks, as OpenCode's does while the turn winds down.
										interruptTurnEffect: () =>
											Effect.sync(() => calls.push("abort called")).pipe(
												Effect.andThen(Effect.sleep(50)),
												Effect.andThen(
													Effect.sync(() => calls.push("abort returned")),
												),
											),
										getNativeSessionEffect: () =>
											Effect.sync(() => {
												calls.push("probe called");
												return undefined;
											}),
										resolvePermissionEffect: () => Effect.void,
										resolveQuestionEffect: () => Effect.void,
										shutdownEffect: () => Effect.void,
										endSessionEffect: () => Effect.void,
									},
								]),
								scope: yield* Scope.Scope,
								nowMs: () => 1010,
							});
							yield* reactor.drain();
							yield* commit([
								canonicalEvent(
									"interrupt.requested",
									"s1",
									{ providerProcessId: "p1", stop: null },
									at(1010, { commandId: "c-stop" }),
								),
							]);
							for (let tries = 0; tries < 200 && calls.length < 3; tries++)
								yield* Effect.sleep(10);
						}),
					),
				);
				expect(calls).toEqual([
					"abort called",
					"abort returned",
					"probe called",
				]);
			}),
	);
	it.live(
		"appends one effect_outcome where each writer ends a control row, n 0 when unclaimed",
		() =>
			Effect.gen(function* () {
				const interrupts: string[] = [];
				// s2 lives in a project that is later removed; the others in test-project.
				const opened = ["s1", "s2", "s3", "s4"].map((id) =>
					turn(id, "opencode"),
				);
				const stops = ["s1", "s2", "s3", "s4"].map((id, index) =>
					canonicalEvent(
						"interrupt.requested",
						id,
						{ providerProcessId: "p1", stop: null },
						at(1010, { commandId: `c${index + 1}` }),
					),
				);
				const online = yield* withStore(
					Effect.scoped(
						Effect.gen(function* () {
							const sql = yield* SqlClient.SqlClient;
							const commit = yield* makeCommitAndSignal;
							const runner = yield* ProjectionRunnerEffectTag;
							const local = yield* EventStoreEffectTag;
							const gone = yield* makeEventStoreEffect.pipe(
								Effect.provideService(PersistenceProjectTag, {
									projectId: "gone",
								}),
							);
							yield* runner.recover();
							for (const [index, events] of opened.entries())
								for (const event of [...events, stops[index]])
									if (event)
										yield* runner.projectEvent(
											yield* (index === 1 ? gone : local).append(event),
										);
							const live = (sessionId: string) =>
								loadLedgerView(sessionId).pipe(
									Effect.map((view) =>
										(view?.live ?? []).flatMap((issued) =>
											// Main's controls; u1 is the running turn's send.
											issued.tag === "Main" && issued.commandId !== "u1"
												? [issued.commandId]
												: [],
										),
									),
								);
							const issued = [
								yield* live("s1"),
								yield* live("s2"),
								yield* live("s3"),
								yield* live("s4"),
							];
							const control = (index: number) =>
								sql`INSERT INTO provider_command_outbox (request_sequence, command_id,
									project_key, session_id, provider_id, effect_type, payload_json, run_id,
									provider_process_id, recorded_status, attempt_count, requested_at, updated_at)
									VALUES (${100 + index}, ${`c${index + 1}`}, ${index === 1 ? "gone" : "test-project"},
										${`s${index + 1}`}, 'opencode', 'interrupt_turn',
										${JSON.stringify({ type: "interrupt_turn", sessionId: `s${index + 1}`, providerProcessId: "p1", stop: null })},
										'r1', ${index === 0 || index === 3 ? "p1" : null}, 'pending', 0, 1010, 1010)`;
							const reactor = (
								projectGate?: (projectId: string) => Effect.Effect<ProjectGate>,
							) =>
								new ProviderSideEffectReactor({
									sql,
									write: commit.write,
									ingestion: {
										ingest: () => Effect.die("unused"),
										ingestBatch: () => Effect.die("unused"),
									},
									registry: new ProviderRegistry([
										{
											providerId: "opencode",
											generateTextEffect: () => Effect.die("unused"),
											discoverEffect: () => Effect.die("unused"),
											sendTurnEffect: () => Effect.die("unused"),
											interruptTurnEffect: (sessionId) =>
												Effect.sync(() => {
													interrupts.push(sessionId);
												}),
											getNativeSessionEffect: () => Effect.succeed(undefined),
											// c1's process is live; c4's expired with it but is retired by its session.
											getControlProcessIdEffect: () => Effect.succeed("p1"),
											resolvePermissionEffect: () => Effect.void,
											resolveQuestionEffect: () => Effect.void,
											shutdownEffect: () => Effect.void,
											endSessionEffect: () => Effect.void,
										},
									]),
									...(projectGate ? { projectGate } : {}),
									nowMs: () => 2000,
								});
							// Pending-prompt retirement ends c4, bound to the expired process p1.
							yield* control(3);
							const retire = yield* makeRetireReplacedProcessPrompts;
							yield* retire(null, { sessionId: "s4", expiredProcessId: "p1" });
							// The refusal sweep ends c3, and every ledger row still open.
							yield* control(2);
							yield* reactor(() => Effect.succeed("removed" as const)).drain();
							// drain cancels c2, whose project is no longer registered.
							yield* control(1);
							const removedProjectDrain = reactor((projectId) =>
								Effect.succeed(projectId === "gone" ? "removed" : "served"),
							).drain();
							yield* removedProjectDrain;
							// The executor claims c1 and records its success.
							yield* control(0);
							yield* removedProjectDrain;
							return {
								issued,
								after: [
									yield* live("s1"),
									yield* live("s2"),
									yield* live("s3"),
									yield* live("s4"),
								],
								controls:
									yield* sql`SELECT command_id, status, attempt_count FROM provider_command_outbox
									WHERE effect_type = 'interrupt_turn' ORDER BY command_id`,
								outcomes: yield* sql<{
									sequence: number;
									project_id: string;
									data: string;
								}>`SELECT sequence, project_id, data FROM events
									WHERE type = 'evidence.effect_outcome'
										AND json_extract(data, '$.token') IS NULL ORDER BY sequence`,
								folded: yield* sql<{
									event_sequence: number;
								}>`SELECT DISTINCT event_sequence FROM run_ledger_entries`,
								// Both projects' outcomes, as canonical events: the read is not project-scoped.
								answers: (yield* local.readFromSequence(0)).flatMap((event) =>
									event.type === "evidence.effect_outcome"
										? [
												canonicalEvent(
													event.type,
													event.sessionId,
													event.data,
													{
														createdAt: event.createdAt,
														provider: event.provider,
														metadata: event.metadata,
													},
												),
											]
										: [],
								),
								rows: yield* ledgerRows,
							};
						}),
					),
				);
				expect(online.issued).toEqual([["c1"], ["c2"], ["c3"], ["c4"]]);
				expect(interrupts).toEqual(["s1"]);
				expect(online.controls).toEqual([
					{ command_id: "c1", status: "completed", attempt_count: 1 },
					{ command_id: "c2", status: "cancelled", attempt_count: 0 },
					{ command_id: "c3", status: "cancelled", attempt_count: 0 },
					{ command_id: "c4", status: "cancelled", attempt_count: 0 },
				]);
				// 13, 14: one outcome per ended control, in its row's project.
				expect(
					online.outcomes.map(({ project_id, data }) => ({
						project_id,
						...JSON.parse(data),
					})),
				).toEqual([
					{
						project_id: "test-project",
						commandId: "c4",
						transmission: 0,
						outcome: { tag: "permanent", code: "provider_process_gone" },
					},
					{
						project_id: "test-project",
						commandId: "c3",
						transmission: 0,
						outcome: { tag: "permanent", code: "project_inactive" },
					},
					{
						project_id: "gone",
						commandId: "c2",
						transmission: 0,
						outcome: { tag: "permanent", code: "project_inactive" },
					},
					{
						project_id: "test-project",
						commandId: "c1",
						transmission: 1,
						outcome: { tag: "succeeded" },
					},
				]);
				// 15: each was folded in its write; a swept control's issue ends, while c1's delivered
				// interrupt stays live until its Run ends.
				for (const { sequence } of online.outcomes)
					expect(online.folded.map((row) => row.event_sequence)).toContain(
						sequence,
					);
				expect(online.after).toEqual([["c1"], [], [], []]);

				// 15: a cold replay of both projects' logs folds the same and inserts no row.
				const replayed = yield* withStore(
					Effect.gen(function* () {
						const local = yield* EventStoreEffectTag;
						const gone = yield* makeEventStoreEffect.pipe(
							Effect.provideService(PersistenceProjectTag, {
								projectId: "gone",
							}),
						);
						const runner = yield* ProjectionRunnerEffectTag;
						for (const event of [
							...opened.flatMap((events, index) => [
								...events,
								...(stops[index] ? [stops[index]] : []),
							]),
							...online.answers,
						])
							yield* (event.sessionId === "s2" ? gone : local).append(event);
						yield* runner.recover();
						return yield* ledgerRows;
					}),
				);
				expect(replayed.outbox).toEqual([]);
				expect(replayed.entries).toEqual(online.rows.entries);
				expect(replayed.sessions).toEqual(online.rows.sessions);
			}),
	);

	it.effect(
		"writes each control outcome onto its row, and a stale or duplicate one onto none",
		() =>
			withStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const commit = yield* makeCommitAndSignal;
					yield* commit(turn("s1", "opencode"));
					const control = (commandId: string, requestSequence: number) =>
						sql`INSERT INTO provider_command_outbox (request_sequence, command_id,
							project_key, session_id, provider_id, effect_type, payload_json, run_id,
							provider_process_id, recorded_status, attempt_count, requested_at, updated_at)
							VALUES (${requestSequence}, ${commandId}, 'test-project', 's1',
								'opencode', 'resolve_permission',
								${JSON.stringify({ type: "resolve_permission", sessionId: "s1", images: ["a"] })},
								'r1', 'p1', 'running', 1, 1010, 1010)`;
					const outcome = (
						commandId: string,
						transmission: number,
						result: EventPayloadMap["evidence.effect_outcome"]["outcome"],
						createdAt: number,
					) =>
						commit([
							canonicalEvent(
								"evidence.effect_outcome",
								"s1",
								{ commandId, transmission, outcome: result },
								at(createdAt, {}, "opencode"),
							),
						]);
					const row = (commandId: string) =>
						sql<{
							status: string;
							error_code: string | null;
							next_attempt_at: number | null;
							settled_transmission: number | null;
							images: string | null;
							updated_at: number;
						}>`SELECT status, error_code, next_attempt_at, settled_transmission,
							json_extract(payload_json, '$.images') AS images, updated_at
							FROM provider_command_outbox WHERE command_id = ${commandId}`.pipe(
							Effect.map(([found]) => found),
						);
					yield* control("c1", 100);
					// 27, 30: the claim's retryable outcome is the row's, its images kept for the retry.
					yield* outcome(
						"c1",
						1,
						{ tag: "retryable", retryAt: 5000, code: "busy" },
						2000,
					);
					const retrying = {
						status: "retryable_failed",
						error_code: "busy",
						next_attempt_at: 5000,
						settled_transmission: 1,
						images: '["a"]',
						updated_at: 2000,
					};
					expect(yield* row("c1")).toEqual(retrying);
					// 28: a duplicate retryable, and an earlier transmission's outcome, change nothing.
					yield* outcome("c1", 1, { tag: "retryable", retryAt: 9000 }, 2100);
					yield* outcome("c1", 0, { tag: "permanent", code: "late" }, 2200);
					expect(yield* row("c1")).toEqual(retrying);
					// The retry's claim is the executor's; transmission 1's late success is stale.
					yield* sql`UPDATE provider_command_outbox SET recorded_status = 'running', attempt_count = 2
						WHERE command_id = 'c1'`;
					yield* outcome("c1", 1, { tag: "succeeded" }, 2300);
					expect((yield* row("c1"))?.status).toBe("running");
					// 27, 30: a lost process cancels the row and trims its images.
					yield* outcome(
						"c1",
						2,
						{ tag: "permanent", code: "provider_process_gone" },
						2400,
					);
					const cancelled = {
						status: "cancelled",
						error_code: "provider_process_gone",
						next_attempt_at: null,
						settled_transmission: 2,
						images: null,
						updated_at: 2400,
					};
					expect(yield* row("c1")).toEqual(cancelled);
					// 28: an ended row takes no later outcome.
					yield* outcome("c1", 2, { tag: "succeeded" }, 2500);
					expect(yield* row("c1")).toEqual(cancelled);
					// 29: a final outcome ends a row already retryable at its transmission.
					yield* control("c2", 101);
					yield* outcome("c2", 1, { tag: "retryable", retryAt: 5000 }, 2600);
					yield* outcome(
						"c2",
						1,
						{ tag: "permanent", code: "provider_control_timeout" },
						2700,
					);
					expect(yield* row("c2")).toEqual({
						status: "failed",
						error_code: "provider_control_timeout",
						next_attempt_at: null,
						settled_transmission: 1,
						images: null,
						updated_at: 2700,
					});
				}),
			),
	);

	// 31. a row the arm ended reads back (endedRowOutcome) as another outcome, or loses its token.
	it.effect("reads each row the arm wrote back as the outcome it folded", () =>
		withStore(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const commit = yield* makeCommitAndSignal;
				yield* commit(turn("s1", "opencode"));
				const outcomes: readonly [
					string,
					EventPayloadMap["evidence.effect_outcome"]["outcome"],
					string | undefined,
				][] = [
					["resolve_permission", { tag: "succeeded" }, undefined],
					[
						"resolve_permission",
						{ tag: "retryable", retryAt: 5000 },
						undefined,
					],
					// A ledger effect's row keeps no retry time: it reads due at its write.
					["probe", { tag: "retryable", retryAt: 2000, code: "busy" }, "tok"],
					[
						"resolve_permission",
						{ tag: "permanent", code: "provider_control_timeout" },
						undefined,
					],
					[
						"resolve_permission",
						{ tag: "permanent", code: "provider_process_gone" },
						undefined,
					],
				];
				for (const [
					index,
					[effectType, outcome, token],
				] of outcomes.entries()) {
					const commandId = `c${index}`;
					yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id,
						project_key, session_id, provider_id, effect_type, payload_json, run_id,
						recorded_status, attempt_count, requested_at, updated_at)
						VALUES (${100 + index}, ${commandId}, 'test-project', 's1', 'opencode',
							${effectType}, ${JSON.stringify({ type: effectType, token })}, 'r1',
							'running', 1, 1010, 1010)`;
					const folded = canonicalEvent(
						"evidence.effect_outcome",
						"s1",
						{
							commandId,
							transmission: 1,
							...(token ? { token } : {}),
							outcome,
						},
						at(2000, {}, "opencode"),
					);
					yield* commit([folded]);
					const [row] =
						yield* sql<EndedOutboxRow>`SELECT ${sql.literal(ENDED_ROW_COLUMNS)}
						FROM provider_command_outbox WHERE command_id = ${commandId}`;
					expect(row && endedRowOutcome(row).data).toEqual(folded.data);
				}
			}),
		),
	);

	it.effect(
		"commits a provider event and its ledger decision together: a failed fold leaves neither",
		() =>
			withStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const commit = yield* makeCommitAndSignal;
					yield* commit(turn("s1", "claude"));
					const before = yield* ledgerRows;
					const view = yield* loadLedgerView("s1");
					const completed = canonicalEvent(
						"turn.completed",
						"s1",
						{ messageId: "m1" },
						at(1005, { runId: "r1" }, "claude"),
					);
					// A crash inside the arm's write, after the event's insert.
					yield* sql`CREATE TRIGGER crash BEFORE INSERT ON run_ledger_entries
						BEGIN SELECT RAISE(ABORT, 'crash'); END`;
					const crashed = yield* Effect.exit(commit([completed]));
					const stored = sql<{
						n: number;
					}>`SELECT COUNT(*) AS n FROM events WHERE type = 'turn.completed'`;
					expect(crashed._tag).toBe("Failure");
					expect(yield* stored).toEqual([{ n: 0 }]);
					expect(yield* ledgerRows).toEqual(before);
					expect(yield* loadLedgerView("s1")).toEqual(view);
					yield* sql`DROP TRIGGER crash`;
					yield* commit([completed]);
					expect(yield* stored).toEqual([{ n: 1 }]);
					expect((yield* loadLedgerView("s1"))?.active).toBeUndefined();
				}),
			),
	);

	it.effect(
		"keeps one server per port: only its own ServerKey's gone removes it, and a declaration is its key's",
		() =>
			withStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					const server = { pid: 41, startedAt: 5000, port: 5173 };
					const reused = { ...server, pid: 42 };
					const seen = (
						key: typeof server,
						source: "detected" | "declared",
						createdAt: number,
						role?: "awaited",
					) =>
						canonicalEvent(
							"evidence.server_seen",
							"s1",
							{
								server: key,
								command: "vite",
								cwd: "/w",
								source,
								...(role ? { role } : {}),
							},
							at(createdAt, {}, "claude"),
						);
					const gone = (key: typeof server, createdAt: number) =>
						canonicalEvent(
							"evidence.server_gone",
							"s1",
							{ server: key },
							at(createdAt, {}, "claude"),
						);
					const servers = Effect.map(loadLedgerView("s1"), (view) => [
						...(view?.servers?.values() ?? []),
					]);
					yield* commit([
						makeSessionCreatedEvent("s1", {
							provider: "claude",
							createdAt: 1000,
						}),
						seen(server, "declared", 1001, "awaited"),
						seen(server, "detected", 1002),
					]);
					// 22: detection of the declared key keeps the declaration.
					expect(yield* servers).toEqual([
						{
							key: server,
							command: "vite",
							cwd: "/w",
							source: "declared",
							role: "awaited",
						},
					]);
					// 23: a live server may act, so the row is Open for a restart's load.
					expect((yield* loadLedgerView("s1"))?.anythingMayAct).toBe(true);
					expect((yield* ledgerRows).sessions).toEqual([
						{
							session_id: "s1",
							provider: "claude",
							state: "Open",
							alarm_at: null,
						},
					]);
					// 21, 22: the port changes hands; the old key's late gone is a no-op.
					yield* commit([
						gone(server, 1003),
						seen(reused, "detected", 1004),
						gone(server, 1005),
					]);
					expect(yield* servers).toEqual([
						{
							key: reused,
							command: "vite",
							cwd: "/w",
							source: "detected",
							role: "serving",
						},
					]);
					yield* commit([gone(reused, 1006)]);
					expect(yield* servers).toEqual([]);
					expect((yield* loadLedgerView("s1"))?.anythingMayAct).toBe(false);
					expect((yield* ledgerRows).sessions).toEqual([
						{
							session_id: "s1",
							provider: "claude",
							state: "Quiescent",
							alarm_at: null,
						},
					]);
				}),
			),
	);

	it.effect(
		"writes no entry for a repeated task list and hands nothing over (31)",
		() =>
			withStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					const handed: unknown[] = [];
					ledgerTasksWakes.set(
						yield* SqlClient.SqlClient,
						new Set([(_session, tasks) => void handed.push(tasks)]),
					);
					const listed = (createdAt: number) =>
						canonicalEvent(
							"evidence.tasks_snapshot",
							"s1",
							{
								label: "rn:1",
								tasks: [
									{
										key: { taskId: "shell-1" },
										taskType: "local_bash",
										description: "Watch tests",
										ambient: false,
									},
								],
							},
							at(createdAt, {}, "claude"),
						);
					yield* commit([
						makeSessionCreatedEvent("s1", {
							provider: "claude",
							createdAt: 1000,
						}),
						canonicalEvent(
							"evidence.process_started",
							"s1",
							{ runnerId: "rn", label: "rn:1", reattached: false },
							at(1001, {}, "claude"),
						),
						listed(1002),
					]);
					const { entries } = yield* ledgerRows;
					const before = handed.length;
					expect(before).toBeGreaterThan(0);
					yield* commit([listed(1003)]);
					expect((yield* ledgerRows).entries).toEqual(entries);
					expect(handed).toHaveLength(before);
				}),
			),
	);

	it.effect(
		"logs each Task Run that ends stopped or lost, with its reason, once (8.3)",
		() =>
			withStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					const logged: unknown[] = [];
					const task = (
						createdAt: number,
						key: { readonly taskId: string; readonly runId: string },
						event: EventPayloadMap["evidence.task_event"]["event"],
					) =>
						canonicalEvent(
							"evidence.task_event",
							"s1",
							{ label: "rn:1", key, event },
							at(createdAt, {}, "claude"),
						);
					const started = {
						tag: "started",
						taskType: "local_agent",
						description: "Review",
						backgrounded: true,
						ambient: false,
					} as const;
					yield* commit([
						makeSessionCreatedEvent("s1", {
							provider: "claude",
							createdAt: 1000,
						}),
						canonicalEvent(
							"evidence.process_started",
							"s1",
							{ runnerId: "rn", label: "rn:1", reattached: false },
							at(1001, {}, "claude"),
						),
						task(1002, { taskId: "t1", runId: "a" }, started),
						task(1003, { taskId: "t2", runId: "b" }, started),
						task(
							1004,
							{ taskId: "t1", runId: "a" },
							{ tag: "ended", outcome: "stopped" },
						),
						canonicalEvent(
							"evidence.process_lost",
							"s1",
							{ runnerId: "rn", retiredAt: 1005 },
							at(1005, {}, "claude"),
						),
						// A real outcome after the loss replaces it, yet the run ended once.
						task(
							1006,
							{ taskId: "t2", runId: "b" },
							{ tag: "ended", outcome: "stopped" },
						),
					]).pipe(
						Effect.provide(
							Logger.layer([
								Logger.make(({ message }) => void logged.push(message)),
							]),
						),
					);
					expect(
						logged.filter(
							(message) =>
								Array.isArray(message) &&
								String(message[0]).startsWith("Task Run ended"),
						),
					).toEqual([
						[
							"Task Run ended stopped",
							{
								sessionId: "s1",
								key: { taskId: "t1", runId: "a" },
								reason: "provider",
							},
						],
						[
							"Task Run ended lost",
							{
								sessionId: "s1",
								key: { taskId: "t2", runId: "b" },
								reason: "process ended",
							},
						],
					]);
				}),
			),
	);

	describe("a provider process's end (hyx7k.8)", () => {
		const runnerLost = (cause?: ProcessEndCause) =>
			canonicalEvent(
				"evidence.process_lost",
				"s1",
				{ runnerId: "rn", retiredAt: 1010, ...(cause ? { cause } : {}) },
				at(1010, {}, "claude"),
			);
		const queryEnded = (asked: boolean) =>
			canonicalEvent(
				"evidence.query_ended",
				"s1",
				{ label: "rn:1", asked },
				at(1005, {}, "claude"),
			);
		const asked = "Conduit ended the process";
		it.effect.each<
			readonly [string, readonly CanonicalEvent[], string, string]
		>([
			["its query dies", [queryEnded(false)], "lost", "process ended"],
			["Conduit ends its query", [queryEnded(true)], "stopped", asked],
			[
				"its runner dies",
				[runnerLost("process ended")],
				"lost",
				"process ended",
			],
			[
				"its runner exits idle",
				[runnerLost("runner exited idle")],
				"stopped",
				"runner exited idle",
			],
			["Conduit ends its runner", [runnerLost(asked)], "stopped", asked],
			[
				"its runner is lost in an event from before causes",
				[runnerLost()],
				"lost",
				"process ended",
			],
			[
				"its query dies, then Conduit ends its runner",
				[queryEnded(false), runnerLost(asked)],
				"lost",
				"process ended",
			],
			[
				"Conduit ends its query, then its runner dies",
				[queryEnded(true), runnerLost("process ended")],
				"stopped",
				asked,
			],
		])(
			"ends its open run once, with its reason logged, when %s (38-41)",
			([_name, ends, outcome, reason]) =>
				withStore(
					Effect.gen(function* () {
						const commit = yield* makeCommitAndSignal;
						const sql = yield* SqlClient.SqlClient;
						const logged: unknown[] = [];
						yield* Effect.forEach(
							[
								makeSessionCreatedEvent("s1", {
									provider: "claude",
									createdAt: 1000,
								}),
								canonicalEvent(
									"evidence.process_started",
									"s1",
									{ runnerId: "rn", label: "rn:1", reattached: false },
									at(1001, {}, "claude"),
								),
								canonicalEvent(
									"evidence.task_event",
									"s1",
									{
										label: "rn:1",
										key: { taskId: "t1", runId: "a" },
										event: {
											tag: "started",
											taskType: "local_agent",
											description: "Review",
											backgrounded: true,
											ambient: false,
										},
									},
									at(1002, {}, "claude"),
								),
								...ends,
							],
							(event) => commit([event]),
						).pipe(
							Effect.provide(
								Logger.layer([
									Logger.make(({ message }) => void logged.push(message)),
								]),
							),
						);
						const view = yield* loadLedgerView("s1");
						expect(view?.taskRuns).toMatchObject([
							{ key: { taskId: "t1" }, state: "ended", outcome, reason },
						]);
						expect(
							logged.filter(
								(message) =>
									Array.isArray(message) &&
									String(message[0]).startsWith("Task Run ended"),
							),
						).toEqual([
							[
								`Task Run ended ${outcome}`,
								{ sessionId: "s1", key: { taskId: "t1", runId: "a" }, reason },
							],
						]);
						expect(
							yield* sql`SELECT part.text FROM message_parts part JOIN messages message ON message.id = part.message_id
								WHERE message.session_id = 's1' AND message.kind = 'notice'`,
						).toEqual(
							outcome === "lost"
								? [{ text: "Background work ended: (subagent): Review" }]
								: [],
						);
						// Stored rows decode to what was written, whether or not they name a cause.
						const store = yield* EventStoreEffectTag;
						expect(
							(yield* store.readBySession("s1"))
								.slice(-ends.length)
								.map(({ type, data }) => ({ type, data })),
						).toEqual(ends.map(({ type, data }) => ({ type, data })));
					}),
				),
		);
	});

	describe("beside a list entry the ledger cannot name (hyx7k.14)", () => {
		const claude = (
			type: "started" | "listed" | "lost",
			createdAt: number,
			runner = "rn",
		) => {
			const label = `${runner}:1`;
			const task = {
				key: { taskId: "shell-1", runId: `run-${runner}` },
				taskType: "local_bash",
				description: "Watch tests",
				ambient: false,
			};
			const { key, ...facts } = task;
			return {
				started: [
					canonicalEvent(
						"evidence.process_started",
						"s1",
						{ runnerId: runner, label, reattached: false },
						at(createdAt, {}, "claude"),
					),
					canonicalEvent(
						"evidence.task_event",
						"s1",
						{
							label,
							key,
							event: {
								tag: "started",
								...facts,
								backgrounded: true,
								toolCallId: `call-${runner}`,
							},
						},
						at(createdAt, {}, "claude"),
					),
				],
				listed: [
					canonicalEvent(
						"evidence.tasks_snapshot",
						"s1",
						{
							label,
							tasks: [task, { ...task, key: { taskId: "old" } }],
						},
						at(createdAt, {}, "claude"),
					),
				],
				lost: [
					canonicalEvent(
						"evidence.process_lost",
						"s1",
						{ runnerId: runner, retiredAt: createdAt },
						at(createdAt, {}, "claude"),
					),
				],
			}[type];
		};
		const session = makeSessionCreatedEvent("s1", {
			provider: "claude",
			createdAt: 1000,
		});
		/** The tool call that launched `runner`'s shell: its row owns the command a notice names. */
		const launched = (createdAt: number, runner = "rn") =>
			canonicalEvent(
				"tool.started",
				"s1",
				{
					messageId: `m-${runner}`,
					partId: `p-${runner}`,
					toolName: "Bash",
					callId: `call-${runner}`,
					input: { tool: "Bash", command: `pnpm test --watch ${runner}` },
				},
				at(createdAt, {}, "claude"),
			);
		const notices = Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			return (yield* sql<{
				text: string;
			}>`SELECT part.text FROM message_parts part JOIN messages message ON message.id = part.message_id
				WHERE message.session_id = 's1' AND message.kind = 'notice' ORDER BY message.ordinal`).map(
				({ text }) => text,
			);
		});

		it.effect("hands nothing over for a repeated list (32)", () =>
			withStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					const handed: unknown[] = [];
					ledgerTasksWakes.set(
						yield* SqlClient.SqlClient,
						new Set([(_session, tasks) => void handed.push(tasks)]),
					);
					yield* commit([
						session,
						...claude("started", 1001),
						...claude("listed", 1002),
					]);
					const { entries } = yield* ledgerRows;
					const before = handed.length;
					expect(before).toBeGreaterThan(0);
					yield* commit(claude("listed", 1003));
					expect((yield* ledgerRows).entries).toEqual(entries);
					expect(handed).toHaveLength(before);
				}),
			),
		);

		it.effect("shows a named run's failed stop (33)", () =>
			withStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					yield* commit([
						session,
						launched(1001),
						...claude("started", 1001),
						...claude("listed", 1002),
						canonicalEvent(
							"tasks.stop_requested",
							"s1",
							{ tasks: [{ taskId: "shell-1", runId: "run-rn" }] },
							at(1003, {}, "claude"),
						),
					]);
					const [stop] = (yield* ledgerRows).outbox;
					yield* commit([
						canonicalEvent(
							"evidence.effect_outcome",
							"s1",
							{
								commandId: stop?.command_id ?? "",
								transmission: 1,
								token: JSON.parse(stop?.payload_json ?? "{}").token,
								outcome: { tag: "permanent", code: "refused" },
							},
							at(1004, {}, "claude"),
						),
					]);
					expect(yield* notices).toEqual([
						"Could not stop pnpm test --watch rn (shell); it is still running",
					]);
				}),
			),
		);

		it.effect("stops a named run by id, and never all of them (36)", () =>
			withStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					yield* commit([
						session,
						...claude("started", 1001),
						...claude("listed", 1002),
					]);
					const refused = (tasks: "all" | readonly string[]) =>
						stopTasks("s1", tasks).pipe(
							Effect.flip,
							Effect.map((error) => "message" in error && error.message),
						);
					expect(yield* refused("all")).toBe(
						"Background tasks are still being checked; try again in a moment",
					);
					expect(yield* refused(["old"])).toBe(
						"That background task is not running",
					);
					expect((yield* ledgerRows).outbox).toEqual([]);
					yield* stopTasks("s1", ["shell-1"]);
					expect((yield* ledgerRows).outbox).toMatchObject([
						{
							effect_type: "stop_task",
							payload_json: expect.stringContaining('"runId":"run-rn"'),
						},
					]);
				}),
			),
		);

		it.effect(
			"ends a run lost when ten seconds pass its Stop unheard (37)",
			() =>
				withStore(
					Effect.gen(function* () {
						const commit = yield* makeCommitAndSignal;
						// The stored request names no deadline, so one an older conduit wrote folds the same.
						yield* commit([
							session,
							...claude("started", 1001),
							...claude("listed", 1002),
							canonicalEvent(
								"tasks.stop_requested",
								"s1",
								{ tasks: [{ taskId: "shell-1", runId: "run-rn" }] },
								at(1003, {}, "claude"),
							),
						]);
						const shown = Effect.map(
							loadLedgerView("s1"),
							(view) => view?.taskRuns,
						);
						expect(yield* shown).toMatchObject([{ state: "stopping" }]);
						expect((yield* ledgerRows).sessions).toMatchObject([
							{ alarm_at: 11_003 },
						]);
						yield* commit([
							canonicalEvent(
								"evidence.alarm_fired",
								"s1",
								{ alarmAt: 11_003 },
								at(11_003, {}, "claude"),
							),
						]);
						expect(yield* shown).toMatchObject([
							{ state: "ended", outcome: "lost", reason: "stop unconfirmed" },
						]);
					}),
				),
		);

		it.effect("tells of each lost process's work once, as its own (34)", () =>
			withStore(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					yield* commit([
						session,
						...claude("started", 1001, "r1"),
						...claude("lost", 1002, "r1"),
						...claude("started", 1003, "r2"),
						...claude("listed", 1004, "r2"),
						...claude("lost", 1005, "r2"),
						launched(1006, "r3"),
						...claude("started", 1006, "r3"),
						...claude("lost", 1007, "r3"),
					]);
					expect(yield* notices).toEqual([
						"Background work ended: (shell): Watch tests",
						"Background work may have been lost",
						"Background work ended: pnpm test --watch r3 (shell)",
					]);
				}),
			),
		);

		it.effect("keeps the mark through a rebuild from the event log (35)", () =>
			Effect.gen(function* () {
				const events = [
					session,
					...claude("started", 1001),
					...claude("listed", 1002),
				];
				const online = yield* withStore(
					Effect.gen(function* () {
						yield* projectOnline(events);
						return yield* loadLedgerView("s1");
					}),
				);
				const rebuilt = yield* withStore(
					Effect.gen(function* () {
						const store = yield* EventStoreEffectTag;
						for (const event of events) yield* store.append(event);
						yield* (yield* ProjectionRunnerEffectTag).recover();
						return yield* loadLedgerView("s1");
					}),
				);
				expect(online?.tasks.tag).toBe("unknown");
				expect(online?.taskRuns).toHaveLength(1);
				expect(rebuilt).toEqual(online);
			}),
		);
	});
});
