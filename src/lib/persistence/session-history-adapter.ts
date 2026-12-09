// src/lib/persistence/session-history-adapter.ts
// Converts SQLite MessageWithParts[] → HistoryMessage[] for transcript consumers.
// Pure conversion with no I/O.

import { Option, Schema } from "effect";
import { AttachmentSourceSchema } from "../contracts/attachment-ref.js";
import { ToolRefs } from "../contracts/browser.js";
import { SurfacingMarkSchema } from "../contracts/category-set.js";
import { PageId, PreviewId } from "../contracts/page.js";
import { ProjectSetupStateSchema } from "../contracts/project-setup.js";
import { TextSurfacedPayloadSchema } from "../contracts/stored-event.js";
import {
	type MessageVersion,
	type PartVersion,
	ToolPresentationSchema,
	Utf8Bytes,
} from "../contracts/tool-wire.js";
import type { SessionDetailItemSchema } from "../contracts/ws-rpc.js";
import { isSameModelIdentity } from "../provider/claude/claude-api-model-id.js";
import type {
	HistoryMessage,
	HistoryMessagePart,
	ToolStatus,
} from "../shared-types.js";
import type { MessagePartRow, MessageWithParts } from "./read-model-types.js";
import { projectTool, toolFileChanges } from "./tool-wire-projection.js";

function snapshotRowToHistory(
	row: MessageWithParts,
): HistoryMessage | undefined {
	if (!row.rest_payload) return undefined;
	const parsed: unknown = JSON.parse(row.rest_payload);
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		!("id" in parsed) ||
		typeof parsed.id !== "string" ||
		!("role" in parsed) ||
		(parsed.role !== "user" && parsed.role !== "assistant") ||
		!("parts" in parsed) ||
		!Array.isArray(parsed.parts)
	)
		return undefined;
	const projectedParts = new Map(row.parts.map((part) => [part.id, part]));
	const parts: HistoryMessagePart[] = parsed.parts.map((part: unknown) => {
		if (
			typeof part !== "object" ||
			part === null ||
			!("id" in part) ||
			typeof part.id !== "string" ||
			!("type" in part) ||
			typeof part.type !== "string"
		) {
			throw new TypeError(`Invalid snapshot part for ${row.id}`);
		}
		const state =
			"state" in part && typeof part.state === "object" && part.state !== null
				? part.state
				: undefined;
		const metadata =
			state && "metadata" in state && typeof state.metadata === "object"
				? browserMetadata(
						state.metadata ?? undefined,
						!("output" in state && state.output != null) &&
							!(
								"status" in state &&
								(state.status === "completed" || state.status === "error")
							),
						row.providerDriver,
					)
				: undefined;
		const projected = projectedParts.get(part.id);
		// The RPC wire rejects an own undefined property, so drop the provider's
		// metadata and add back only the filtered metadata when there is one.
		const {
			metadata: _providerMetadata,
			fileChanges: _fileChanges,
			fileChangesBytes: _fileChangesBytes,
			...providerState
		} = {
			...state,
			metadata,
			fileChanges:
				state && "fileChanges" in state ? state.fileChanges : undefined,
			fileChangesBytes:
				state && "fileChangesBytes" in state
					? state.fileChangesBytes
					: undefined,
		};
		return {
			...part,
			id: part.id,
			type: part.type as HistoryMessagePart["type"],
			...(projected && partSurfacing(projected)),
			...(state === undefined
				? {}
				: {
						state: {
							...providerState,
							...toolPresentation(
								state && "metadata" in state ? state.metadata : undefined,
							),
							...(projected?.ended_by === "run"
								? { outcome: "endedByRun" as const }
								: "status" in state && state.status === "error"
									? { outcome: "failed" as const }
									: "status" in state && state.status === "completed"
										? { outcome: "succeeded" as const }
										: {}),
							...(metadata === undefined ? {} : { metadata }),
							...projectTool({
								fileChanges: toolFileChanges(
									"status" in state ? state.status : undefined,
									"input" in state ? state.input : undefined,
									"fileChanges" in state ? state.fileChanges : undefined,
								),
								name:
									"tool" in part && typeof part.tool === "string"
										? part.tool
										: undefined,
								input:
									"input" in state && state.input !== undefined
										? JSON.stringify(state.input)
										: undefined,
								output:
									"output" in state && typeof state.output === "string"
										? state.output
										: undefined,
							}),
						},
					}),
		};
	});
	// The snapshot owns provider parts; canonical outcomes live alongside it.
	parts.push(
		...row.parts
			.filter((part) => part.type === "compaction" && part.rest_payload == null)
			.map((part) => partRowToHistoryPart(part, row.providerDriver)),
	);
	return {
		...parsed,
		id: parsed.id,
		role: parsed.role,
		...(row.turn_id == null ? {} : { turnId: row.turn_id }),
		parts,
		...(row.context_tokens != null
			? { contextTokens: row.context_tokens }
			: {}),
		...(row.is_backfilled === 1 ? { isBackfilled: true } : {}),
		...(row.turnCost !== undefined ? { turnCost: row.turnCost } : {}),
		...(row.input_id ? { inputId: row.input_id } : {}),
		...(row.steered === 1 ? { steered: true } : {}),
		...(row.role === "user" && row.turnTiming
			? { turnTiming: row.turnTiming }
			: {}),
	};
}

