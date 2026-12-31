import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { StoredEvent } from "../events.js";
import { joinHeadWhileIdle } from "./history-graph.js";

/**
 * A Transcript Notice is a row conduit writes into a transcript itself: a notice, or a turn's
 * error. This is its one writer, for the projector and the Run Ledger arm alike. The caller decides
 * whether to post; this decides the row: its id (the key and the causing event's sequence, or the
 * Run Input whose words it holds, so a replay writes the same row), its kind and cause, its place in the session's write order, its one
 * part, and its History Node. Readers go by the kind and cause, never the id. It returns the row it
 * wrote, which the caller stamps; a replay returns none.
 *
 * A notice is the last word of the Run open when its fact arrived: it waits for that Run's seal,
 * or joins the Head when none was open.
 */
export const writeTranscriptNotice = (
	event: StoredEvent,
	notice: {
		readonly key: string;
		/** Tells apart the notices one event posts under the same key. */
		readonly index?: number;
		readonly text: string;
		/** Present for a turn's error, which renders as an error rather than a notice. */
		readonly error?: { readonly code?: string | undefined };
		/**
		 * The Run Input whose words these are, one Conduit wrote; the row stands directly before the
		 * user's message it went with, if any (hyx7k.9).
		 */
		readonly input?: {
			readonly inputId: string;
			readonly beforeMessageId: string | null;
		};
	},
	context: {
		readonly version: number;
		/**
		 * A Run was open when the causing fact arrived, so the notice waits for that Run's seal. Until
		 * the Run Ledger arm folds the fact the ledger says so itself; the arm, which writes after its
		 * fold, passes what it saw before.
		 */
		readonly runWasOpen?: boolean;
	},
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const input = notice.input ?? { inputId: null, beforeMessageId: null };
		const id = [notice.key, input.inputId ?? event.sequence, notice.index]
			.filter((part) => part !== undefined)
			.join("-");
		// A replay finds the row and writes nothing, whatever id an older build gave its part.
		const [inserted] = yield* sql<{ id: string }>`INSERT INTO messages
			(id, session_id, role, text, is_streaming, created_at, updated_at, version, ordinal,
				kind, cause_sequence, input_id)
			VALUES (${id}, ${event.sessionId}, 'assistant', '', 0, ${event.createdAt}, ${event.createdAt},
				${context.version}, COALESCE(
					(SELECT ordinal - 0.5 FROM messages WHERE id = ${input.beforeMessageId}),
					(SELECT COALESCE(MAX(ordinal), 0) + 1 FROM messages WHERE session_id = ${event.sessionId})),
				${notice.error ? "turn_error" : "notice"}, ${event.sequence}, ${input.inputId})
			ON CONFLICT (id) DO NOTHING
			RETURNING id`;
		if (!inserted) return [];
		const metadata =
			notice.error?.code === undefined
				? null
				: JSON.stringify({ code: notice.error.code });
		yield* sql`INSERT INTO message_parts
			(id, message_id, type, text, metadata, sort_order, created_at, updated_at, version)
			VALUES (${`${id}-part`}, ${id}, ${notice.error ? "error" : "text"}, ${notice.text},
				${metadata}, 0, ${event.createdAt}, ${event.createdAt}, ${context.version})`;
		if (!context.runWasOpen) yield* joinHeadWhileIdle(event.sessionId, [id]);
		return [id];
	});
