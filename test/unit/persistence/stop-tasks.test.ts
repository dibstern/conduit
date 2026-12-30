import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { stopTasks } from "../../../src/lib/handlers/background-tasks.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { loadLedgerView } from "../../../src/lib/persistence/effect/run-ledger-store.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { ProviderSideEffectReactor } from "../../../src/lib/provider/orchestration-side-effect-reactor.js";
import { ProviderRegistry } from "../../../src/lib/provider/provider-registry.js";
import {
	at,
	bash,
	childStarts,
	commit,
	created,
	end,
	type Key,
	key,
	LABEL,
	process,
	ROOT,
	seed,
	start,
	task,
	toolStarts,
} from "../../helpers/root-task-events.js";

// hyx7k.6: stopping one task stops the open tasks beneath it, which the server works out from the
// whole tree in the write that records the request. How it could fail:
// 1. a task whose parent has ended is left running, or is stopped after the task above it;
// 2. a task whose parent only its launching row tells is left running;
// 3. a resumed task's children are found under one of its runs only;
// 4. a task that is not running is accepted for what still runs beneath it;
// 5. a task with nothing beneath it stops another, or one named with a task beneath it stops twice.
// hyx7k.7: a run is Stopping from its Stop until it ends. How the request could go wrong:
// 6. a task its turn waits for, named or beneath a named one, is refused or left out; or "all" stops it;
// 7. a second Stop, from this browser or another, is recorded again or shows an error;
// 8. a task resumed after the click is refused, or its ended run is the one asked to stop;
// 9. "all" with one task stopping already is refused, or asks for that one again;
// 10. a Stop not yet sent reaches a later run under the same task id, as when Codex uses a process id
//     again, or a conduit that was down past the deadline never sends it;
// 11. a runner already replaced reports a run nobody saw under the task id, and the Stop of the current
//     runner's own run is never sent;
// 12. a Stop left over from a replaced runner is sent to the one that replaced it.

const inStore = <A, E>(effect: Effect.Effect<A, E, PersistenceEffectContext>) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "stop-tasks-"))),
		(dir) =>
			effect.pipe(
				Effect.provide(
					makePersistenceEffectLayer(join(dir, "events.db"), "test-project"),
				),
			),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

/** The runner lists these as its live tasks, so the ledger knows them all. */
const lists = (...keys: readonly Key[]) =>
	canonicalEvent(
		"evidence.tasks_snapshot",
		ROOT,
		{
			label: LABEL,
			tasks: keys.map((one) => ({
				key: one,
				taskType: "local_agent",
				description: `Run ${one.taskId}`,
				ambient: false,
			})),
		},
		at(),
	);

/** What each accepted Stop of the root asked its provider to stop, in order. */
const requested = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{ data: string }>`
		SELECT data FROM events WHERE session_id = ${ROOT} AND type = 'tasks.stop_requested'
		ORDER BY sequence`;
	return rows.map(({ data }) => (JSON.parse(data) as { tasks: unknown }).tasks);
});

