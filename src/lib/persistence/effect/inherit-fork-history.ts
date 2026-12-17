import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { StoredEvent } from "../events.js";
import { refreshHistoryHead } from "./history-graph.js";
import type { ProjectionContext } from "./projectors-effect.js";
import { endToolCalls } from "./tool-call-end.js";

/** Called by session.created while the append transaction still owns the cut. */
export const inheritForkHistory = (
	event: Extract<StoredEvent, { type: "session.created" }>,
	ctx: ProjectionContext,
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const { version } = ctx;
		const sourceId = event.data.forkedFrom ?? event.data.parentId;
		const cutId = event.data.forkPointMessageId;
		const cutTimestamp = event.data.forkPointTimestamp;
		if (
			sourceId === undefined ||
			cutId === undefined ||
			cutTimestamp === undefined
		)
			return;
		const suffix = `_${event.sessionId}`;
		// The cut is the point's place in the Source's write order. The stored
		// point carries only its id and time, which suffice once the row is
		// found; a point whose row is gone falls back to time, then id.
		const atOrBeforeCut = (alias: "m" | "owner") => {
			const row = sql.literal(alias);
			return sql`COALESCE((${row}.ordinal, ${row}.created_at, ${row}.id) <= (
				SELECT cut.ordinal, cut.created_at, cut.id FROM messages cut
				WHERE cut.id = ${cutId} AND cut.session_id = ${sourceId}),
				(${row}.created_at, ${row}.id) <= (${cutTimestamp}, ${cutId}))`;
		};
		// The Source and each session it inherited history from, with the suffix its copies of
		// that session's ids carry in the Source.
		const ancestors = sql`ancestors(session_id, suffix, through_sequence) AS (
			SELECT ${sourceId}, '', ${event.sequence}
			UNION ALL
			SELECT COALESCE(json_extract(created.data, '$.forkedFrom'), json_extract(created.data, '$.parentId')),
				'_' || ancestor.session_id || ancestor.suffix, created.sequence
			FROM ancestors ancestor JOIN events created INDEXED BY idx_events_session_type
				ON created.session_id = ancestor.session_id AND created.type = 'session.created'
			WHERE created.sequence < ancestor.through_sequence
			AND json_extract(created.data, '$.inheritsHistory') = 1
			AND COALESCE(json_extract(created.data, '$.forkedFrom'), json_extract(created.data, '$.parentId')) IS NOT NULL
		)`;
		// A turn's error past the cut stays with its owning reply: the reply its event names, as
		// the Source holds it.
		const retained = sql`SELECT m.* FROM messages m
			WHERE m.session_id = ${sourceId}
			AND (${atOrBeforeCut("m")}
				OR (m.kind = 'turn_error' AND EXISTS (WITH RECURSIVE ${ancestors}
					SELECT 1 FROM events error
					JOIN ancestors ancestor ON ancestor.session_id = error.session_id
					JOIN messages owner
						ON owner.id = json_extract(error.data, '$.messageId') || ancestor.suffix
					WHERE error.sequence = m.cause_sequence
					AND error.type = 'turn.error' AND error.sequence < ${event.sequence}
					AND owner.session_id = ${sourceId}
					AND ${atOrBeforeCut("owner")}
					AND NOT EXISTS (SELECT 1 FROM message_tombstones removed
						WHERE removed.session_id = ${sourceId} AND removed.message_id = owner.id))))
			AND NOT EXISTS (SELECT 1 FROM message_tombstones removed
				WHERE removed.session_id = ${sourceId} AND removed.message_id = m.id)`;

		// Turns precede messages because messages.turn_id has a foreign key.
		// Copy closed history, never live reservations or native execution.
		// A bounded turn can predate its latest model. Resolve only that keyed
		// metadata, following inherited ids back through creation events.
		yield* sql`WITH RECURSIVE retained AS (${retained}), ${ancestors}, answers AS (
			SELECT turn_id, MIN(created_at) AS started_at, MAX(completed_at) AS completed_at,
				SUM(cost) AS cost, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out
			FROM retained WHERE role = 'assistant' GROUP BY turn_id
		), bounded AS (
			SELECT t.*, NOT EXISTS (
				SELECT 1 FROM messages m WHERE m.session_id = ${sourceId}
				AND m.turn_id = t.id AND m.role = 'assistant'
				AND NOT EXISTS (SELECT 1 FROM retained r WHERE r.id = m.id)) AS whole
			FROM turns t WHERE t.session_id = ${sourceId}
		), resolutions AS (
			SELECT t.id AS turn_id, e.data,
				ROW_NUMBER() OVER (PARTITION BY t.id ORDER BY e.sequence DESC) AS ordinal
			FROM ancestors ancestor JOIN events e INDEXED BY idx_events_session_type
				ON e.session_id = ancestor.session_id AND e.type = 'turn.model_resolved'
				AND e.sequence < ancestor.through_sequence
			JOIN retained m ON m.id = COALESCE(json_extract(e.data, '$.messageId'), (
				SELECT json_extract(anchor.data, '$.messageId')
				FROM events anchor INDEXED BY idx_events_session_type
				WHERE anchor.session_id = ancestor.session_id AND anchor.type = 'message.created'
				AND anchor.sequence < e.sequence
				ORDER BY anchor.sequence DESC LIMIT 1)) || ancestor.suffix
			JOIN bounded t ON t.id = CASE WHEN json_extract(e.data, '$.messageId') IS NULL
				THEN COALESCE(m.turn_id, m.id) ELSE m.turn_id END AND NOT t.whole
			WHERE json_extract(e.data, '$.messageId') IS NOT NULL OR (
				SELECT CASE WHEN state.type IN ('turn.completed', 'turn.error', 'turn.interrupted')
					OR (state.type = 'session.status' AND json_extract(state.data, '$.status') = 'idle')
					THEN 0 ELSE 1 END
				FROM events state INDEXED BY idx_events_session_seq
				WHERE state.session_id = ancestor.session_id AND state.sequence < e.sequence
				AND (state.type IN ('message.created', 'tool.started', 'turn.completed', 'turn.error', 'turn.interrupted')
					OR (state.type = 'session.status' AND json_extract(state.data, '$.status') IN ('busy', 'idle')))
				ORDER BY state.sequence DESC LIMIT 1) = 1
		)
			INSERT INTO turns
			(id, session_id, state, user_message_id, assistant_message_id,
			 cost, tokens_in, tokens_out, requested_at, started_at, completed_at,
			 requested_model, expected_model, actual_model, effort, context_window)
			SELECT t.id || ${suffix}, ${event.sessionId},
				CASE WHEN t.whole AND t.state NOT IN ('pending', 'running')
					THEN t.state ELSE 'completed' END,
				t.user_message_id || ${suffix},
				COALESCE((SELECT m.id || ${suffix} FROM retained m WHERE m.id = t.assistant_message_id),
					(SELECT m.id || ${suffix} FROM retained m WHERE m.turn_id = t.id AND m.role = 'assistant'
						ORDER BY (SELECT MAX(previous.completed_at) FROM retained previous
							WHERE previous.turn_id = t.id AND previous.role = 'assistant'
							AND previous.completed_at <= m.created_at
							AND (previous.ordinal, previous.created_at, previous.id) < (m.ordinal, m.created_at, m.id)) DESC,
							m.ordinal, m.created_at, m.id LIMIT 1)),
				CASE WHEN t.whole AND a.turn_id IS NOT NULL THEN t.cost ELSE a.cost END,
				CASE WHEN t.whole AND a.turn_id IS NOT NULL THEN t.tokens_in ELSE a.tokens_in END,
				CASE WHEN t.whole AND a.turn_id IS NOT NULL THEN t.tokens_out ELSE a.tokens_out END,
				t.requested_at, CASE WHEN t.whole THEN t.started_at ELSE a.started_at END,
				CASE WHEN t.whole AND t.state NOT IN ('pending', 'running') THEN t.completed_at
					WHEN a.turn_id IS NULL THEN ${event.createdAt}
					WHEN (SELECT m.is_streaming FROM retained m WHERE m.turn_id = t.id AND m.role = 'assistant'
						ORDER BY m.ordinal DESC, m.created_at DESC, m.id DESC LIMIT 1) = 0 THEN a.completed_at
					ELSE ${event.createdAt} END,
				CASE WHEN a.turn_id IS NOT NULL THEN CASE WHEN t.whole THEN t.requested_model
					ELSE json_extract(resolution.data, '$.requestedModel') END END,
				CASE WHEN a.turn_id IS NOT NULL THEN CASE WHEN t.whole THEN t.expected_model
					ELSE json_extract(resolution.data, '$.expectedModel') END END,
				CASE WHEN a.turn_id IS NOT NULL THEN CASE WHEN t.whole THEN t.actual_model
					ELSE json_extract(resolution.data, '$.actualModel') END END,
				t.effort, t.context_window
			FROM bounded t JOIN retained prompt ON prompt.id = t.user_message_id
			LEFT JOIN answers a ON a.turn_id = t.id
			LEFT JOIN resolutions resolution ON resolution.turn_id = t.id AND resolution.ordinal = 1
			WHERE 1
			ORDER BY prompt.created_at, prompt.id
			ON CONFLICT (id) DO NOTHING`;

		yield* sql`WITH retained AS (${retained})
			INSERT INTO messages
			(id, session_id, turn_id, role, text, cost, tokens_in, tokens_out,
			 tokens_cache_read, tokens_cache_write, is_streaming, is_inherited,
			 last_applied_seq, created_at, updated_at, context_window, version,
			 is_backfilled, rest_digest, rest_event_id, rest_payload, parent_id,
			 finish, error, input_id, steered, context_tokens, completed_at, is_human_sent,
			 ordinal, history_node_id, kind, cause_sequence, withdrawn_sequence)
			SELECT m.id || ${suffix}, ${event.sessionId},
				(SELECT t.id FROM turns t WHERE t.id = m.turn_id || ${suffix}
					AND (m.role != 'user' OR EXISTS (SELECT 1 FROM retained a
						WHERE a.turn_id = m.id AND a.role = 'assistant'))),
				m.role, m.text, m.cost, m.tokens_in, m.tokens_out,
				m.tokens_cache_read, m.tokens_cache_write, m.is_streaming,
				CASE WHEN m.kind IN ('compaction', 'turn_error') THEN m.is_inherited ELSE 1 END,
				${event.sequence}, m.created_at, m.updated_at, m.context_window, ${version},
				m.is_backfilled, m.rest_digest, m.rest_event_id, m.rest_payload,
				m.parent_id || ${suffix}, m.finish, m.error, m.input_id, 0,
				m.context_tokens, m.completed_at, 0,
				-- The source's write order, so the child reads the same history
				-- and its own messages number on from it.
				m.ordinal, m.history_node_id, m.kind, m.cause_sequence, m.withdrawn_sequence
			FROM retained m ORDER BY m.ordinal, m.created_at, m.id
			ON CONFLICT (id) DO NOTHING`;
		// 82tn.50: the fork starts from a node: it keeps the copied rows' nodes and their Head.
		yield* sql`INSERT INTO history_nodes (session_id, id, parent_id, run_id, available, created_at)
			SELECT ${event.sessionId}, n.id, n.parent_id, n.run_id, n.available, n.created_at
			FROM history_nodes n WHERE n.session_id = ${sourceId}
			AND n.id IN (SELECT history_node_id FROM messages WHERE session_id = ${event.sessionId})
			ON CONFLICT (session_id, id) DO NOTHING`;
		yield* refreshHistoryHead(event.sessionId);

		// The retained result is only the preview. Keep its pointer into the
		// Source event log so opening full tool output does not duplicate it.
		// A tool copy's end, what ended it and its status are Tool Call End's, so Forked writes them.
		yield* sql`WITH retained AS (${retained})
			INSERT INTO message_parts
			(id, message_id, type, text, tool_name, call_id, input, result,
			 status, sort_order, created_at, updated_at, metadata,
			 rest_payload, version, result_event_seq, result_bytes, surfacing_ordinal,
			 surfacing_probabilities, surfacing_set_version, surfacing_model,
			 run_id, folder, started_at, last_progress_at, parent_tool_id, background)
			SELECT p.id || ${suffix}, p.message_id || ${suffix}, p.type, p.text,
				p.tool_name, p.call_id || ${suffix}, p.input, p.result,
				CASE WHEN p.type = 'tool' THEN NULL ELSE p.status END,
				p.sort_order, p.created_at, p.updated_at,
				p.metadata, p.rest_payload, ${version}, p.result_event_seq, p.result_bytes,
				p.surfacing_ordinal, p.surfacing_probabilities, p.surfacing_set_version,
				p.surfacing_model,
				p.run_id, p.folder, p.started_at, p.last_progress_at, p.parent_tool_id, p.background
			FROM message_parts p JOIN retained m ON m.id = p.message_id
			ORDER BY m.created_at, m.id, p.sort_order, p.id
			ON CONFLICT (id) DO NOTHING`;
		yield* endToolCalls(
			{
				_tag: "Forked",
				from: sourceId,
				into: event.sessionId,
				at: event.createdAt,
			},
			ctx,
		);

		// An inherited tool call keeps its page card. Forks copy no events: the
		// Source's page events stay readable, and their blobs stored, because this
		// fork's lineage holds every Source event before it (ADR-0013). Parts
		// projected before refs hold the id under its own key.
		yield* sql`WITH retained AS (${retained})
			INSERT INTO pages (session_id, page_id, title, page_hash, heights, version)
			SELECT ${event.sessionId}, pg.page_id, pg.title, pg.page_hash, pg.heights, ${version}
			FROM pages pg WHERE pg.session_id = ${sourceId}
			AND pg.page_id IN (SELECT coalesce(json_extract(p.metadata, '$.refs.pageId'),
					json_extract(p.metadata, '$.pageId'))
				FROM message_parts p JOIN retained m ON m.id = p.message_id)
			ON CONFLICT (session_id, page_id) DO NOTHING`;
		// An inherited html_preview step keeps its preview the same way.
		yield* sql`WITH retained AS (${retained})
			INSERT INTO page_previews (session_id, preview_id, preview, version)
			SELECT ${event.sessionId}, pv.preview_id, pv.preview, ${version}
			FROM page_previews pv WHERE pv.session_id = ${sourceId}
			AND pv.preview_id IN (SELECT coalesce(json_extract(p.metadata, '$.refs.previewId'),
					json_extract(p.metadata, '$.previewId'))
				FROM message_parts p JOIN retained m ON m.id = p.message_id)
			ON CONFLICT (session_id, preview_id) DO NOTHING`;

		// Inherited prompts do not count as human sends. Attention still needs a
		// turn-end cursor so the fork starts seen and future results can advance it.
		yield* sql`WITH retained AS (${retained}), ended AS (
			SELECT t.*, prompt.input_id FROM turns t
			JOIN messages prompt ON prompt.id = t.user_message_id
			WHERE t.session_id = ${event.sessionId} AND (t.state IN ('error', 'interrupted')
				OR prompt.completed_at IS NOT NULL
				OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = ${event.sessionId}
					AND m.turn_id = t.id AND m.role = 'assistant' AND m.completed_at IS NOT NULL))
			ORDER BY t.completed_at DESC, t.requested_at DESC, t.id DESC LIMIT 1
		)
			UPDATE sessions SET status = 'idle', updated_at = ${event.createdAt},
				history_complete = 0, last_user_message_at = NULL,
				last_message_at = (SELECT MAX(created_at) FROM retained WHERE kind IS NULL),
				last_turn_end_version = (SELECT ${event.streamVersion} FROM ended),
				last_turn_end_input_id = (SELECT input_id FROM ended),
				last_turn_error_at = (SELECT completed_at FROM ended
					WHERE state = 'error' AND NOT EXISTS (
						SELECT 1 FROM retained m WHERE m.role = 'user' AND m.created_at > ended.completed_at))
			WHERE id = ${event.sessionId}`;
	});
