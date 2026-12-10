import { SqliteClient as EffectSqliteClient } from "@effect/sql-sqlite-node";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { makeEffectSqlMigrator } from "../../../src/lib/persistence/effect/migrations.js";
import {
	makeReadQueryEffect,
	ReadQueryEffectError,
} from "../../../src/lib/persistence/effect/read-query-effect.js";

// Failure modes: a window that answers when nothing moved in it (or stays
// silent when a removal did), a removed row leaking into a base read, rows
// from another project, a todo list lost to an unparseable newer write or to
// OpenCode's doubly encoded output, and a refresh that misses a live or
// conduit-made workspace or picks up a settled one of the user's own.

const scope = { projectIds: ["test-project"] } as const;
const testLayer = EffectSqliteClient.layer({ filename: ":memory:" });

const seedSession = (
	id: string,
	options: {
		readonly projectId?: string;
		readonly updatedAt?: number;
		readonly workspace?: object;
		readonly settledAt?: number;
	} = {},
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`
			INSERT INTO sessions
			(id, project_id, provider, title, status, workspace, settled_at, created_at, updated_at)
			VALUES (${id}, ${options.projectId ?? "test-project"}, 'claude', ${id}, 'idle',
				${options.workspace === undefined ? null : JSON.stringify(options.workspace)},
				${options.settledAt ?? null}, 1, ${options.updatedAt ?? 1})`;
	});

const seedTodoWrite = (
	sessionId: string,
	at: number,
	write: {
		readonly input: string | null;
		readonly result?: string;
		readonly status?: string;
	},
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const messageId = `${sessionId}-m${at}`;
		yield* sql`
			INSERT INTO messages (id, session_id, role, text, created_at, updated_at, version)
			VALUES (${messageId}, ${sessionId}, 'assistant', '', ${at}, ${at}, ${at})`;
		yield* sql`
			INSERT INTO message_parts
			(id, message_id, type, tool_name, call_id, input, result, status, sort_order, created_at, updated_at, version)
			VALUES (${`${messageId}-todo`}, ${messageId}, 'tool', 'TodoWrite', ${`call-${messageId}`},
				${write.input}, ${write.result ?? null}, ${write.status ?? "completed"}, 0, ${at}, ${at}, ${at})`;
	});

const setVersion = (value: number) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`UPDATE read_model_counter SET value = ${value} WHERE id = 1`;
	});