describe("[hyx7k.6] stopping one task", () => {
	it.effect("reaches a running task whose parent has ended", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(
					start("a"),
					start("b", { parentTaskId: "a" }),
					start("c", { parentTaskId: "b" }),
					end("b"),
					lists(key("a"), key("c")),
				);
				yield* stopTasks(ROOT, ["a"]);
				expect(yield* requested).toEqual([[key("c"), key("a")]]);
			}),
		),
	);

	it.effect(
		"reaches a task whose parent only its launching row tells, the latest first",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(
						start("a"),
						childStarts("c1", "a"),
						toolStarts("n", bash("sleep 15"), "c1"),
						start("n"),
						start("m", { parentTaskId: "a" }),
						start("other"),
						lists(key("a"), key("n"), key("m"), key("other")),
					);
					yield* stopTasks(ROOT, ["a"]);
					expect(yield* requested).toEqual([[key("m"), key("n"), key("a")]]);
				}),
			),
	);

	it.effect("reaches what either run of a resumed task launched", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				const again = { taskId: "a", runId: "s-a" };
				yield* commit(
					start("a"),
					start("early", { parentTaskId: "a" }),
					end("a"),
					task(again, {
						tag: "started",
						taskType: "local_agent",
						description: "Run a again",
						backgrounded: true,
						ambient: false,
						toolCallId: "call-again",
					}),
					start("late", { parentTaskId: "a" }),
					lists(again, key("early"), key("late")),
				);
				yield* stopTasks(ROOT, ["a"]);
				expect(yield* requested).toEqual([[key("late"), key("early"), again]]);
			}),
		),
	);

	it.effect(
		"is refused for a task that is not running, whatever is beneath it",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(
						start("b"),
						start("c", { parentTaskId: "b" }),
						end("b"),
						lists(key("c")),
					);
					const { message } = yield* Effect.flip(stopTasks(ROOT, ["b"]));
					expect(message).toBe("That background task is not running");
					expect(yield* requested).toEqual([]);
				}),
			),
	);

	it.effect(
		"stops a task with nothing beneath it alone, and names none twice",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* commit(created(ROOT), process(ROOT));
					yield* commit(
						start("a"),
						start("b", { parentTaskId: "a" }),
						start("other"),
						lists(key("a"), key("b"), key("other")),
					);
					yield* stopTasks(ROOT, ["other"]);
					yield* stopTasks(ROOT, ["b", "a"]);
					expect(yield* requested).toEqual([
						[key("other")],
						[key("b"), key("a")],
					]);
				}),
			),
	);
});

