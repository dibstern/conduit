// stampToolRow's rules on bare tables holding only the columns it reads. The projector wiring and
// replays are tool-rows-run-ledger.test.ts's. Failure modes pinned here:
// 1. the row takes a launch folder of another Run while its own Run has one;
// 2. a launch logged after the event (a replay) folds into the stamp;
// 3. a subagent row with no Run of its own takes no run, folder or parent from its Task row;
// 4. an older Task row of the subagent wins over the latest;
// 5. the active Run or the launch folder loses to the parent's;
// 6. a row with nothing to stamp gets values instead of nulls.
import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { stampToolRow } from "../../../src/lib/persistence/effect/tool-row-run.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";

const toolStarted = (sessionId: string, partId: string, sequence: number) => ({
	...canonicalEvent("tool.started", sessionId, {
		messageId: `${partId}-message`,
		partId,
		toolName: "Bash",
		callId: partId,
		input: { tool: "Bash" as const, command: "ls" },
	}),
	projectId: "project",
	sequence,
	streamVersion: sequence,
});

const tables = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	yield* sql`CREATE TABLE run_ledger_sessions (session_id TEXT PRIMARY KEY, active_run_id TEXT)`;
	yield* sql`CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT)`;
	yield* sql`CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT)`;
	yield* sql`CREATE TABLE message_parts (id TEXT PRIMARY KEY, message_id TEXT, type TEXT,
		metadata TEXT, created_at INTEGER, run_id TEXT, folder TEXT, parent_tool_id TEXT)`;
	yield* sql`CREATE TABLE events (sequence INTEGER PRIMARY KEY, session_id TEXT, type TEXT, data TEXT)`;
	return sql;
});

const launch = (sessionId: string, sequence: number, data: object) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) => sql`INSERT INTO events VALUES
			(${sequence}, ${sessionId}, 'run.requested', ${JSON.stringify(data)})`,
	);

const part = (id: string, messageId: string, fields: object = {}) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`INSERT INTO message_parts ${sql.insert({ id, message_id: messageId, type: "tool", created_at: 0, ...fields })}`,
	);

const stamp = (partId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`SELECT run_id, folder, parent_tool_id FROM message_parts WHERE id = ${partId}`,
	);

const provide = Effect.provide(SqliteClient.layer({ filename: ":memory:" }));

describe("stampToolRow", () => {
	it.effect(
		"stamps the active Run and its own launch folder before an earlier one's",
		() =>
			Effect.gen(function* () {
				const sql = yield* tables;
				yield* sql`INSERT INTO run_ledger_sessions VALUES ('s', 'run-2')`;
				yield* launch("s", 1, { runId: "run-2", folder: "/own" });
				yield* launch("s", 2, { runId: "run-3", folder: "/later-run" });
				yield* launch("s", 3, { runId: "run-2" });
				yield* launch("s", 9, { runId: "run-2", folder: "/after" });
				yield* part("p", "m");
				yield* stampToolRow(toolStarted("s", "p", 5));
				expect(yield* stamp("p")).toEqual([
					{ run_id: "run-2", folder: "/own", parent_tool_id: null },
				]);
			}).pipe(provide),
	);

	it.effect("falls back to the session's latest launch folder", () =>
		Effect.gen(function* () {
			const sql = yield* tables;
			yield* sql`INSERT INTO run_ledger_sessions VALUES ('s', NULL)`;
			yield* launch("s", 1, { runId: "run-1", folder: "/first" });
			yield* launch("s", 2, { runId: "run-2", folder: "/latest" });
			yield* part("p", "m");
			yield* stampToolRow(toolStarted("s", "p", 5));
			expect(yield* stamp("p")).toEqual([
				{ run_id: null, folder: "/latest", parent_tool_id: null },
			]);
		}).pipe(provide),
	);

	it.effect(
		"gives a subagent row its latest Task row's Run, folder and id",
		() =>
			Effect.gen(function* () {
				const sql = yield* tables;
				yield* sql`INSERT INTO sessions VALUES ('child', 'parent')`;
				yield* sql`INSERT INTO messages VALUES ('pm', 'parent')`;
				const task = { childSessionId: "child" };
				yield* part("old-task", "pm", {
					metadata: JSON.stringify(task),
					created_at: 1,
					run_id: "old",
					folder: "/old",
				});
				yield* part("task", "pm", {
					metadata: JSON.stringify(task),
					created_at: 2,
					run_id: "parent-run",
					folder: "/parent",
				});
				yield* part("other", "pm", {
					metadata: JSON.stringify({ childSessionId: "elsewhere" }),
					created_at: 3,
					run_id: "other",
				});
				yield* part("broken", "pm", { metadata: "{", created_at: 4 });
				yield* part("p", "cm");
				yield* stampToolRow(toolStarted("child", "p", 5));
				expect(yield* stamp("p")).toEqual([
					{ run_id: "parent-run", folder: "/parent", parent_tool_id: "task" },
				]);
			}).pipe(provide),
	);

	it.effect(
		"prefers the subagent's own active Run and launch folder over its Task row's",
		() =>
			Effect.gen(function* () {
				const sql = yield* tables;
				yield* sql`INSERT INTO run_ledger_sessions VALUES ('child', 'own-run')`;
				yield* sql`INSERT INTO sessions VALUES ('child', 'parent')`;
				yield* sql`INSERT INTO messages VALUES ('pm', 'parent')`;
				yield* launch("child", 1, { runId: "own-run", folder: "/own" });
				yield* part("task", "pm", {
					metadata: JSON.stringify({ childSessionId: "child" }),
					run_id: "parent-run",
					folder: "/parent",
				});
				yield* part("p", "cm");
				yield* stampToolRow(toolStarted("child", "p", 5));
				expect(yield* stamp("p")).toEqual([
					{ run_id: "own-run", folder: "/own", parent_tool_id: "task" },
				]);
			}).pipe(provide),
	);

	it.effect("stamps nulls when nothing is known", () =>
		Effect.gen(function* () {
			yield* tables;
			yield* part("p", "m", { run_id: "stale", folder: "/stale" });
			yield* stampToolRow(toolStarted("s", "p", 5));
			expect(yield* stamp("p")).toEqual([
				{ run_id: null, folder: null, parent_tool_id: null },
			]);
		}).pipe(provide),
	);
});
