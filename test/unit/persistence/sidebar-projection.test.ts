// Sidebar upkeep against a migrated in-memory store, for the paths session-sidebar.test.ts's
// projector-driven runs do not reach. Failure modes pinned here:
// 1. a cross-project refresh rolls up a member, or an approval, from an unregistered project;
// 2. a cross-project refresh touches a family with no foreign member, or an unchanged one
//    moves the read frontier;
// 3. a root whose only Run is a retained steer is not marked onlyRetainedSteers, or is marked
//    only while its row's stored status says busy (5dwwx.35);
// 4. an archived root keeps its row instead of leaving a tombstone.
import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { refreshCrossProjectSidebar } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { makeEffectSqlMigrator } from "../../../src/lib/persistence/effect/migrations.js";
import { SessionRollupProjects } from "../../../src/lib/persistence/effect/session-rollup-projects.js";
import { refreshSidebar } from "../../../src/lib/persistence/effect/sidebar-projection.js";

const migrated = <A, E>(body: Effect.Effect<A, E, SqlClient.SqlClient>) =>
	Effect.gen(function* () {
		yield* makeEffectSqlMigrator();
		return yield* body;
	}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })));

type Session = {
	project?: string;
	parent?: string;
	root?: string;
	status?: string;
	archived?: number;
};

const insertSession = (
	id: string,
	{ project = "a", parent, root = id, status = "idle", archived }: Session = {},
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT INTO sessions (id, provider, project_id, parent_id, root_id, status,
			archived_at, created_at, updated_at) VALUES (${id}, 'claude', ${project},
			${parent ?? null}, ${root}, ${status}, ${archived ?? null}, 1, 2)`;
	});

const sidebar = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return yield* sql<{
		session_id: string;
		version: number;
		members: string | null;
		questions: number | null;
		retained: number | null;
	}>`SELECT session_id, version, json_extract(row, '$.members') AS members,
		json_extract(row, '$.session.pendingQuestionCount') AS questions,
		json_extract(row, '$.onlyRetainedSteers') AS retained
		FROM session_sidebar ORDER BY session_id`;
});

const counter = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const [row] = yield* sql<{
		value: number;
	}>`SELECT value FROM read_model_counter WHERE id = 1`;
	return row?.value;
});

describe("refreshCrossProjectSidebar", () => {
	it.effect(
		"refreshes only families with a foreign member, from registered members",
		() =>
			Effect.gen(function* () {
				const registered = yield* Ref.make<readonly string[]>(["a"]);
				yield* Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* insertSession("r");
					yield* insertSession("c", { project: "b", parent: "r", root: "r" });
					yield* insertSession("s");
					yield* insertSession("s2", { parent: "s", root: "s" });
					yield* sql`INSERT INTO pending_approvals (id, session_id, type, status, created_at)
						VALUES ('q', 'c', 'question', 'pending', 1)`;
					const before = (yield* counter) ?? 0;

					yield* refreshCrossProjectSidebar;
					const rows = yield* sidebar;
					expect(rows).toEqual([
						{
							session_id: "r",
							version: before + 1,
							members: '["r"]',
							questions: null,
							retained: null,
						},
					]);
					expect(yield* counter).toBe(before + 1);

					yield* refreshCrossProjectSidebar;
					yield* Ref.set(registered, ["z"]);
					yield* refreshCrossProjectSidebar;
					expect(yield* sidebar).toEqual(rows);
					expect(yield* counter).toBe(before + 1);

					yield* refreshSidebar(["r"], 99);
					expect((yield* sidebar)[0]).toEqual({
						session_id: "r",
						version: 99,
						members: '["c","r"]',
						questions: 1,
						retained: null,
					});
				}).pipe(
					Effect.provide(
						makePersistenceEffectLayer(":memory:", "a").pipe(
							Layer.provideMerge(
								Layer.succeed(SessionRollupProjects)(registered),
							),
						),
					),
				);
			}),
	);
});

describe("refreshSidebar", () => {
	it.effect(
		"marks a root whose only Run is a retained steer, whatever its row's status",
		() =>
			migrated(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* insertSession("r");
					yield* sql`INSERT INTO provider_runs (id, session_id, status, requested_at)
						VALUES ('run', 'r', 'pending', 1)`;
					yield* sql`INSERT INTO pending_inputs (input_id, session_id, text, request, state,
						admitted_at, version) VALUES ('input', 'r', 'hi', '{}', 'steering', 1, 1)`;
					yield* sql`INSERT INTO provider_command_outbox (command_id, project_key, session_id,
						provider_id, effect_type, payload_json, recorded_status, requested_at, updated_at, run_id)
						VALUES ('input', 'a', 'r', 'claude', 'send_turn', '{}', 'running', 1, 1, 'run')`;

					yield* refreshSidebar(["r"], 5);
					expect(yield* sidebar).toEqual([
						{
							session_id: "r",
							version: 5,
							members: '["r"]',
							questions: null,
							retained: 1,
						},
					]);

					yield* sql`UPDATE provider_runs SET status = 'running'`;
					yield* refreshSidebar(["r"], 6);
					expect((yield* sidebar)[0]?.retained).toBeNull();
				}),
			),
	);

	it.effect("leaves a tombstone for an archived root", () =>
		migrated(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* insertSession("r");
				yield* refreshSidebar(["r"], 5);
				expect((yield* sidebar)[0]?.members).toBe('["r"]');

				yield* sql`UPDATE sessions SET archived_at = 3 WHERE id = 'r'`;
				yield* refreshSidebar(["r"], 6);
				expect(yield* sidebar).toEqual([
					{
						session_id: "r",
						version: 6,
						members: null,
						questions: null,
						retained: null,
					},
				]);
			}),
		),
	);
});
