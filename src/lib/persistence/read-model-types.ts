// SQLite projection row types returned by the Effect read services.

import type { SessionLaunchKind } from "../contracts/session-workspace.js";
import type { MessageVersion, PartVersion } from "../contracts/tool-wire.js";
import type { HistoryMessage } from "../shared-types.js";

export interface SessionRow {
	id: string;
	project_id?: string | null;
	version: number;
	provider: string;
	provider_sid: string | null;
	title: string;
	history_complete?: number;
	parent_id: string | null;
	forked_from?: string | null;
	side_thread?: number;
	fork_point_event: string | null;
	fork_point_timestamp?: number | null;
	fork_point_message_id?: string | null;
	last_message_at: number | null;
	last_user_message_at?: number | null;
	last_turn_error_at: number | null;
	permission_mode: string | null;
	model_id?: string | null;
	model_provider?: string | null;
	variant?: string | null;
	context_window?: string | null;
	/** The session's agent; "" or NULL follows the default agent. */
	agent?: string | null;
	/** The token name or session id that launched it through MCP; NULL otherwise. */
	launched_by?: string | null;
	goal_state?: string | null;
	goal_stuck?: string | null;
	limit_recovery?: string | null;
	/** JSON array of SessionResume, oldest first. */
	resumes?: string | null;
	/** JSON array of WorktreeMarker, oldest first. */
	worktree_markers?: string | null;
	/** JSON NewWorktree; NULL until a Worktree Closure, and again once the closed folders move. */
	new_worktree?: string | null;
	/** JSON SessionWorkspace. NULL uses the project's main folders. */
	workspace?: string | null;
	/** Suggested worktree inferred from the latest turn's writes. */
	workspace_hint?: string | null;
	/** Sequence that introduced the current hint; NULL without a hint. */
	workspace_hint_sequence?: number | null;
	/** Projected Claude native workspace and pending user intent. */
	claude_worktree_state?: string | null;
	/** A Conduit launch: its kind, start, ready time (NULL while preparing) and new branch. */
	launch_kind?: SessionLaunchKind | null;
	launch_started_at?: number | null;
	launch_ready_at?: number | null;
	launch_branch?: string | null;
	last_turn_end_version?: number | null;
	last_turn_end_input_id?: string | null;
	seen_version?: number | null;
	/** Generated: 1 while a root or fork has a turn end newer than seen. */
	unread?: number;
	settled_at: number | null;
	archived_at?: number | null;
	archived_automatically?: number;
	unarchived_at?: number | null;
	unsettled_at?: number | null;
	auto_settle_disabled_at?: number | null;
	jev?: "on" | "off" | null;
	diff_base?: string | null;
	settled_automatically?: number;
	pinned_at: number | null;
	snoozed_at: number | null;
	snoozed_until: number | null;
	woken_at: number | null;
	woken_reason: "approval" | "question" | "error" | "turn" | null;
	created_at: number;
	updated_at: number;
}

export interface PendingApprovalCountRow {
	session_id: string;
	type: "permission" | "question";
	pending_count: number;
}

/** A pending_approvals row as the approvals subscription reads it (ni8.9). */
export interface PendingApprovalRow {
	id: string;
	session_id: string;
	type: "permission" | "question";
	status: "pending" | "resolved";
	tool_name: string | null;
	/** JSON: the tool input, or a question's questions. */
	input: string | null;
	/** JSON: the rest of the asked payload; NULL on rows from before 0030. */
	details: string | null;
	version: number;
}

export interface PendingClaudeQuestionToolRow {
	id: string;
	prompt_id?: string | null;
	provider_process_id?: string | null;
	provider_request_id?: string | null;
	call_id: string | null;
	message_id: string;
	input: string | null;
	created_at: number;
	session_id: string;
}

export interface MessageRow {
	id: string;
	/** Per-session write order; the transcript sorts by it, then created_at, then id. */
	ordinal: number;
	version: MessageVersion;
	session_id: string;
	turn_id: string | null;
	role: string;
	text: string;
	cost: number | null;
	tokens_in: number | null;
	tokens_out: number | null;
	tokens_cache_read: number | null;
	tokens_cache_write: number | null;
	context_tokens?: number | null;
	context_window: number | null;
	is_streaming: number;
	is_backfilled: number;
	is_inherited?: number;
	/** A row conduit wrote itself; absent or null for a conversation row the provider held. */
	kind?: "notice" | "turn_error" | "compaction" | "setup" | null;
	/** The sequence of the event a notice, turn error or compaction row is keyed on. */
	cause_sequence?: number | null;
	/** The sequence of the event that withdrew a model silence notice (5dwwx.32.2); the arm writes it. */
	withdrawn_sequence?: number | null;
	input_id?: string | null;
	steered?: number;
	rest_digest?: string | null;
	rest_event_id?: string | null;
	rest_payload?: string | null;
	parent_id?: string | null;
	finish?: string | null;
	error?: string | null;
	created_at: number;
	updated_at: number;
	/** Result boundary, independent of later message or tool revisions. */
	completed_at?: number | null;
}

export interface MessagePartRow {
	id: string;
	message_id: string;
	type: string;
	text: string;
	tool_name: string | null;
	call_id: string | null;
	input: string | null;
	result: string | null;
	metadata: string | null;
	status: string | null;
	sort_order: number;
	created_at: number;
	updated_at: number;
	version: PartVersion;
	surfacing_ordinal?: number | null;
	surfacing_probabilities?: string | null;
	surfacing_set_version?: number | null;
	surfacing_model?: string | null;
	surfacing_mark?: string | null;
	/** Set by the read query from `message_part_read_state`. */
	surfacing_read?: boolean;
	rest_payload?: string | null;
	/** Set when stored or read as a preview: the whole output's UTF-8 size. */
	result_bytes?: number | null;
	/** A tool call's start and end (82tn.45); it is open while it has no end. */
	started_at?: number | null;
	ended_at?: number | null;
	/** A tool's latest progress (5dwwx.4), written only by the tool projector. */
	last_progress_at?: number | null;
	/** A Task row's latest progress anywhere below it (5dwwx.32.4), by the tool projector. */
	family_progress_at?: number | null;
	/** Set by the read query: the JSON of the newest step below a Task row. */
	latest_step?: string | null;
	/** 'run' when its Run ended it, not its own completion (82tn.45). */
	ended_by?: string | null;
	/** 1 when the tool runs in the background (ADR-0017), written only by the tool projector. */
	background?: number | null;
}

export interface MessageWithParts extends MessageRow {
	parts: MessagePartRow[];
	/** Codex presentation provenance from an admitted run or the original event channel. */
	providerDriver?: "codex";
	turnCost?: number;
	turnTiming?: HistoryMessage["turnTiming"];
	modelExecution?: {
		requestedModel?: string;
		expectedModel?: string;
		actualModel: string;
		effort?: string;
		contextWindow?: string;
	};
}

export interface TurnModelExecutionRow {
	requested_model: string | null;
	expected_model: string | null;
	actual_model: string;
	effort: string | null;
	context_window: string | null;
}
