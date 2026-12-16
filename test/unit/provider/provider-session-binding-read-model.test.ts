import { SqliteClient as EffectSqliteClient } from "@effect/sql-sqlite-node";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { describe, expect, it } from "vitest";
import { SqliteProviderSessionBindingReadModel } from "../../../src/lib/provider/provider-session-binding-read-model.js";

describe("SqliteProviderSessionBindingReadModel", () => {
	it("reads the newest active projected row, and nothing once the session's rows are gone", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`CREATE TABLE session_providers (
					id TEXT PRIMARY KEY, session_id TEXT NOT NULL, provider TEXT NOT NULL,
					status TEXT NOT NULL, activated_at INTEGER NOT NULL)`;
				const model = new SqliteProviderSessionBindingReadModel(sql);
				yield* sql`INSERT INTO session_providers VALUES ('s:initial', 's', 'opencode', 'active', 1)`;
				expect(yield* model.getProviderForSession("s")).toBe("opencode");

				yield* sql`UPDATE session_providers SET status = 'stopped' WHERE id = 's:initial'`;
				yield* sql`INSERT INTO session_providers VALUES ('s:7', 's', 'claude-b', 'active', 2)`;
				expect(yield* model.getProviderForSession("s")).toBe("claude-b");

				yield* sql`DELETE FROM session_providers WHERE session_id = 's'`;
				expect(yield* model.getProviderForSession("s")).toBeUndefined();
			}).pipe(
				Effect.provide(EffectSqliteClient.layer({ filename: ":memory:" })),
			),
		);
	});
});