describe("[hyx7k.7] a Stop of a run that is or is not stopping", () => {
	const foreground = { backgrounded: false };
	/** The runs the ledger shows stopping. */
	const stopping = Effect.map(loadLedgerView(ROOT), (view) =>
		(view?.taskRuns ?? [])
			.filter(({ state }) => state === "stopping")
			.map((run) => run.key.runId),
	);

	it.effect("reaches a task its turn waits for, and one beneath it", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(
					start("a", foreground),
					start("b", { ...foreground, parentTaskId: "a" }),
					start("other"),
					lists(key("other")),
				);
				yield* stopTasks(ROOT, ["a"]);
				expect(yield* requested).toEqual([[key("b"), key("a")]]);
				expect(yield* stopping).toEqual(["r-a", "r-b"]);
			}),
		),
	);

	it.effect("leaves a task its turn waits for when stopping all", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(
					start("a", foreground),
					start("other"),
					lists(key("other")),
				);
				yield* stopTasks(ROOT, "all");
				expect(yield* stopping).toEqual(["r-other"]);
			}),
		),
	);

	it.effect("asks once, however many browsers do", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(start("a"), start("b"), lists(key("a"), key("b")));
				yield* stopTasks(ROOT, ["a"]);
				yield* stopTasks(ROOT, ["a"]);
				expect(yield* requested).toEqual([[key("a")]]);
				yield* stopTasks(ROOT, "all");
				yield* stopTasks(ROOT, "all");
				expect(yield* requested).toEqual([[key("a")], "all"]);
				const sql = yield* SqlClient.SqlClient;
				const asked = yield* sql<{ taskId: string }>`
					SELECT json_extract(payload_json, '$.effect.key.taskId') AS "taskId"
					FROM provider_command_outbox WHERE effect_type = 'stop_task'
					ORDER BY rowid`;
				expect(asked.map(({ taskId }) => taskId)).toEqual(["a", "b"]);
			}),
		),
	);

	it.effect("stops the run a task has when the Stop is decided", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(
					start("a"),
					lists(key("a")),
					end("a"),
					task(again, {
						tag: "started",
						taskType: "local_agent",
						description: "Run a again",
						backgrounded: true,
						ambient: false,
					}),
				);
				yield* stopTasks(ROOT, ["a"]);
				expect(yield* requested).toEqual([[again]]);
				expect(yield* stopping).toEqual(["s-a"]);
			}),
		),
	);

	const again = { taskId: "a", runId: "s-a" };
	const deadline = Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<{ at: number }>`
			SELECT alarm_at AS at FROM run_ledger_sessions WHERE session_id = ${ROOT}`;
		const alarmAt = row?.at ?? 0;
		yield* commit(
			canonicalEvent(
				"evidence.alarm_fired",
				ROOT,
				{ alarmAt },
				{ ...at(), createdAt: alarmAt },
			),
		);
	});
	const reused = commit(
		task(again, {
			tag: "started",
			taskType: "local_agent",
			description: "Another",
			backgrounded: true,
			ambient: false,
		}),
	);
	const runnerStarts = (runnerId: string) =>
		canonicalEvent(
			"evidence.process_started",
			ROOT,
			{ runnerId, label: `${runnerId}:1`, reattached: false },
			at(),
		);
	/** The replaced runner's last word: a run the ledger never held, whose id sorts after the current one. */
	const lateReport = commit(
		canonicalEvent(
			"evidence.task_event",
			ROOT,
			{
				label: "old:1",
				key: { taskId: "a", runId: "z-a" },
				event: { tag: "ended", outcome: "completed" },
			},
			at(),
		),
	);
	it.live.each([
		{ when: "its run is still stopping", before: Effect.void, sent: ["a"] },
		{ when: "its deadline has passed", before: deadline, sent: ["a"] },
		{ when: "its run has ended", before: commit(end("a")), sent: [] },
		{ when: "its task id names a later run", before: reused, sent: [] },
		{
			when: "its deadline has passed and its task id names a later run",
			before: Effect.andThen(deadline, reused),
			sent: [],
		},
		{
			when: "a replaced runner has reported a run nobody saw",
			before: lateReport,
			sent: ["a"],
		},
		{
			when: "its deadline has passed and its runner was replaced",
			before: Effect.andThen(deadline, commit(runnerStarts("new"))),
			sent: [],
		},
	])("a Stop sent when $when reaches $sent", ({ before, sent }) =>
		inStore(
			Effect.scoped(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* commit(created(ROOT), runnerStarts("old"), process(ROOT));
					yield* commit(start("a"), lists(key("a")));
					yield* stopTasks(ROOT, ["a"]);
					yield* before;
					const stopped: string[] = [];
					const reactor = new ProviderSideEffectReactor({
						sql,
						write: (yield* makeCommitAndSignal).write,
						ingestion: {
							ingest: () => Effect.die("unused"),
							ingestBatch: () => Effect.die("unused"),
						},
						registry: new ProviderRegistry([
							{
								providerId: "claude",
								generateTextEffect: () => Effect.die("unused"),
								discoverEffect: () => Effect.die("unused"),
								sendTurnEffect: () => Effect.die("unused"),
								interruptTurnEffect: () => Effect.void,
								stopTaskEffect: (_session, taskId) =>
									Effect.sync(() => void stopped.push(taskId)),
								resolvePermissionEffect: () => Effect.void,
								resolveQuestionEffect: () => Effect.void,
								shutdownEffect: () => Effect.void,
								endSessionEffect: () => Effect.void,
							},
						]),
						scope: yield* Scope.Scope,
						nowMs: () => 5_000,
					});
					yield* reactor.drain();
					const settled = sql<{ status: string }>`
						SELECT status FROM provider_command_outbox
						WHERE effect_type = 'stop_task' AND status NOT IN ('pending', 'running')`;
					// test-waits-allow polling: the reactor runs a ledger effect on a fiber nothing hands back.
					while ((yield* settled).length === 0) yield* Effect.sleep(5);
					expect(stopped).toEqual(sent);
					const notices = yield* sql`
						SELECT text FROM message_parts WHERE text LIKE 'Could not stop%'`;
					expect(notices).toEqual([]);
				}),
			),
		),
	);
});