describe("ReadQueryEffect.readSessionTodos", () => {
	it.effect("reads the newest write that still holds a list", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			yield* seedTodoWrite("s1", 1, {
				input: JSON.stringify({
					tool: "Unknown",
					raw: {
						todos: [
							{
								id: "a",
								content: "Write",
								description: "why",
								status: "completed",
							},
							{ subject: "Test", description: "", status: "bogus" },
							"not a todo",
							{},
						],
					},
				}),
			});
			yield* seedTodoWrite("s1", 2, { input: "{" });
			yield* seedTodoWrite("s1", 3, {
				input: JSON.stringify({ todos: [] }),
				status: "running",
			});
			yield* setVersion(3);
			const readQuery = yield* makeReadQueryEffect;

			expect(yield* readQuery.readSessionTodos("s1")).toEqual({
				rows: [
					{
						item: {
							sessionId: "s1",
							items: [
								{
									id: "a",
									subject: "Write",
									description: "why",
									status: "completed",
								},
								{ id: "todo-1", subject: "Test", status: "pending" },
								{ id: "todo-2", subject: "", status: "pending" },
							],
						},
						version: 2,
					},
				],
				version: 3,
			});
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("falls back to the list OpenCode echoes as its output", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			yield* seedTodoWrite("s1", 1, {
				input: JSON.stringify({ tool: "Unknown" }),
				result: JSON.stringify(
					JSON.stringify([{ content: "Ship", status: "in_progress" }]),
				),
			});
			const readQuery = yield* makeReadQueryEffect;

			const { rows } = yield* readQuery.readSessionTodos("s1");
			expect(rows[0]?.item.items).toEqual([
				{ id: "todo-0", subject: "Ship", status: "in_progress" },
			]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("reads an empty list at version 0 for a session with none", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			const readQuery = yield* makeReadQueryEffect;

			expect((yield* readQuery.readSessionTodos("s1")).rows).toEqual([
				{ item: { sessionId: "s1", items: [] }, version: 0 },
			]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("answers a window only when a write or a removal moved in it", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			yield* seedTodoWrite("s1", 2, {
				input: JSON.stringify({ todos: [{ content: "Plan" }] }),
			});
			const sql = yield* SqlClient.SqlClient;
			yield* sql`INSERT INTO message_tombstones (session_id, message_id, version)
				VALUES ('s1', 'gone', 5)`;
			yield* setVersion(6);
			const readQuery = yield* makeReadQueryEffect;
			const plan = {
				sessionId: "s1",
				items: [{ id: "todo-0", subject: "Plan", status: "pending" }],
			};

			expect(yield* readQuery.readSessionTodos("s1", { after: 5 })).toEqual({
				rows: [],
				version: 6,
			});
			expect(
				(yield* readQuery.readSessionTodos("s1", { after: 1, through: 2 }))
					.rows,
			).toEqual([{ item: plan, version: 2 }]);
			expect(
				(yield* readQuery.readSessionTodos("s1", { after: 3 })).rows,
			).toEqual([{ item: plan, version: 5 }]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect.readSessionTranscript listing", () => {
	const seedTranscript = Effect.gen(function* () {
		yield* makeEffectSqlMigrator();
		yield* seedSession("s1");
		for (const at of [1, 2, 3]) {
			yield* seedTodoWrite("s1", at, { input: null });
		}
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT INTO message_tombstones (session_id, message_id, version)
			VALUES ('s1', 'gone', 4)`;
		yield* setVersion(4);
		return yield* makeReadQueryEffect;
	});
	const listed = (...ats: number[]) => ({
		messages: ats.map((at) => ({ id: `s1-m${at}`, version: at })),
		parts: ats.map((at) => ({
			messageId: `s1-m${at}`,
			partId: `s1-m${at}-todo`,
			version: at,
		})),
	});

	it.effect("lists the whole session without a page start", () =>
		Effect.gen(function* () {
			const readQuery = yield* seedTranscript;
			const window = yield* readQuery.readSessionTranscript("s1", undefined, {
				since: 4,
			});
			expect(window.listing).toEqual(listed(1, 2, 3));
			expect(window).not.toHaveProperty("removed");
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("lists the page and what moved before it since its read", () =>
		Effect.gen(function* () {
			const readQuery = yield* seedTranscript;
			const window = yield* readQuery.readSessionTranscript(
				"s1",
				{ after: 3 },
				{ from: "s1-m2", since: 0 },
			);
			expect(window.listing).toEqual(listed(2, 3, 1));
			expect(window).toMatchObject({
				removed: [{ id: "gone", version: 4 }],
				removedParts: [],
			});
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("lists nothing for a page start or a cursor the store lacks", () =>
		Effect.gen(function* () {
			const readQuery = yield* seedTranscript;
			const gone = yield* readQuery.readSessionTranscript("s1", undefined, {
				from: "gone",
				since: 4,
			});
			const ahead = yield* readQuery.readSessionTranscript(
				"s1",
				{ after: 9 },
				{ since: 4 },
			);
			expect(gone).not.toHaveProperty("listing");
			expect(ahead).not.toHaveProperty("listing");
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect.readPendingInputs", () => {
	const seedInputs = Effect.gen(function* () {
		yield* makeEffectSqlMigrator();
		yield* seedSession("s1");
		const sql = yield* SqlClient.SqlClient;
		for (const [id, state, version] of [
			["i1", "queued", 1],
			["i2", "steering", 2],
			["i3", "removed", 3],
		] as const) {
			yield* sql`
				INSERT INTO pending_inputs (input_id, session_id, text, request, state, admitted_at, version)
				VALUES (${id}, 's1', ${id}, ${JSON.stringify({ text: id })}, ${state}, ${version}, ${version})`;
		}
	});

	it.effect("keeps removals out of a base read and reports them after", () =>
		Effect.gen(function* () {
			yield* seedInputs;
			const readQuery = yield* makeReadQueryEffect;
			const input = (id: string, state: string, version: number) => ({
				inputId: id,
				state,
				request: { text: id },
				admittedAt: version,
				version,
			});

			expect(yield* readQuery.readPendingInputs("s1", { through: 3 })).toEqual({
				rows: [input("i1", "queued", 1), input("i2", "steering", 2)],
				removed: [],
			});
			expect(
				yield* readQuery.readPendingInputs("s1", { after: 1, through: 3 }),
			).toEqual({
				rows: [input("i2", "steering", 2)],
				removed: [{ id: "input:i3", version: 3 }],
			});
			expect(
				(yield* readQuery.readPendingInputs("s1", { after: 1, through: 1 }))
					.rows,
			).toEqual([]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("fails as a read error on a request it cannot decode", () =>
		Effect.gen(function* () {
			yield* seedInputs;
			const sql = yield* SqlClient.SqlClient;
			yield* sql`UPDATE pending_inputs SET request = '{' WHERE input_id = 'i2'`;
			const readQuery = yield* makeReadQueryEffect;

			const error = yield* Effect.flip(
				readQuery.readPendingInputs("s1", { through: 3 }),
			);
			expect(error).toBeInstanceOf(ReadQueryEffectError);
			expect(error).toMatchObject({ operation: "readPendingInputs" });
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect.readPendingApprovals", () => {
	it.effect("reads what is pending, or every change in a window", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			yield* seedSession("elsewhere", { projectId: "other-project" });
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO pending_approvals (id, session_id, type, status, created_at, version)
				VALUES ('a1', 's1', 'permission', 'pending', 1, 1),
					('a2', 's1', 'question', 'resolved', 2, 2),
					('a3', 'elsewhere', 'permission', 'pending', 3, 3),
					('a4', 's1', 'permission', 'pending', 4, 4)`;
			yield* setVersion(4);
			const readQuery = yield* makeReadQueryEffect;
			const ids = (read: { readonly rows: readonly { id: string }[] }) =>
				read.rows.map(({ id }) => id);

			const base = yield* readQuery.readPendingApprovals(scope);
			expect(ids(base)).toEqual(["a1", "a4"]);
			expect(base.version).toBe(4);
			expect(
				ids(
					yield* readQuery.readPendingApprovals(scope, {
						after: 1,
						through: 3,
					}),
				),
			).toEqual(["a2"]);
			expect(
				ids(yield* readQuery.readPendingApprovals(scope, { after: 1 })),
			).toEqual(["a2", "a4"]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect.listSessionGitRefreshTargets", () => {
	it.effect(
		"adds every live or conduit-made workspace when asked for all",
		() =>
			Effect.gen(function* () {
				const workspace = (origin: "existing" | "conduit") => ({
					cause: "launch" as const,
					worktrees: { app: `/tmp/${origin}` },
					origin,
				});
				yield* makeEffectSqlMigrator();
				yield* seedSession("requested", { updatedAt: 4 });
				yield* seedSession("live", {
					updatedAt: 3,
					workspace: workspace("existing"),
				});
				yield* seedSession("made", {
					updatedAt: 2,
					workspace: workspace("conduit"),
					settledAt: 1,
				});
				yield* seedSession("settled", {
					updatedAt: 1,
					workspace: workspace("existing"),
					settledAt: 1,
				});
				yield* seedSession("elsewhere", {
					projectId: "other-project",
					workspace: workspace("existing"),
				});
				const readQuery = yield* makeReadQueryEffect;

				expect(
					yield* readQuery.listSessionGitRefreshTargets(scope, {
						sessionIds: ["requested", "live"],
						all: false,
					}),
				).toEqual([
					{ id: "requested" },
					{ id: "live", workspace: workspace("existing") },
				]);
				expect(
					yield* readQuery.listSessionGitRefreshTargets(scope, {
						sessionIds: ["requested"],
						all: true,
					}),
				).toEqual([
					{ id: "requested" },
					{ id: "live", workspace: workspace("existing") },
					{ id: "made", workspace: workspace("conduit") },
				]);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);
});
