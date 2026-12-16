/**
 * What a session waits on, as orchestration reports it (md2y.4): one derivation that the session
 * list, wait and webhooks share.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { loadLedger } from "../persistence/effect/run-ledger-store.js";
import {
	inputRunEnd,
	lastRunEnd,
	type SessionLedgerState,
	viewLedger,
} from "../provider/run-ledger/run-ledger-decider.js";
import type { SessionActivityView } from "../shared-types.js";
import { deriveSessionActivity } from "./session-activity-view.js";

/** A person's approval or answer, its Run, or nothing. */
export type SessionState =
	| "idle"
	| "needs_answer"
	| "needs_approval"
	| "running";

/**
 * An approval (a permission prompt or ExitPlanMode) outranks a question, which outranks the
 * Run: whatever needs a person shows first.
 */
export const sessionStateOf = (
	activity: SessionActivityView | undefined,
): SessionState =>
	activity?.needsYou === "approval"
		? "needs_approval"
		: activity?.needsYou === "reply"
			? "needs_answer"
			: activity?.foreground === "working"
				? "running"
				: "idle";

export type SessionStateRead = {
	readonly state: SessionState;
	/** How the Run ended, when idle: the input's Run's with an input, else the latest Run's. */
	readonly runOutcome?: "completed" | "failed" | "interrupted";
	/** The oldest open AskUserQuestion, which AnswerQuestion answers by its tool id. */
	readonly openQuestions?: {
		readonly toolId: string;
		readonly questions: unknown;
	};
	/** The message a session read starts at: the input's, else the latest user message. */
	readonly cursor?: string;
};

/** An input's Run (or the latest Run) so far, and the message a session read starts at. */
type RunProgress = {
	/** Queued, steering, sent with no Run yet, or its Run open: running whatever the Ledger's active Run. */
	readonly pending: boolean;
	readonly end: ReturnType<typeof inputRunEnd>;
	readonly cursor?: string;
};

/**
 * Which sessions' state a committed event can change. A prompt's (permission.* or question.*) is
 * its session's and every ancestor's, since a descendant's prompt is theirs; a delta changes none;
 * any other event, its own session's.
 */
export const stateReachOf = (type: string): "lineage" | "session" | "none" =>
	type.startsWith("permission.") || type.startsWith("question.")
		? "lineage"
		: type.endsWith(".delta")
			? "none"
			: "session";

/**
 * The session list's roll-up: the active Run and the open prompts of the session's whole family. A
 * Codex async question is answered by a later message and pauses nothing, so it is no prompt.
 */
const readFamilyState = (
	sql: SqlClient.SqlClient,
	sessionId: string,
	ledger: SessionLedgerState | undefined,
) =>
	Effect.map(
		sql<{ id: string; type: string; input: string | null }>`
			WITH RECURSIVE family(id) AS (
				SELECT ${sessionId}
				UNION SELECT s.id FROM sessions s JOIN family f ON s.parent_id = f.id
			)
			SELECT id, type, input FROM pending_approvals
			WHERE status = 'pending' AND session_id IN (SELECT id FROM family)
				AND (type <> 'question' OR COALESCE(json_extract(details, '$.delivery'), '') <> 'async')
			ORDER BY created_at, id`,
		(prompts) => {
			const active = ledger && viewLedger(ledger).active;
			const questions = prompts.filter(({ type }) => type === "question");
			const [oldest] = questions;
			return {
				approvalId: prompts.find(({ type }) => type !== "question")?.id,
				base: sessionStateOf(
					deriveSessionActivity({
						...(active ? { run: { origin: active.origin } } : {}),
						tasks: { tag: "none" },
						servers: [],
						prompts: {
							approvals: prompts.length - questions.length,
							questions: questions.length,
						},
					}),
				),
				...(oldest
					? {
							openQuestions: {
								toolId: oldest.id,
								questions: JSON.parse(oldest.input ?? "null") as unknown,
							},
						}
					: {}),
			};
		},
	);

/**
 * A prompt of the session or a descendant, open or resolved, by its tool id; undefined for one
 * outside the family. A permission prompt and ExitPlanMode are both type "permission".
 */
export const readFamilyPrompt = (sessionId: string, toolId: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.map(
			sql<{
				type: "permission" | "question";
				status: "pending" | "resolved";
				tool_name: string | null;
				session_id: string;
			}>`
				WITH RECURSIVE family(id) AS (
					SELECT ${sessionId}
					UNION SELECT s.id FROM sessions s JOIN family f ON s.parent_id = f.id
				)
				SELECT type, status, tool_name, session_id FROM pending_approvals
				WHERE id = ${toolId} AND session_id IN (SELECT id FROM family)`,
			([prompt]) => prompt,
		),
	);

