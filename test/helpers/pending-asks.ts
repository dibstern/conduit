import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/** Writes the pending_approvals row a projected permission.asked or question.asked leaves behind. */
export const seedPendingAsk = (ask: {
	readonly id: string;
	readonly sessionId: string;
	readonly type: "permission" | "question";
	readonly provider?: "claude" | "opencode";
	readonly toolName?: string;
	readonly input?: unknown;
	readonly details?: Record<string, unknown>;
}) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT INTO sessions (id, project_id, provider, title, status, created_at, updated_at)
			VALUES (${ask.sessionId}, 'test-project', ${ask.provider ?? "opencode"}, 'Session', 'idle', 0, 0)
			ON CONFLICT(id) DO NOTHING`;
		yield* sql`INSERT OR REPLACE INTO pending_approvals (id, session_id, type, status, tool_name, input, details, version, created_at)
			VALUES (${ask.id}, ${ask.sessionId}, ${ask.type}, 'pending', ${ask.toolName ?? null},
				${JSON.stringify(ask.input ?? (ask.type === "question" ? [{ question: "Continue?" }] : {}))},
				${JSON.stringify(ask.details ?? {})}, 0, 1)`;
	});

export const pendingAskStatus = (id: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<{
			status: string;
		}>`SELECT status FROM pending_approvals WHERE id = ${id}`;
		return row?.status;
	});
