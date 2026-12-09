// Adding an attachment to an input draft. How it could fail:
// 1. an add to a draft that does not exist and cannot be made creates one, or stores the blob;
// 2. a repeated id adds a second row instead of returning the live one;
// 3. a removed id comes back to life instead of staying ended;
// 4. attachments lose their order, or a session's draft is treated as a standalone draft.
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { InputDraftsTag } from "../../../../src/lib/domain/project-services/Services/input-drafts.js";
import { makeTestHandlerLayer } from "../../../helpers/mock-factories.js";

const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";

describe("InputDrafts.addAttachment", () => {
	it.effect("ends an add to a draft that cannot be made, writing nothing", () =>
		Effect.gen(function* () {
			const drafts = yield* InputDraftsTag;
			const sql = yield* SqlClient.SqlClient;
			expect(yield* drafts.addAttachment({ draft: "none" }, "a", PNG)).toEqual({
				ended: "removed",
			});
			expect(
				yield* drafts.addAttachment({ session: "missing" }, "b", PNG, "x.png"),
			).toEqual({ ended: "removed" });
			expect(yield* sql`SELECT id FROM draft_attachments`).toEqual([]);
			expect(yield* sql`SELECT draft_key FROM input_drafts`).toEqual([]);
		}).pipe(Effect.provide(makeTestHandlerLayer(), { local: true })),
	);

	it.effect(
		"adds in order, returns a live id as it is, and keeps a removed id ended",
		() =>
			Effect.gen(function* () {
				const drafts = yield* InputDraftsTag;
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO sessions (id, project_id, provider, title, status, created_at, updated_at)
				VALUES ('s1', 'test-project', 'claude', 'Session', 'idle', 1, 1)`;
				const key = { session: "s1" };
				const first = yield* drafts.addAttachment(key, "one", PNG, "one.png");
				expect(first).toMatchObject({
					attachment: { id: "one", name: "one.png" },
				});
				expect(
					yield* drafts.addAttachment(key, "one", PNG, "renamed.png"),
				).toEqual(first);
				expect(
					yield* drafts.addAttachment(key, "two", PNG, "two.png"),
				).toMatchObject({ attachment: { id: "two" } });
				yield* drafts.removeAttachment(key, "one");
				expect(yield* drafts.addAttachment(key, "one", PNG)).toEqual({
					ended: "removed",
				});
				expect(
					yield* sql`SELECT id, position, state FROM draft_attachments
					WHERE draft_key = 's1' ORDER BY position`,
				).toEqual([
					{ id: "one", position: 0, state: "removed" },
					{ id: "two", position: 1, state: "live" },
				]);
				expect(
					yield* sql`SELECT kind FROM input_drafts WHERE draft_key = 's1'`,
				).toEqual([{ kind: "session" }]);
			}).pipe(Effect.provide(makeTestHandlerLayer(), { local: true })),
	);

	it.effect("touches a standalone draft it adds to", () =>
		Effect.gen(function* () {
			const drafts = yield* InputDraftsTag;
			const sql = yield* SqlClient.SqlClient;
			const key = { draft: "d1" };
			yield* drafts.write(key, "text", undefined, "test-project");
			yield* sql`UPDATE input_drafts SET updated_at = 1 WHERE draft_key = 'd1'`;
			expect(
				yield* drafts.addAttachment(key, "a", PNG, undefined, "test-project"),
			).toMatchObject({ attachment: { id: "a" } });
			const [row] = yield* sql<{ updatedAt: number }>`
				SELECT updated_at AS updatedAt FROM input_drafts WHERE draft_key = 'd1'`;
			expect(row?.updatedAt).toBeGreaterThan(1);
		}).pipe(Effect.provide(makeTestHandlerLayer(), { local: true })),
	);
});