/** Without an input: the latest Run's end, from the latest user message. */
const readLatestProgress = (
	sql: SqlClient.SqlClient,
	sessionId: string,
	ledger: SessionLedgerState | undefined,
) =>
	Effect.map(
		sql<{ id: string }>`
			SELECT id FROM messages WHERE session_id = ${sessionId} AND role = 'user'
			ORDER BY ordinal DESC, created_at DESC, id DESC LIMIT 1`,
		([message]): RunProgress => ({
			pending: false,
			end: ledger && lastRunEnd(ledger),
			...(message ? { cursor: message.id } : {}),
		}),
	);

/** The input's Run, from its tray row and the Ledger; "UnknownInput" when neither admitted it. */
const readInputProgress = (
	sql: SqlClient.SqlClient,
	sessionId: string,
	ledger: SessionLedgerState | undefined,
	inputId: string,
) =>
	Effect.gen(function* () {
		const [message] = yield* sql<{ id: string }>`
			SELECT id FROM messages WHERE session_id = ${sessionId}
				AND (input_id = ${inputId} OR id = ${inputId})
			ORDER BY ordinal, created_at, id LIMIT 1`;
		// The tray keeps every input it admitted, "removed" once sent or cancelled.
		const [tray] = yield* sql<{ state: string }>`
			SELECT state FROM pending_inputs
			WHERE session_id = ${sessionId} AND input_id = ${inputId}`;
		const end = ledger && inputRunEnd(ledger, inputId);
		if (!tray && !end) return "UnknownInput" as const;
		return {
			// Queued (again, after a failed Run) or steering; "unrun" or "open" in the Ledger.
			pending:
				(tray !== undefined && tray.state !== "removed") ||
				typeof end === "string",
			end,
			...(message ? { cursor: message.id } : {}),
		} satisfies RunProgress;
	});

/** Running while the Run is pending; an idle session reports how its Run ended. */
const settle = (
	base: SessionState,
	{ pending, end }: RunProgress,
): Pick<SessionStateRead, "state" | "runOutcome"> => {
	const state = pending && base === "idle" ? "running" : base;
	return state === "idle" && typeof end === "object"
		? { state, runOutcome: end.outcome === "error" ? "failed" : end.outcome }
		: { state };
};

/** What names the session's entering its state; see readSessionTransition. */
const enteredOf = (
	{ state, openQuestions }: SessionStateRead,
	approvalId: string | undefined,
	{ end }: RunProgress,
) => {
	switch (state) {
		case "needs_approval":
			return approvalId;
		case "needs_answer":
			return openQuestions?.toolId;
		case "idle":
			return typeof end === "object" ? end.runId : undefined;
		default:
			return undefined;
	}
};

/**
 * The state and what names the session's entering it: the ended Run's id when idle, the open
 * prompt's tool id when it needs a person; none while running or before any Run has ended.
 */
const readState = (sessionId: string, afterInputId?: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.withTransaction(
			Effect.gen(function* () {
				const [session] =
					yield* sql`SELECT 1 FROM sessions WHERE id = ${sessionId}`;
				if (!session) return "UnknownSession" as const;
				const ledger = (yield* loadLedger(sessionId))?.state;
				const { base, approvalId, ...openQuestions } = yield* readFamilyState(
					sql,
					sessionId,
					ledger,
				);
				const progress =
					afterInputId === undefined
						? yield* readLatestProgress(sql, sessionId, ledger)
						: yield* readInputProgress(sql, sessionId, ledger, afterInputId);
				if (progress === "UnknownInput") return progress;
				const read = {
					...settle(base, progress),
					...openQuestions,
					...(progress.cursor === undefined ? {} : { cursor: progress.cursor }),
				} satisfies SessionStateRead;
				return { read, entered: enteredOf(read, approvalId, progress) };
			}),
		),
	);

/**
 * The session's state, read in one transaction from the Run Ledger, the session's and its
 * descendants' open prompts, and the inbox tray. With an input, the session is running until that
 * input's Run has ended; "UnknownInput" when the session never admitted it, "UnknownSession" once
 * it is deleted.
 */
export const readSessionState = (sessionId: string, afterInputId?: string) =>
	Effect.map(readState(sessionId, afterInputId), (state) =>
		typeof state === "string" ? state : state.read,
	);

/**
 * The session's state as readSessionState reads it without an input, with `entered`: what names
 * its entering that state, the same on every read until the state changes. Undefined once the
 * session is deleted; `entered` is undefined while running and before any Run has ended.
 */
export const readSessionTransition = (sessionId: string) =>
	Effect.map(readState(sessionId), (state) =>
		typeof state === "string" ? undefined : state,
	);