export interface HistoryResult {
	messages: HistoryMessage[];
	hasMore: boolean;
	total?: number;
}

/** Stored tool statuses as the browser knows them. The projector stores a tool
 *  that has only been announced as "started": not yet running, so pending. */
const TOOL_STATUSES = new Map<string, ToolStatus>([
	["started", "pending"],
	["pending", "pending"],
	["running", "running"],
	["completed", "completed"],
	["error", "error"],
]);

/** The tool metadata the browser reads: live output, a subagent's session,
 *  a settled status, and a launching row's task, outcome, step, times and usage.
 *  Everything else stays on the server — an OpenCode edit's metadata alone
 *  holds the whole file twice over. */
const BROWSER_METADATA_KEYS = new Set([
	"status",
	"childSessionId",
	"subagentResult",
	"sessionId",
	"providerTaskId",
	// The SDK task_type (e.g. local_bash), under its historical key.
	"subagentType",
	"backgrounded",
	"outcome",
	"currentStep",
	"activeToolName",
	"lastToolName",
	"taskStartedAt",
	"endTime",
	"pausedAt",
	"pausedMs",
	"taskDurationMs",
	"taskTotalTokens",
	"totalTokens",
	"taskToolUses",
	"toolUses",
]);

const CURSOR_PRESENTATION_KEYS = new Set([
	"cursorToolType",
	"progress",
	"truncated",
	"movedToBackground",
	"exitCode",
	"plan",
	"computerUse",
	"media",
]);

function browserMetadata(
	metadata: object | undefined,
	inFlight: boolean,
	providerDriver?: "codex",
): Record<string, unknown> | undefined {
	if (metadata === undefined) return undefined;
	const cursor =
		"cursorToolType" in metadata && typeof metadata.cursorToolType === "string";
	const kept = Object.fromEntries(
		Object.entries(metadata).filter(
			([key, value]) =>
				(BROWSER_METADATA_KEYS.has(key) ||
					(cursor && CURSOR_PRESENTATION_KEYS.has(key)) ||
					(inFlight &&
						(cursor ||
							providerDriver === "codex" ||
							("codexItemType" in metadata &&
								typeof metadata.codexItemType === "string")) &&
						key === "output" &&
						typeof value === "string")) &&
				(typeof value === "string" ||
					typeof value === "number" ||
					typeof value === "boolean" ||
					["plan", "computerUse", "media"].includes(key)),
		),
	);
	const withRefs = { ...kept, ...metadataRefs(metadata) };
	return Object.keys(withRefs).length > 0 ? withRefs : undefined;
}

const isToolRefs = Schema.is(ToolRefs);
const isPageId = Schema.is(PageId);
const isPreviewId = Schema.is(PreviewId);

/**
 * A part's refs. Rows projected before refs, and OpenCode snapshots taken
 * before them, hold html_render's page id or html_preview's preview id under
 * its own key instead.
 */
