// Failure modes (conduit-test-5dwwx.43): a row conduit writes itself (a setup, a compaction, a
// notice, a turn's error) is told from a conversation row by its id, so a reader that misses one
// prefix treats it as a row the provider held; a fork of a fork loses a turn error kept past its
// cut, because the copy's owner is found by parsing ids; head realignment resumes the provider at
// a notice it never saw; a rewind of a Run that a notice opens names the notice, which the provider
// cannot cut at and which keeps no files, and gives the user's own message back as a draft; a fork's last message time counts a notice.
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import { previewHeadMove } from "../../../src/lib/domain/project-services/Services/session-rewind.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { readOwedRealignment } from "../../../src/lib/persistence/effect/head-realignment.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { messageRowsToHistory } from "../../../src/lib/persistence/session-history-adapter.js";
import { makeMockAccountDirectory } from "../../helpers/mock-factories.js";

const testLayer = makePersistenceEffectLayer(":memory:", "test-project");

const created = (sessionId: string, at: number) =>
	canonicalEvent(
		"session.created",
		sessionId,
		{ sessionId, title: sessionId, provider: "claude" },
		{ createdAt: at },
	);
const message = (
	sessionId: string,
	messageId: string,
	role: "user" | "assistant",
	at: number,
) =>
	canonicalEvent(
		"message.created",
		sessionId,
		{ sessionId, messageId, role },
		{ createdAt: at },
	);
const notice = (sessionId: string, at: number) =>
	canonicalEvent(
		"turn.notice",
		sessionId,
		{ text: "Heads up" },
		{ createdAt: at },
	);
const turnError = (sessionId: string, messageId: string, at: number) =>
	canonicalEvent(
		"turn.error",
		sessionId,
		{ messageId, error: "boom" },
		{ provider: "claude", createdAt: at },
	);

/** Each row's kind and cause, with the cause named by its event's type. */
const rowsOf = (sessionId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) => sql<{ kind: string | null; cause: string | null }>`
			SELECT m.kind, e.type AS cause FROM messages m
			LEFT JOIN events e ON e.sequence = m.cause_sequence
			WHERE m.session_id = ${sessionId} ORDER BY m.ordinal`,
	);

