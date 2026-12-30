import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { stopTasks } from "../../../src/lib/handlers/background-tasks.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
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
				// The reply names them too, so the browser marks what it did not choose.
				expect(yield* stopTasks(ROOT, ["a"])).toEqual(["c", "a"]);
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
					expect(yield* stopTasks(ROOT, ["b", "a"])).toEqual(["b", "a"]);
					expect(yield* requested).toEqual([
						[key("other")],
						[key("b"), key("a")],
					]);
				}),
			),
	);
});