function metadataRefs(metadata: {
	readonly refs?: unknown;
	readonly pageId?: unknown;
	readonly previewId?: unknown;
}): { readonly refs?: ToolRefs } {
	if (isToolRefs(metadata.refs)) return { refs: metadata.refs };
	if (isPageId(metadata.pageId))
		return { refs: { _tag: "page", pageId: metadata.pageId } };
	if (isPreviewId(metadata.previewId))
		return { refs: { _tag: "preview", previewId: metadata.previewId } };
	return {};
}

function parseObjectJson(value: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(value);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function toolPresentation(metadata: unknown) {
	if (
		typeof metadata !== "object" ||
		metadata === null ||
		!("cursorToolType" in metadata)
	)
		return {};
	const presentation = Schema.decodeUnknownOption(ToolPresentationSchema)(
		metadata,
	);
	return Option.isSome(presentation)
		? { presentation: presentation.value }
		: {};
}

/** A stored tool result as shown: JSON strings decoded, anything else raw. */
export function toolOutputText(result: string): string {
	try {
		const output: unknown = JSON.parse(result);
		return typeof output === "string" ? output : result;
	} catch {
		return result;
	}
}

function partSurfacing(
	row: MessagePartRow,
): Pick<
	HistoryMessagePart,
	| "surfacingOrdinal"
	| "surfacingProbabilities"
	| "surfacingSetVersion"
	| "surfacingModel"
	| "surfacingMark"
	| "surfacingRead"
> {
	const mark =
		row.surfacing_mark == null
			? {}
			: {
					surfacingMark: Schema.decodeUnknownSync(
						Schema.fromJsonString(SurfacingMarkSchema),
					)(row.surfacing_mark),
				};
	if (row.surfacing_ordinal == null) return mark;
	return {
		...mark,
		surfacingRead: row.surfacing_read === true,
		surfacingOrdinal: row.surfacing_ordinal,
		surfacingProbabilities:
			row.surfacing_probabilities == null
				? null
				: Schema.decodeUnknownSync(
						TextSurfacedPayloadSchema.fields.probabilities,
					)(JSON.parse(row.surfacing_probabilities)),
		...(row.surfacing_set_version != null && {
			surfacingSetVersion: row.surfacing_set_version,
		}),
		...(row.surfacing_model != null && { surfacingModel: row.surfacing_model }),
	};
}

function partRowToHistoryPart(
	row: MessagePartRow,
	providerDriver?: "codex",
): HistoryMessagePart {
	if (row.type === "text" && row.metadata != null) {
		const metadata = parseObjectJson(row.metadata);
		if (metadata?.["notice"] === true)
			return {
				id: row.id,
				type: "notice",
				text: row.text,
				time: { start: row.created_at },
			};
		const value = metadata?.["setup"];
		if (value && typeof value === "object" && !Array.isArray(value)) {
			const setup = Schema.decodeUnknownOption(ProjectSetupStateSchema)(
				Object.fromEntries(
					Object.entries(value).filter(([, field]) => field !== null),
				),
			);
			if (Option.isSome(setup))
				return {
					id: row.id,
					type: "setup",
					text: row.text ?? "",
					setup: setup.value,
					// The finish is the part's last write: output stops before it.
					time: {
						start: row.created_at,
						...(setup.value.status !== "running" && { end: row.updated_at }),
					},
				};
		}
	}
	if (row.type === "compaction") {
		const metadata =
			row.metadata != null ? parseObjectJson(row.metadata) : undefined;
		return {
			id: row.id,
			type: "compaction",
			...(row.text ? { text: row.text } : {}),
			...(typeof metadata?.["preTokens"] === "number"
				? { preTokens: metadata["preTokens"] }
				: {}),
			...(typeof metadata?.["postTokens"] === "number"
				? { postTokens: metadata["postTokens"] }
				: {}),
			...(row.status === "failed" ? { failed: true } : {}),
		};
	}

	if (row.type === "error") {
		const metadata =
			row.metadata != null ? parseObjectJson(row.metadata) : undefined;
		return {
			id: row.id,
			type: "error",
			text: row.text,
			...(typeof metadata?.["code"] === "string"
				? { code: metadata["code"] }
				: {}),
			time: { start: row.created_at },
		};
	}

	if (row.type === "file") {
		const metadata =
			row.metadata != null ? parseObjectJson(row.metadata) : undefined;
		return {
			id: row.id,
			type: "file",
			...(typeof metadata?.["mime"] === "string"
				? { mime: metadata["mime"] }
				: {}),
			...(typeof metadata?.["filename"] === "string"
				? { filename: metadata["filename"] }
				: {}),
			...(Schema.is(AttachmentSourceSchema)(metadata?.["source"])
				? { source: metadata["source"] }
				: {}),
		};
	}

	let state: NonNullable<HistoryMessagePart["state"]> | undefined;
	if (
		row.status != null ||
		row.input != null ||
		row.result != null ||
		row.metadata != null
	) {
		const status =
			row.status == null ? undefined : TOOL_STATUSES.get(row.status);
		const storedMetadata =
			row.metadata == null ? undefined : parseObjectJson(row.metadata);
		const stateObj: NonNullable<HistoryMessagePart["state"]> = {
			...projectTool({
				name: row.tool_name,
				input: row.input,
				output: row.result == null ? undefined : toolOutputText(row.result),
				outputBytes: row.result_bytes,
				fileChanges: toolFileChanges(
					status,
					row.input == null ? undefined : parseObjectJson(row.input),
					storedMetadata?.["fileChanges"],
				),
			}),
		};
		if (status) stateObj["status"] = status;
		if (row.ended_by === "run") stateObj.outcome = "endedByRun";
		else if (status === "error") stateObj.outcome = "failed";
		else if (status === "completed") stateObj.outcome = "succeeded";
		Object.assign(stateObj, toolPresentation(storedMetadata));
		const metadata = browserMetadata(
			row.metadata == null ? undefined : parseObjectJson(row.metadata),
			row.result == null &&
				row.status !== "completed" &&
				row.status !== "error",
			providerDriver,
		);
		if (metadata) stateObj["metadata"] = metadata;
		if (stateObj.outcome === "failed") {
			stateObj["error"] = stateObj.output?.text ?? "Tool failed";
		}
		if (Object.keys(stateObj).length > 0) {
			state = stateObj;
		}
	}

	return {
		id: row.id,
		type: row.type as HistoryMessagePart["type"],
		...partSurfacing(row),
		// Per-part stamps, not the message's: a whole turn's tools share one
		// message row, so the message stamp would make every step 0ms long.
		time: { start: row.created_at, end: row.updated_at },
		...(row.text ? { text: row.text } : {}),
		...(row.tool_name != null ? { tool: row.tool_name } : {}),
		...(row.call_id != null ? { callID: row.call_id } : {}),
		...(state != null ? { state } : {}),
	};
}

/**
 * Convert message rows (with pre-loaded parts) from the SQLite projection
 * into the HistoryMessage format used by transcript consumers.
 *
 * Uses all ascending rows from the read model to detect exact `hasMore`, then
 * keeps the newest `pageSize` rows while preserving ascending display order.
 *
 * Tool parts go through the tool wire projection: long fields travel as
 * previews the browser expands through GetToolDetails.
 */
export function messageRowsToHistory(
	rows: MessageWithParts[],
	opts: { pageSize: number },
): HistoryResult {
	// The read query returns oldest-to-newest; keep the tail for REST parity.
	const hasMore = rows.length > opts.pageSize;
	const pageRows = hasMore ? rows.slice(rows.length - opts.pageSize) : rows;

	const messages: HistoryMessage[] = pageRows.map((row) => {
		const snapshot = snapshotRowToHistory(row);
		if (snapshot)
			return row.completed_at == null
				? { ...snapshot, ordinal: row.ordinal }
				: {
						...snapshot,
						ordinal: row.ordinal,
						time: {
							created: row.created_at,
							...snapshot.time,
							completed: row.completed_at,
						},
					};
		const parts = row.parts.map((part) =>
			partRowToHistoryPart(part, row.providerDriver),
		);

		return {
			id: row.id,
			ordinal: row.ordinal,
			role: row.role as "user" | "assistant",
			...(row.turn_id == null ? {} : { turnId: row.turn_id }),
			...(row.is_backfilled === 1 ? { isBackfilled: true } : {}),
			...(row.input_id ? { inputId: row.input_id } : {}),
			...(row.steered === 1 ? { steered: true } : {}),
			time: {
				created: row.created_at,
				completed: row.completed_at ?? row.updated_at,
			},
			...(row.text ? { text: row.text } : {}),
			parts,
			...(row.cost != null ? { cost: row.cost } : {}),
			...(row.context_tokens != null
				? { contextTokens: row.context_tokens }
				: {}),
			...(row.turnCost !== undefined ? { turnCost: row.turnCost } : {}),
			...(row.role === "user" && row.turnTiming
				? { turnTiming: row.turnTiming }
				: {}),
			...(row.role === "user" && row.modelExecution
				? {
						modelExecution: {
							...row.modelExecution,
							...(row.modelExecution.expectedModel === undefined
								? {}
								: {
										drifted: !isSameModelIdentity(
											row.modelExecution.actualModel,
											row.modelExecution.expectedModel,
										),
									}),
						},
					}
				: {}),
			...(row.tokens_in != null ||
			row.tokens_out != null ||
			row.context_window != null
				? {
						tokens: {
							...(row.tokens_in != null ? { input: row.tokens_in } : {}),
							...(row.tokens_out != null ? { output: row.tokens_out } : {}),
							...(row.context_window != null
								? { context_window: row.context_window }
								: {}),
							...(row.tokens_cache_read != null ||
							row.tokens_cache_write != null
								? {
										cache: {
											...(row.tokens_cache_read != null
												? { read: row.tokens_cache_read }
												: {}),
											...(row.tokens_cache_write != null
												? { write: row.tokens_cache_write }
												: {}),
										},
									}
								: {}),
						},
					}
				: {}),
		} as HistoryMessage;
	});

	return { messages, hasMore };
}

/** The most messages a detail page holds; rewind restores this visible page. */
export const PAGE_MESSAGES = 50;
/** The most a transcript page may weigh on the wire, as one encoded frame. */
export const PAGE_FRAME_BUDGET = Utf8Bytes.make(256 * 1024);

// What a frame holds besides its rows: the RPC wrapper and the page's
// sequence, cursor and paging flags.
export const FRAME_ENVELOPE_BYTES = 1_024;

type SessionDetailItem = typeof SessionDetailItemSchema.Type;

/** Each row at the version its own table carries: a part's is never its message's. */
export type DetailRow =
	| {
			readonly item: Extract<SessionDetailItem, { _tag: "message" }>;
			readonly version: MessageVersion;
	  }
	| {
			readonly item: Extract<SessionDetailItem, { _tag: "part" }>;
			readonly version: PartVersion;
	  };

/**
 * Split each projected message into its rows: a row for each part the read
 * returned, then a message row when `moved` says its own version is in the
 * window. The header comes last so a client that declines it (a message below
 * its held page) can drop the parts it has just queued along with it.
 * One group per message, so a page can keep or drop a message whole. The
 * adapter gets exactly these messages, so index `i` is still message `i`.
 */
export const messageRowGroups = (
	messages: MessageWithParts[],
	moved: (version: MessageVersion) => boolean,
	projectedMessages: readonly HistoryMessage[] = messageRowsToHistory(
		messages,
		{
			pageSize: messages.length,
		},
	).messages,
): DetailRow[][] =>
	projectedMessages.map((message, index): DetailRow[] => {
		const stored = messages[index];
		if (stored === undefined) return [];
		// The parts travel as rows; text is theirs, joined.
		const { parts = [], text: _text, ...header } = message;
		// A REST snapshot's parts come from its payload, stored under the same ids.
		const projected = new Map(parts.map((part) => [part.id, part]));
		return [
			...stored.parts.flatMap((row): DetailRow[] => {
				const part = projected.get(row.id);
				return part === undefined
					? []
					: [
							{
								item: {
									_tag: "part",
									messageId: stored.id,
									sortOrder: row.sort_order,
									part,
								},
								version: row.version,
							},
						];
			}),
			...(moved(stored.version)
				? [
						{
							item: { _tag: "message" as const, message: header },
							version: stored.version,
						},
					]
				: []),
		];
	});