describe("Transcript row kind and cause", () => {
	it.effect("records each row conduit writes with its kind and cause", () =>
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			yield* commit([
				created("s", 1),
				canonicalEvent("session.setup_started", "s", {
					sessionId: "s",
					source: "daemon",
				}),
				canonicalEvent("session.compaction", "s", {
					sessionId: "s",
					state: "completed",
					detail: "Compacted",
				}),
				message("s", "ask", "user", 10),
				notice("s", 11),
				message("s", "answer", "assistant", 12),
				turnError("s", "answer", 13),
			]);
			expect(yield* rowsOf("s")).toEqual([
				{ kind: "setup", cause: null },
				{ kind: "compaction", cause: "session.compaction" },
				{ kind: null, cause: null },
				{ kind: "notice", cause: "turn.notice" },
				{ kind: null, cause: null },
				{ kind: "turn_error", cause: "turn.error" },
			]);
			// The notice renders from its row's kind; its part carries no marker of its own.
			const read = yield* ReadQueryEffectTag;
			const rows = yield* read.getSessionMessagesWithParts("s");
			const noticeRow = rows.find((row) => row.kind === "notice");
			expect(noticeRow?.parts.map((part) => part.metadata)).toEqual([null]);
			expect(
				messageRowsToHistory(rows, { pageSize: 50 })
					.messages.flatMap((row) => row.parts ?? [])
					.filter((part) => part.type === "notice"),
			).toMatchObject([{ type: "notice", text: "Heads up" }]);
			// The setup row is the only one the history count leaves out.
			expect((yield* read.getSessionHistoryMetadata("s")).messageCount).toBe(5);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"keeps a turn error past the cut through a fork of a fork, and dates the fork by conversation rows",
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				const sql = yield* SqlClient.SqlClient;
				// The notice is written before the answer but stamped after it; the error is past the cut.
				yield* commit([
					created("parent", 1),
					message("parent", "ask", "user", 10),
					notice("parent", 30),
					message("parent", "answer", "assistant", 20),
					turnError("parent", "answer", 40),
				]);
				const forkAt = (sessionId: string, from: string, point: string) =>
					commit([
						canonicalEvent(
							"session.created",
							sessionId,
							{
								sessionId,
								provider: "claude",
								title: sessionId,
								forkedFrom: from,
								inheritsHistory: true,
								forkPointMessageId: point,
								forkPointTimestamp: 20,
							},
							{ createdAt: 50 },
						),
					]);
				yield* forkAt("child", "parent", "answer");
				yield* forkAt("grandchild", "child", "answer_child");
				const inherited = [
					{ kind: null, cause: null },
					{ kind: "notice", cause: "turn.notice" },
					{ kind: null, cause: null },
					{ kind: "turn_error", cause: "turn.error" },
				];
				expect(yield* rowsOf("child")).toEqual(inherited);
				expect(yield* rowsOf("grandchild")).toEqual(inherited);
				expect(
					yield* sql`SELECT id, last_message_at FROM sessions
						WHERE id IN ('child', 'grandchild') ORDER BY id`,
				).toEqual([
					{ id: "child", last_message_at: 20 },
					{ id: "grandchild", last_message_at: 20 },
				]);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"realigns the Head to the newest row the provider held, past a notice",
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				const sql = yield* SqlClient.SqlClient;
				const hidden = ["cut-user", "hidden-assistant"];
				yield* commit([
					created("s", 1),
					message("s", "kept-user", "user", 10),
					message("s", "kept-assistant", "assistant", 11),
					notice("s", 12),
					message("s", "cut-user", "user", 13),
					message("s", "hidden-assistant", "assistant", 14),
				]);
				for (const [node, parent] of [
					["kept", null],
					["cut", "kept"],
				] as const)
					yield* sql`INSERT INTO history_nodes (session_id, id, parent_id, run_id, available, created_at)
						VALUES ('s', ${node}, ${parent}, ${node}, 1, 0)`;
				yield* sql`UPDATE messages SET history_node_id = CASE WHEN id IN ${sql.in(hidden)}
					THEN 'cut' ELSE 'kept' END WHERE session_id = 's'`;
				yield* sql`INSERT OR REPLACE INTO history_heads (session_id, node_id) VALUES ('s', 'cut')`;
				yield* commit([
					canonicalEvent("head.move_started", "s", {
						moveId: "rewind",
						kind: "rewind",
						messageId: "cut-user",
						from: "cut",
						to: "kept",
					}),
					canonicalEvent("head.moved", "s", { moveId: "rewind", to: "kept" }),
				]);
				expect(
					(yield* readOwedRealignment(sql, "s"))?.rewind?.resumeSessionAt,
				).toBe("kept-assistant");
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"cuts a Run that a notice opens at its user message, for the provider and the user",
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				const sql = yield* SqlClient.SqlClient;
				yield* commit([
					created("s", 1),
					message("s", "kept-user", "user", 10),
					message("s", "kept-assistant", "assistant", 11),
					notice("s", 12),
					message("s", "cut-user", "user", 13),
				]);
				for (const [node, parent] of [
					["kept", null],
					["cut", "kept"],
				] as const)
					yield* sql`INSERT INTO history_nodes (session_id, id, parent_id, run_id, available, created_at)
						VALUES ('s', ${node}, ${parent}, ${node}, 1, 0)`;
				yield* sql`UPDATE messages SET history_node_id = CASE WHEN id LIKE 'kept%'
					THEN 'kept' ELSE 'cut' END WHERE session_id = 's'`;
				yield* sql`INSERT OR REPLACE INTO history_heads (session_id, node_id) VALUES ('s', 'cut')`;
				// The notice has no message.created event, so a cut named by it has no files to restore.
				expect(
					(yield* previewHeadMove("s", {
						_tag: "rewind",
						messageId: "cut-user",
					})).files,
				).toBe("available");
				yield* commit([
					canonicalEvent("head.move_started", "s", {
						moveId: "rewind",
						kind: "rewind",
						messageId: "cut-user",
						from: "cut",
						to: "kept",
					}),
					canonicalEvent("head.moved", "s", { moveId: "rewind", to: "kept" }),
				]);
				expect((yield* readOwedRealignment(sql, "s"))?.rewind).toEqual({
					resumeSessionAt: "kept-assistant",
					targetMessageId: "cut-user",
					removedMessageIds: ["cut-user"],
				});
			}).pipe(
				Effect.provideService(AccountDirectory, makeMockAccountDirectory()),
				Effect.provide(testLayer, { local: true }),
			),
	);
});
