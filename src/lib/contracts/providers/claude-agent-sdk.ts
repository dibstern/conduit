import type {
	Options as ClaudeSDKOptions,
	SDKActiveGoalMessage,
	SDKAPIRetryMessage,
	SDKAssistantMessage,
	SDKAuthStatusMessage,
	SDKBackgroundTasksChangedMessage,
	SDKCommandsChangedMessage,
	SDKCompactBoundaryMessage,
	SDKControlInitializeResponse,
	SDKControlRequestProgressMessage,
	SDKConversationResetMessage,
	SDKElicitationCompleteMessage,
	SDKFilesPersistedEvent,
	SDKHookProgressMessage,
	SDKHookResponseMessage,
	SDKHookStartedMessage,
	SDKInformationalMessage,
	SDKLocalCommandOutputMessage,
	SDKMemoryRecallMessage,
	SDKMessage,
	SDKMirrorErrorMessage,
	SDKModelRefusalFallbackMessage,
	SDKModelRefusalNoFallbackMessage,
	SDKNotificationMessage,
	SDKPartialAssistantMessage,
	SDKPermissionDeniedMessage,
	SDKPluginInstallMessage,
	SDKPromptSuggestionMessage,
	SDKRateLimitEvent,
	SDKResultError,
	SDKResultMessage,
	SDKResultSuccess,
	SDKSessionStateChangedMessage,
	SDKSessionWritesLostMessage,
	SDKStatusMessage,
	SDKSystemMessage,
	SDKTaskNotificationMessage,
	SDKTaskProgressMessage,
	SDKTaskStartedMessage,
	SDKTaskUpdatedMessage,
	SDKThinkingTokensMessage,
	SDKToolProgressMessage,
	SDKToolUseSummaryMessage,
	SDKUserMessage,
	SDKUserMessageReplay,
	SDKWorkerShuttingDownMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { Effect, Schema } from "effect";

type AssertExtends<_A extends B, B> = true;
type OptionalKeys<T> = {
	[K in keyof T]-?: undefined extends T[K] ? K : never;
}[keyof T];
type RequiredKeys<T> = Exclude<keyof T, OptionalKeys<T>>;
type NormalizeSchemaType<T> =
	T extends ReadonlyArray<infer Item>
		? Array<NormalizeSchemaType<Item>>
		: T extends object
			? {
					-readonly [K in RequiredKeys<T>]: NormalizeSchemaType<T[K]>;
				} & {
					-readonly [K in OptionalKeys<T>]?: NormalizeSchemaType<
						Exclude<T[K], undefined>
					>;
				}
			: T;

export const ClaudeOpaqueBetaMessageSchema = Schema.Unknown;
export const ClaudeOpaqueDynamicToolInputSchema = Schema.Unknown;
export const ClaudeOpaqueStructuredOutputSchema = Schema.Unknown;
export const ClaudeOpaqueToolResultSchema = Schema.Unknown;

type ClaudeSDKReadStreamContentBlock =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "thinking"; readonly thinking: string }
	| {
			readonly type: "tool_use" | "server_tool_use" | "mcp_tool_use";
			readonly id: string;
			readonly name: string;
			readonly input: unknown;
	  }
	| {
			readonly type:
				| "redacted_thinking"
				| "web_search_tool_result"
				| "web_fetch_tool_result"
				| "advisor_tool_result"
				| "code_execution_tool_result"
				| "bash_code_execution_tool_result"
				| "text_editor_code_execution_tool_result"
				| "tool_search_tool_result"
				| "mcp_tool_result"
				| "mcp_tool_listing"
				| "container_upload"
				| "compaction"
				| "fallback";
	  };

type ClaudeSDKReadStreamDelta =
	| { readonly type: "text_delta"; readonly text: string }
	| { readonly type: "thinking_delta"; readonly thinking: string }
	| { readonly type: "input_json_delta"; readonly partial_json: string }
	| {
			readonly type: "citations_delta" | "signature_delta" | "compaction_delta";
	  };

type ClaudeSDKReadStreamEvent =
	| {
			readonly type: "message_start";
			readonly message: { readonly id: string };
	  }
	| {
			readonly type: "content_block_start";
			readonly index: number;
			readonly content_block: ClaudeSDKReadStreamContentBlock;
	  }
	| {
			readonly type: "content_block_delta";
			readonly index: number;
			readonly delta: ClaudeSDKReadStreamDelta;
	  }
	| { readonly type: "content_block_stop"; readonly index: number }
	| { readonly type: "message_delta" | "message_stop" | "ping" };

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isClaudeSDKReadStreamContentBlock(
	value: unknown,
): value is ClaudeSDKReadStreamContentBlock {
	if (!isUnknownRecord(value)) return false;
	switch (value["type"]) {
		case "text":
			return typeof value["text"] === "string";
		case "thinking":
			return typeof value["thinking"] === "string";
		case "tool_use":
		case "server_tool_use":
		case "mcp_tool_use":
			return (
				typeof value["id"] === "string" &&
				typeof value["name"] === "string" &&
				"input" in value
			);
		case "redacted_thinking":
		case "web_search_tool_result":
		case "web_fetch_tool_result":
		case "advisor_tool_result":
		case "code_execution_tool_result":
		case "bash_code_execution_tool_result":
		case "text_editor_code_execution_tool_result":
		case "tool_search_tool_result":
		case "mcp_tool_result":
		case "mcp_tool_listing":
		case "container_upload":
		case "compaction":
		case "fallback":
			return true;
		default:
			return false;
	}
}

function isClaudeSDKReadStreamDelta(
	value: unknown,
): value is ClaudeSDKReadStreamDelta {
	if (!isUnknownRecord(value)) return false;
	switch (value["type"]) {
		case "text_delta":
			return typeof value["text"] === "string";
		case "thinking_delta":
			return typeof value["thinking"] === "string";
		case "input_json_delta":
			return typeof value["partial_json"] === "string";
		case "citations_delta":
		case "signature_delta":
		case "compaction_delta":
			return true;
		default:
			return false;
	}
}

function isClaudeSDKReadStreamEvent(
	value: unknown,
): value is ClaudeSDKReadStreamEvent {
	if (!isUnknownRecord(value)) return false;
	switch (value["type"]) {
		case "message_start":
			return (
				isUnknownRecord(value["message"]) &&
				typeof value["message"]["id"] === "string"
			);
		case "content_block_start":
			return (
				typeof value["index"] === "number" &&
				isClaudeSDKReadStreamContentBlock(value["content_block"])
			);
		case "content_block_delta":
			return (
				typeof value["index"] === "number" &&
				isClaudeSDKReadStreamDelta(value["delta"])
			);
		case "content_block_stop":
			return typeof value["index"] === "number";
		case "message_delta":
		case "message_stop":
		// SSE keepalive passed through by the SDK; carries no content.
		case "ping":
			return true;
		default:
			return false;
	}
}

// Stream event fields read by the translator are strict. Fields the translator
// ignores remain provider-owned and pass through unchanged.
export const ClaudeOpaqueRawStreamEventSchema = Schema.Unknown.pipe(
	Schema.refine(isClaudeSDKReadStreamEvent),
);

export const ClaudeSDKPermissionModeSchema = Schema.Literals([
	"default",
	"acceptEdits",
	"bypassPermissions",
	"plan",
	"dontAsk",
	"auto",
]);
export type ClaudeSDKPermissionMode = typeof ClaudeSDKPermissionModeSchema.Type;

export const ClaudeSDKAssistantMessageErrorSchema = Schema.Literals([
	"authentication_failed",
	"oauth_org_not_allowed",
	"account_on_hold",
	"verification_required",
	"billing_error",
	"rate_limit",
	"overloaded",
	"invalid_request",
	"model_not_found",
	"server_error",
	"unknown",
	"max_output_tokens",
	"cloud_credential_error",
]);

export const ClaudeSDKStatusSchema = Schema.NullOr(
	Schema.Literals(["compacting", "requesting"]),
);

export const ClaudeSDKResultSubtypeSchema = Schema.Literals([
	"success",
	"error_during_execution",
	"error_max_turns",
	"error_max_budget_usd",
	"error_max_structured_output_retries",
]);

export const ClaudeSDKSystemSubtypeSchema = Schema.Literals([
	"api_retry",
	"background_tasks_changed",
	"commands_changed",
	"compact_boundary",
	"control_request_progress",
	"elicitation_complete",
	"files_persisted",
	"hook_progress",
	"hook_response",
	"hook_started",
	"informational",
	"init",
	"local_command_output",
	"memory_recall",
	"mirror_error",
	"model_refusal_fallback",
	"model_refusal_no_fallback",
	"notification",
	"plugin_install",
	"permission_denied",
	"session_state_changed",
	"session_title_changed",
	"session_writes_lost",
	"status",
	"task_notification",
	"task_progress",
	"task_started",
	"task_updated",
	"thinking_tokens",
	"worker_shutting_down",
]);

export const CLAUDE_SDK_MESSAGE_VARIANTS = [
	"assistant",
	"user",
	"user_replay",
	"result_success",
	"result_error",
	"system_init",
	"stream_event",
	"system_compact_boundary",
	"system_status",
	"system_api_retry",
	"system_control_request_progress",
	"system_model_refusal_fallback",
	"system_model_refusal_no_fallback",
	"system_local_command_output",
	"system_hook_started",
	"system_hook_progress",
	"system_hook_response",
	"system_plugin_install",
	"tool_progress",
	"auth_status",
	"system_task_notification",
	"system_task_started",
	"system_task_updated",
	"system_task_progress",
	"system_background_tasks_changed",
	"system_thinking_tokens",
	"system_session_state_changed",
	"system_session_title_changed",
	"system_session_writes_lost",
	"system_worker_shutting_down",
	"system_commands_changed",
	"system_notification",
	"system_files_persisted",
	"tool_use_summary",
	"system_memory_recall",
	"rate_limit_event",
	"system_elicitation_complete",
	"system_permission_denied",
	"prompt_suggestion",
	"system_mirror_error",
	"system_informational",
	"conversation_reset",
] as const;

// No installed SDKMessage variants are omitted. Variants Conduit currently
// ignores are still decoded as strict envelopes with opaque nested payloads.
export const CLAUDE_SDK_OMITTED_MESSAGE_VARIANTS = [] as const;

// Conduit does not inspect provider message origins. Keep the nested payload
// opaque so new SDK-owned origin kinds do not fail-close the stream.
export const ClaudeSDKMessageOriginSchema = Schema.Unknown;

export const ClaudeSDKUserMessageSchema = Schema.Struct({
	type: Schema.Literal("user"),
	message: Schema.StructWithRest(
		Schema.Struct({
			role: Schema.Literal("user"),
			content: Schema.Unknown.pipe(
				Schema.withDecodingDefaultTypeKey(Effect.succeed(undefined)),
			),
		}),
		[Schema.Record(Schema.String, Schema.Unknown)],
	),
	parent_tool_use_id: Schema.NullOr(Schema.String),
	isSynthetic: Schema.optional(Schema.Boolean),
	tool_use_result: Schema.optional(ClaudeOpaqueToolResultSchema),
	priority: Schema.optional(Schema.Literals(["now", "next", "later"])),
	origin: Schema.optional(ClaudeSDKMessageOriginSchema),
	shouldQuery: Schema.optional(Schema.Boolean),
	timestamp: Schema.optional(Schema.String),
	uuid: Schema.optional(Schema.String),
	session_id: Schema.optional(Schema.String),
	isReplay: Schema.optional(Schema.Literal(true)),
	file_attachments: Schema.optional(Schema.Array(Schema.Unknown)),
});

export type ClaudeSDKUserMessage = Schema.Schema.Type<
	typeof ClaudeSDKUserMessageSchema
>;

const ClaudeSDKInboundUserMessageSchema = Schema.Struct({
	...ClaudeSDKUserMessageSchema.fields,
	message: ClaudeOpaqueBetaMessageSchema.pipe(
		Schema.withDecodingDefaultTypeKey(Effect.succeed(undefined)),
	),
});

type ClaudeSDKInboundUserMessage = Schema.Schema.Type<
	typeof ClaudeSDKInboundUserMessageSchema
>;

type _ClaudeSdkUserMessageFitsInboundSchema = AssertExtends<
	SDKUserMessage,
	ClaudeSDKInboundUserMessage
>;
type _ClaudeSdkUserReplayMessageFitsInboundSchema = AssertExtends<
	SDKUserMessageReplay,
	ClaudeSDKInboundUserMessage
>;

const ClaudeUuidSessionFields = {
	uuid: Schema.String,
	session_id: Schema.String,
};

const ClaudeSystemFields = {
	type: Schema.Literal("system"),
	...ClaudeUuidSessionFields,
};

export const ClaudeSDKAssistantMessageSchema = Schema.Struct({
	type: Schema.Literal("assistant"),
	message: ClaudeOpaqueBetaMessageSchema.pipe(
		Schema.withDecodingDefaultTypeKey(Effect.succeed(undefined)),
	),
	parent_tool_use_id: Schema.NullOr(Schema.String),
	error: Schema.optional(ClaudeSDKAssistantMessageErrorSchema),
	/** The CLI marks a local command's synthetic reply; the SDK types omit it. */
	local_command_run: Schema.optional(
		Schema.Struct({ command: Schema.String, args: Schema.String }),
	),
	...ClaudeUuidSessionFields,
});

export type ClaudeSDKAssistantMessage = Schema.Schema.Type<
	typeof ClaudeSDKAssistantMessageSchema
>;

type _ClaudeSdkAssistantMessageFitsSchema = AssertExtends<
	SDKAssistantMessage,
	ClaudeSDKAssistantMessage
>;

const ClaudeSDKUsageSchema = Schema.StructWithRest(
	Schema.Struct({
		input_tokens: Schema.Number,
		output_tokens: Schema.Number,
		cache_creation_input_tokens: Schema.Number,
		cache_read_input_tokens: Schema.Number,
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);

const ClaudeSDKPermissionDenialSchema = Schema.Struct({
	tool_name: Schema.String,
	tool_use_id: Schema.String,
	tool_input: Schema.Record(Schema.String, ClaudeOpaqueDynamicToolInputSchema),
});

const ClaudeSDKResultBaseFields = {
	type: Schema.Literal("result"),
	duration_ms: Schema.Number,
	duration_api_ms: Schema.Number,
	is_error: Schema.Boolean,
	num_turns: Schema.Number,
	stop_reason: Schema.NullOr(Schema.String),
	total_cost_usd: Schema.Number,
	usage: ClaudeSDKUsageSchema,
	modelUsage: Schema.Record(Schema.String, Schema.Unknown),
	permission_denials: Schema.Array(ClaudeSDKPermissionDenialSchema),
	terminal_reason: Schema.optional(Schema.String),
	fast_mode_state: Schema.optional(Schema.Literals(["off", "cooldown", "on"])),
	origin: Schema.optional(ClaudeSDKMessageOriginSchema),
	// The input ids (sent as each user message's `uuid`) this result answers.
	user_message_uuid: Schema.optional(Schema.String),
	user_message_uuids: Schema.optional(Schema.Array(Schema.String)),
	...ClaudeUuidSessionFields,
};

export const ClaudeSDKResultSuccessSchema = Schema.Struct({
	...ClaudeSDKResultBaseFields,
	subtype: Schema.Literal("success"),
	api_error_status: Schema.optional(Schema.NullOr(Schema.Number)),
	result: Schema.String,
	structured_output: Schema.optional(ClaudeOpaqueStructuredOutputSchema),
	deferred_tool_use: Schema.optional(
		Schema.Struct({
			id: Schema.String,
			name: Schema.String,
			input: Schema.Record(Schema.String, ClaudeOpaqueDynamicToolInputSchema),
		}),
	),
});

export const ClaudeSDKResultErrorSchema = Schema.Struct({
	...ClaudeSDKResultBaseFields,
	subtype: Schema.Literals([
		"error_during_execution",
		"error_max_turns",
		"error_max_budget_usd",
		"error_max_structured_output_retries",
	]),
	errors: Schema.Array(Schema.String),
});

export const ClaudeSDKResultMessageSchema = Schema.Union([
	ClaudeSDKResultSuccessSchema,
	ClaudeSDKResultErrorSchema,
]);

export type ClaudeSDKResultMessage = Schema.Schema.Type<
	typeof ClaudeSDKResultMessageSchema
>;

type _ClaudeSdkResultSuccessFitsSchema = AssertExtends<
	SDKResultSuccess,
	Schema.Schema.Type<typeof ClaudeSDKResultSuccessSchema>
>;
type _ClaudeSdkResultErrorFitsSchema = AssertExtends<
	SDKResultError,
	Schema.Schema.Type<typeof ClaudeSDKResultErrorSchema>
>;
type _ClaudeSdkResultMessageFitsSchema = AssertExtends<
	SDKResultMessage,
	ClaudeSDKResultMessage
>;

export const ClaudeSDKPartialAssistantMessageSchema = Schema.Struct({
	type: Schema.Literal("stream_event"),
	event: ClaudeOpaqueRawStreamEventSchema,
	parent_tool_use_id: Schema.NullOr(Schema.String),
	ttft_ms: Schema.optional(Schema.Number),
	...ClaudeUuidSessionFields,
});

type _ClaudeSdkPartialAssistantMessageFitsSchema = AssertExtends<
	SDKPartialAssistantMessage,
	Schema.Schema.Type<typeof ClaudeSDKPartialAssistantMessageSchema>
>;

export const ClaudeSDKAPIRetryMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("api_retry"),
	attempt: Schema.Number,
	max_retries: Schema.Number,
	retry_delay_ms: Schema.Number,
	error_status: Schema.NullOr(Schema.Number),
	error: ClaudeSDKAssistantMessageErrorSchema,
});

export const ClaudeSDKCompactBoundaryMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("compact_boundary"),
	compact_metadata: Schema.Unknown.pipe(
		Schema.withDecodingDefaultTypeKey(Effect.succeed(undefined)),
	),
});

export const ClaudeSDKControlRequestProgressMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("control_request_progress"),
	request_id: Schema.String,
	status: Schema.Literals(["started", "api_retry"]),
	attempt: Schema.optional(Schema.Number),
	max_retries: Schema.optional(Schema.Number),
	retry_delay_ms: Schema.optional(Schema.Number),
	error_status: Schema.optional(Schema.NullOr(Schema.Number)),
});

export const ClaudeSDKModelRefusalFallbackMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("model_refusal_fallback"),
	trigger: Schema.Literal("refusal"),
	direction: Schema.Literals(["retry", "revert", "sticky"]),
	original_model: Schema.String,
	fallback_model: Schema.String,
	request_id: Schema.NullOr(Schema.String),
	api_refusal_category: Schema.optional(Schema.NullOr(Schema.String)),
	api_refusal_explanation: Schema.optional(Schema.NullOr(Schema.String)),
	retracted_message_uuids: Schema.optional(Schema.Array(Schema.String)),
	refused_user_message_uuid: Schema.optional(Schema.NullOr(Schema.String)),
	content: Schema.String,
});

export const ClaudeSDKModelRefusalNoFallbackMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("model_refusal_no_fallback"),
	original_model: Schema.String,
	request_id: Schema.NullOr(Schema.String),
	api_refusal_category: Schema.optional(Schema.NullOr(Schema.String)),
	api_refusal_explanation: Schema.optional(Schema.NullOr(Schema.String)),
	refused_user_message_uuid: Schema.optional(Schema.NullOr(Schema.String)),
	content: Schema.String,
});

export const ClaudeSDKElicitationCompleteMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("elicitation_complete"),
	mcp_server_name: Schema.String,
	elicitation_id: Schema.String,
});

export const ClaudeSDKFilesPersistedEventSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("files_persisted"),
	files: Schema.Array(Schema.Unknown),
	failed: Schema.Array(Schema.Unknown),
	processed_at: Schema.String,
});

export const ClaudeSDKHookProgressMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("hook_progress"),
	hook_id: Schema.String,
	hook_name: Schema.String,
	hook_event: Schema.String,
	stdout: Schema.String,
	stderr: Schema.String,
	output: Schema.String,
});

export const ClaudeSDKHookResponseMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("hook_response"),
	hook_id: Schema.String,
	hook_name: Schema.String,
	hook_event: Schema.String,
	output: Schema.String,
	stdout: Schema.String,
	stderr: Schema.String,
	exit_code: Schema.optional(Schema.Number),
	outcome: Schema.Literals(["success", "error", "cancelled"]),
});

export const ClaudeSDKHookStartedMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("hook_started"),
	hook_id: Schema.String,
	hook_name: Schema.String,
	hook_event: Schema.String,
});

export const ClaudeSDKLocalCommandOutputMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("local_command_output"),
	content: Schema.String,
});

export const ClaudeSDKMemoryRecallMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("memory_recall"),
	mode: Schema.Literals(["select", "synthesize"]),
	memories: Schema.Array(Schema.Unknown),
});

export const ClaudeSDKMirrorErrorMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("mirror_error"),
	error: Schema.String,
	key: Schema.Struct({
		projectKey: Schema.String,
		sessionId: Schema.String,
		subpath: Schema.optional(Schema.String),
	}),
});

export const ClaudeSDKNotificationMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("notification"),
	key: Schema.String,
	text: Schema.String,
	priority: Schema.Literals(["low", "medium", "high", "immediate"]),
	color: Schema.optional(Schema.String),
	timeout_ms: Schema.optional(Schema.Number),
});

export const ClaudeSDKPluginInstallMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("plugin_install"),
	status: Schema.Literals(["started", "installed", "failed", "completed"]),
	name: Schema.optional(Schema.String),
	error: Schema.optional(Schema.String),
});

export const ClaudeSDKSessionStateChangedMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("session_state_changed"),
	state: Schema.Literals(["idle", "running", "requires_action"]),
});

// The CLI emits this for a session with a custom title (such as a fork named at
// creation), but the installed SDK does not declare it, so there is no SDK type
// to assert against. Conduit owns session titles and ignores it.
export const ClaudeSDKSessionTitleChangedMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("session_title_changed"),
	title: Schema.String,
});

// Conduit's event store keeps the conversation, so a lost CLI transcript needs
// no handling. The SDK says more error codes may be added: keep them open.
export const ClaudeSDKSessionWritesLostMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("session_writes_lost"),
	error_code: Schema.String,
	lost: Schema.Array(Schema.String),
	transcript_session_ids: Schema.optional(Schema.Array(Schema.String)),
});

export const ClaudeSDKBackgroundTasksChangedMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("background_tasks_changed"),
	tasks: Schema.Array(Schema.Unknown),
});

export const ClaudeSDKThinkingTokensMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("thinking_tokens"),
	estimated_tokens: Schema.Number,
	estimated_tokens_delta: Schema.Number,
});

export const ClaudeSDKWorkerShuttingDownMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("worker_shutting_down"),
	reason: Schema.String,
});

export const ClaudeSDKCommandsChangedMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("commands_changed"),
	commands: Schema.Array(Schema.Unknown),
});

export const ClaudeSDKPermissionDeniedMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("permission_denied"),
	tool_name: Schema.String,
	tool_use_id: Schema.String,
	agent_id: Schema.optional(Schema.String),
	decision_reason_type: Schema.optional(Schema.String),
	decision_reason: Schema.optional(Schema.String),
	message: Schema.String,
});

export const ClaudeSDKInformationalMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("informational"),
	content: Schema.String,
	level: Schema.Literals(["info", "notice", "suggestion", "warning"]),
	tool_use_id: Schema.optional(Schema.String),
	prevent_continuation: Schema.optional(Schema.Boolean),
});

export const ClaudeSDKStatusMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("status"),
	status: ClaudeSDKStatusSchema,
	permissionMode: Schema.optional(ClaudeSDKPermissionModeSchema),
	compact_result: Schema.optional(Schema.Literals(["success", "failed"])),
	compact_error: Schema.optional(Schema.String),
});

export const ClaudeSDKSystemMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("init"),
	agents: Schema.optional(Schema.Array(Schema.String)),
	apiKeySource: Schema.String,
	betas: Schema.optional(Schema.Array(Schema.String)),
	claude_code_version: Schema.String,
	cwd: Schema.String,
	tools: Schema.Array(Schema.String),
	mcp_servers: Schema.Array(Schema.Unknown),
	model: Schema.String,
	permissionMode: ClaudeSDKPermissionModeSchema,
	slash_commands: Schema.Array(Schema.String),
	output_style: Schema.String,
	skills: Schema.Array(Schema.String),
	plugins: Schema.Array(Schema.Unknown),
	fast_mode_state: Schema.optional(Schema.Literals(["off", "cooldown", "on"])),
});

export const ClaudeSDKTaskNotificationMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("task_notification"),
	task_id: Schema.String,
	/** One run of the task (8.3): equal on every frame of that run; a resumed task gets a new one. */
	run_id: Schema.optional(Schema.String),
	tool_use_id: Schema.optional(Schema.String),
	status: Schema.Literals(["completed", "failed", "stopped"]),
	/** Set only when a resumed process closed a task it could not see the end of. */
	reason: Schema.optional(
		Schema.Literals(["worker_restart", "unfinished_at_resume"]),
	),
	output_file: Schema.String,
	summary: Schema.String,
	usage: Schema.optional(
		Schema.StructWithRest(
			Schema.Struct({
				total_tokens: Schema.Number,
				tool_uses: Schema.Number,
				duration_ms: Schema.Number,
			}),
			[Schema.Record(Schema.String, Schema.Unknown)],
		),
	),
	skip_transcript: Schema.optional(Schema.Boolean),
});

export const ClaudeSDKTaskProgressMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("task_progress"),
	task_id: Schema.String,
	tool_use_id: Schema.optional(Schema.String),
	description: Schema.String,
	subagent_type: Schema.optional(Schema.String),
	usage: Schema.StructWithRest(
		Schema.Struct({
			total_tokens: Schema.Number,
			tool_uses: Schema.Number,
			duration_ms: Schema.Number,
		}),
		[Schema.Record(Schema.String, Schema.Unknown)],
	),
	last_tool_name: Schema.optional(Schema.String),
	summary: Schema.optional(Schema.String),
});

export const ClaudeSDKTaskStartedMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("task_started"),
	task_id: Schema.String,
	run_id: Schema.optional(Schema.String),
	tool_use_id: Schema.optional(Schema.String),
	description: Schema.String,
	subagent_type: Schema.optional(Schema.String),
	parent_task_id: Schema.optional(Schema.String),
	ambient: Schema.optional(Schema.Boolean),
	task_type: Schema.optional(Schema.String),
	workflow_name: Schema.optional(Schema.String),
	prompt: Schema.optional(Schema.String),
	skip_transcript: Schema.optional(Schema.Boolean),
	is_backgrounded: Schema.optional(Schema.Boolean),
});

export const ClaudeSDKTaskUpdatedMessageSchema = Schema.Struct({
	...ClaudeSystemFields,
	subtype: Schema.Literal("task_updated"),
	task_id: Schema.String,
	run_id: Schema.optional(Schema.String),
	patch: Schema.Struct({
		status: Schema.optional(
			Schema.Literals([
				"pending",
				"running",
				"completed",
				"failed",
				"killed",
				"paused",
			]),
		),
		description: Schema.optional(Schema.String),
		end_time: Schema.optional(Schema.Number),
		total_paused_ms: Schema.optional(Schema.Number),
		error: Schema.optional(Schema.String),
		is_backgrounded: Schema.optional(Schema.Boolean),
	}),
});

export const ClaudeSDKSystemLikeMessageSchema = Schema.Union([
	ClaudeSDKAPIRetryMessageSchema,
	ClaudeSDKBackgroundTasksChangedMessageSchema,
	ClaudeSDKCommandsChangedMessageSchema,
	ClaudeSDKCompactBoundaryMessageSchema,
	ClaudeSDKControlRequestProgressMessageSchema,
	ClaudeSDKElicitationCompleteMessageSchema,
	ClaudeSDKFilesPersistedEventSchema,
	ClaudeSDKHookProgressMessageSchema,
	ClaudeSDKHookResponseMessageSchema,
	ClaudeSDKHookStartedMessageSchema,
	ClaudeSDKInformationalMessageSchema,
	ClaudeSDKLocalCommandOutputMessageSchema,
	ClaudeSDKMemoryRecallMessageSchema,
	ClaudeSDKMirrorErrorMessageSchema,
	ClaudeSDKModelRefusalFallbackMessageSchema,
	ClaudeSDKModelRefusalNoFallbackMessageSchema,
	ClaudeSDKNotificationMessageSchema,
	ClaudeSDKPluginInstallMessageSchema,
	ClaudeSDKPermissionDeniedMessageSchema,
	ClaudeSDKSessionStateChangedMessageSchema,
	ClaudeSDKSessionTitleChangedMessageSchema,
	ClaudeSDKSessionWritesLostMessageSchema,
	ClaudeSDKStatusMessageSchema,
	ClaudeSDKSystemMessageSchema,
	ClaudeSDKTaskNotificationMessageSchema,
	ClaudeSDKTaskProgressMessageSchema,
	ClaudeSDKTaskStartedMessageSchema,
	ClaudeSDKTaskUpdatedMessageSchema,
	ClaudeSDKThinkingTokensMessageSchema,
	ClaudeSDKWorkerShuttingDownMessageSchema,
]);

export const ClaudeSDKToolProgressMessageSchema = Schema.Struct({
	type: Schema.Literal("tool_progress"),
	tool_use_id: Schema.String,
	tool_name: Schema.String,
	parent_tool_use_id: Schema.NullOr(Schema.String),
	elapsed_time_seconds: Schema.Number,
	task_id: Schema.optional(Schema.String),
	...ClaudeUuidSessionFields,
});

export const ClaudeSDKAuthStatusMessageSchema = Schema.Struct({
	type: Schema.Literal("auth_status"),
	isAuthenticating: Schema.Boolean,
	output: Schema.Array(Schema.String),
	error: Schema.optional(Schema.String),
	...ClaudeUuidSessionFields,
});

export const ClaudeSDKToolUseSummaryMessageSchema = Schema.Struct({
	type: Schema.Literal("tool_use_summary"),
	summary: Schema.String,
	preceding_tool_use_ids: Schema.Array(Schema.String),
	...ClaudeUuidSessionFields,
});

export const ClaudeSDKRateLimitEventSchema = Schema.Struct({
	type: Schema.Literal("rate_limit_event"),
	rate_limit_info: Schema.Unknown.pipe(
		Schema.withDecodingDefaultTypeKey(Effect.succeed(undefined)),
	),
	...ClaudeUuidSessionFields,
});

export const ClaudeSDKPromptSuggestionMessageSchema = Schema.Struct({
	type: Schema.Literal("prompt_suggestion"),
	suggestion: Schema.String,
	...ClaudeUuidSessionFields,
});

export const ClaudeSDKConversationResetMessageSchema = Schema.Struct({
	type: Schema.Literal("conversation_reset"),
	new_conversation_id: Schema.String,
	...ClaudeUuidSessionFields,
});

export const ClaudeSDKActiveGoalMessageSchema = Schema.Struct({
	type: Schema.Literal("active_goal"),
	value: Schema.NullOr(
		Schema.Struct({
			condition: Schema.String,
			iterations: Schema.Number,
			set_at: Schema.Number,
			tokens_at_start: Schema.Number,
			last_reason: Schema.optional(Schema.String),
			judge_model: Schema.optional(Schema.String),
		}),
	),
	...ClaudeUuidSessionFields,
});

/**
 * Per-input lifecycle the CLI emits for every uuid-stamped user message
 * (`msg_lifecycle_v1`). The installed SDK's types do not declare it yet.
 */
export const ClaudeSDKCommandLifecycleMessageSchema = Schema.Struct({
	type: Schema.Literal("command_lifecycle"),
	command_uuid: Schema.String,
	state: Schema.Literals(["queued", "started", "cancelled", "completed"]),
	...ClaudeUuidSessionFields,
});

export type ClaudeSDKCommandLifecycleMessage = Schema.Schema.Type<
	typeof ClaudeSDKCommandLifecycleMessageSchema
>;

export const ClaudeSDKMessageSchema = Schema.Union([
	ClaudeSDKActiveGoalMessageSchema,
	ClaudeSDKCommandLifecycleMessageSchema,
	ClaudeSDKAssistantMessageSchema,
	ClaudeSDKInboundUserMessageSchema,
	ClaudeSDKResultMessageSchema,
	ClaudeSDKSystemLikeMessageSchema,
	ClaudeSDKPartialAssistantMessageSchema,
	ClaudeSDKToolProgressMessageSchema,
	ClaudeSDKAuthStatusMessageSchema,
	ClaudeSDKToolUseSummaryMessageSchema,
	ClaudeSDKRateLimitEventSchema,
	ClaudeSDKPromptSuggestionMessageSchema,
	ClaudeSDKConversationResetMessageSchema,
]);

export type ClaudeSDKMessage = Schema.Schema.Type<
	typeof ClaudeSDKMessageSchema
>;

// Message shapes stay provider-envelope conformance only: nested provider
// payloads remain opaque, and Conduit normalizes the SDK's UUID template type
// to a runtime-validated string. Fully normalized options are checked in both
// directions below.
type _ClaudeSdkMessageFitsSchema = AssertExtends<SDKMessage, ClaudeSDKMessage>;
type _ClaudeSdkActiveGoalFitsSchema = AssertExtends<
	SDKActiveGoalMessage,
	Schema.Schema.Type<typeof ClaudeSDKActiveGoalMessageSchema>
>;
type _ClaudeSdkApiRetryFitsSchema = AssertExtends<
	SDKAPIRetryMessage,
	Schema.Schema.Type<typeof ClaudeSDKAPIRetryMessageSchema>
>;
type _ClaudeSdkCompactBoundaryFitsSchema = AssertExtends<
	SDKCompactBoundaryMessage,
	Schema.Schema.Type<typeof ClaudeSDKCompactBoundaryMessageSchema>
>;
type _ClaudeSdkControlRequestProgressFitsSchema = AssertExtends<
	SDKControlRequestProgressMessage,
	Schema.Schema.Type<typeof ClaudeSDKControlRequestProgressMessageSchema>
>;
type _ClaudeSdkModelRefusalFallbackFitsSchema = AssertExtends<
	SDKModelRefusalFallbackMessage,
	Schema.Schema.Type<typeof ClaudeSDKModelRefusalFallbackMessageSchema>
>;
type _ClaudeSdkModelRefusalNoFallbackFitsSchema = AssertExtends<
	SDKModelRefusalNoFallbackMessage,
	Schema.Schema.Type<typeof ClaudeSDKModelRefusalNoFallbackMessageSchema>
>;
type _ClaudeSdkElicitationCompleteFitsSchema = AssertExtends<
	SDKElicitationCompleteMessage,
	Schema.Schema.Type<typeof ClaudeSDKElicitationCompleteMessageSchema>
>;
type _ClaudeSdkFilesPersistedFitsSchema = AssertExtends<
	SDKFilesPersistedEvent,
	Schema.Schema.Type<typeof ClaudeSDKFilesPersistedEventSchema>
>;
type _ClaudeSdkHookProgressFitsSchema = AssertExtends<
	SDKHookProgressMessage,
	Schema.Schema.Type<typeof ClaudeSDKHookProgressMessageSchema>
>;
type _ClaudeSdkHookResponseFitsSchema = AssertExtends<
	SDKHookResponseMessage,
	Schema.Schema.Type<typeof ClaudeSDKHookResponseMessageSchema>
>;
type _ClaudeSdkHookStartedFitsSchema = AssertExtends<
	SDKHookStartedMessage,
	Schema.Schema.Type<typeof ClaudeSDKHookStartedMessageSchema>
>;
type _ClaudeSdkLocalCommandOutputFitsSchema = AssertExtends<
	SDKLocalCommandOutputMessage,
	Schema.Schema.Type<typeof ClaudeSDKLocalCommandOutputMessageSchema>
>;
type _ClaudeSdkMemoryRecallFitsSchema = AssertExtends<
	SDKMemoryRecallMessage,
	Schema.Schema.Type<typeof ClaudeSDKMemoryRecallMessageSchema>
>;
type _ClaudeSdkMirrorErrorFitsSchema = AssertExtends<
	SDKMirrorErrorMessage,
	Schema.Schema.Type<typeof ClaudeSDKMirrorErrorMessageSchema>
>;
type _ClaudeSdkNotificationFitsSchema = AssertExtends<
	SDKNotificationMessage,
	Schema.Schema.Type<typeof ClaudeSDKNotificationMessageSchema>
>;
type _ClaudeSdkPluginInstallFitsSchema = AssertExtends<
	SDKPluginInstallMessage,
	Schema.Schema.Type<typeof ClaudeSDKPluginInstallMessageSchema>
>;
type _ClaudeSdkSessionStateChangedFitsSchema = AssertExtends<
	SDKSessionStateChangedMessage,
	Schema.Schema.Type<typeof ClaudeSDKSessionStateChangedMessageSchema>
>;
type _ClaudeSdkSessionWritesLostFitsSchema = AssertExtends<
	SDKSessionWritesLostMessage,
	Schema.Schema.Type<typeof ClaudeSDKSessionWritesLostMessageSchema>
>;
type _ClaudeSdkBackgroundTasksChangedFitsSchema = AssertExtends<
	SDKBackgroundTasksChangedMessage,
	Schema.Schema.Type<typeof ClaudeSDKBackgroundTasksChangedMessageSchema>
>;
type _ClaudeSdkThinkingTokensFitsSchema = AssertExtends<
	SDKThinkingTokensMessage,
	Schema.Schema.Type<typeof ClaudeSDKThinkingTokensMessageSchema>
>;
type _ClaudeSdkWorkerShuttingDownFitsSchema = AssertExtends<
	SDKWorkerShuttingDownMessage,
	Schema.Schema.Type<typeof ClaudeSDKWorkerShuttingDownMessageSchema>
>;
type _ClaudeSdkCommandsChangedFitsSchema = AssertExtends<
	SDKCommandsChangedMessage,
	Schema.Schema.Type<typeof ClaudeSDKCommandsChangedMessageSchema>
>;
type _ClaudeSdkPermissionDeniedFitsSchema = AssertExtends<
	SDKPermissionDeniedMessage,
	Schema.Schema.Type<typeof ClaudeSDKPermissionDeniedMessageSchema>
>;
type _ClaudeSdkInformationalFitsSchema = AssertExtends<
	SDKInformationalMessage,
	Schema.Schema.Type<typeof ClaudeSDKInformationalMessageSchema>
>;
type _ClaudeSdkStatusFitsSchema = AssertExtends<
	SDKStatusMessage,
	Schema.Schema.Type<typeof ClaudeSDKStatusMessageSchema>
>;
type _ClaudeSdkSystemFitsSchema = AssertExtends<
	SDKSystemMessage,
	Schema.Schema.Type<typeof ClaudeSDKSystemMessageSchema>
>;
type _ClaudeSdkTaskNotificationFitsSchema = AssertExtends<
	SDKTaskNotificationMessage,
	Schema.Schema.Type<typeof ClaudeSDKTaskNotificationMessageSchema>
>;
type _ClaudeSdkTaskProgressFitsSchema = AssertExtends<
	SDKTaskProgressMessage,
	Schema.Schema.Type<typeof ClaudeSDKTaskProgressMessageSchema>
>;
type _ClaudeSdkTaskStartedFitsSchema = AssertExtends<
	SDKTaskStartedMessage,
	Schema.Schema.Type<typeof ClaudeSDKTaskStartedMessageSchema>
>;
type _ClaudeSdkTaskUpdatedFitsSchema = AssertExtends<
	SDKTaskUpdatedMessage,
	Schema.Schema.Type<typeof ClaudeSDKTaskUpdatedMessageSchema>
>;
type _ClaudeSdkToolProgressFitsSchema = AssertExtends<
	SDKToolProgressMessage,
	Schema.Schema.Type<typeof ClaudeSDKToolProgressMessageSchema>
>;
type _ClaudeSdkAuthStatusFitsSchema = AssertExtends<
	SDKAuthStatusMessage,
	Schema.Schema.Type<typeof ClaudeSDKAuthStatusMessageSchema>
>;
type _ClaudeSdkToolUseSummaryFitsSchema = AssertExtends<
	SDKToolUseSummaryMessage,
	Schema.Schema.Type<typeof ClaudeSDKToolUseSummaryMessageSchema>
>;
type _ClaudeSdkRateLimitFitsSchema = AssertExtends<
	SDKRateLimitEvent,
	Schema.Schema.Type<typeof ClaudeSDKRateLimitEventSchema>
>;
type _ClaudeSdkPromptSuggestionFitsSchema = AssertExtends<
	SDKPromptSuggestionMessage,
	Schema.Schema.Type<typeof ClaudeSDKPromptSuggestionMessageSchema>
>;
type _ClaudeSdkConversationResetFitsSchema = AssertExtends<
	SDKConversationResetMessage,
	Schema.Schema.Type<typeof ClaudeSDKConversationResetMessageSchema>
>;

export const ClaudeSDKOptionsJsonShapeSchema = Schema.Struct({
	cwd: Schema.optional(Schema.String),
	model: Schema.optional(Schema.String),
	resume: Schema.optional(Schema.String),
	agent: Schema.optional(Schema.String),
	persistSession: Schema.optional(Schema.Boolean),
	maxTurns: Schema.optional(Schema.Number),
	includePartialMessages: Schema.optional(Schema.Boolean),
	forwardSubagentText: Schema.optional(Schema.Boolean),
	settings: Schema.optional(
		Schema.Union([
			Schema.String,
			Schema.StructWithRest(
				Schema.Struct({
					showThinkingSummaries: Schema.optional(Schema.Boolean),
				}),
				[Schema.Record(Schema.String, Schema.Unknown)],
			),
		]),
	),
	settingSources: Schema.optional(
		Schema.Array(Schema.Literals(["user", "project", "local"])),
	),
	permissionMode: Schema.optional(ClaudeSDKPermissionModeSchema),
	allowedTools: Schema.optional(Schema.Array(Schema.String)),
	disallowedTools: Schema.optional(Schema.Array(Schema.String)),
	allowDangerouslySkipPermissions: Schema.optional(Schema.Boolean),
	env: Schema.optional(
		Schema.Record(
			Schema.String,
			Schema.Union([Schema.String, Schema.Undefined]),
		),
	),
	effort: Schema.optional(
		Schema.Literals(["low", "medium", "high", "xhigh", "max"]),
	),
});

export type ClaudeSDKOptionsJsonShape = Schema.Schema.Type<
	typeof ClaudeSDKOptionsJsonShapeSchema
>;

type _ClaudeSdkOptionsOwnedFieldsFitSchema = AssertExtends<
	Pick<
		ClaudeSDKOptions,
		| "cwd"
		| "model"
		| "resume"
		| "agent"
		| "persistSession"
		| "maxTurns"
		| "includePartialMessages"
		| "forwardSubagentText"
		| "settings"
		| "settingSources"
		| "permissionMode"
		| "allowedTools"
		| "disallowedTools"
		| "allowDangerouslySkipPermissions"
		| "env"
		| "effort"
	>,
	ClaudeSDKOptionsJsonShape
>;
type _ClaudeOptionsSchemaFitsSdkOwnedFields = AssertExtends<
	NormalizeSchemaType<ClaudeSDKOptionsJsonShape>,
	Pick<
		ClaudeSDKOptions,
		| "cwd"
		| "model"
		| "resume"
		| "agent"
		| "persistSession"
		| "maxTurns"
		| "includePartialMessages"
		| "forwardSubagentText"
		| "settings"
		| "settingSources"
		| "permissionMode"
		| "allowedTools"
		| "disallowedTools"
		| "allowDangerouslySkipPermissions"
		| "env"
		| "effort"
	>
>;

// Capability-probe initialization result (decode-with-warn boundary)
// The capabilities probe consumes query.initializationResult() to build the
// model/command/agent catalogs. Unlike the streaming message boundary this is
// best-effort — an empty catalog is survivable and must NOT fail-close the
// probe — so this schema exists so the probe can decode-with-warn: validate the
// fields it reads and log drift (a renamed or absent commands/agents/models/
// account) instead of silently yielding empty catalogs. Only consumed fields
// are modeled; excess provider-owned fields are ignored on decode.
export const ClaudeSDKInitializationResultSubsetSchema = Schema.Struct({
	models: Schema.Array(
		Schema.Struct({
			value: Schema.String,
			displayName: Schema.String,
			resolvedModel: Schema.optional(Schema.String),
			supportedEffortLevels: Schema.optional(Schema.Array(Schema.String)),
		}),
	),
	commands: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			description: Schema.optional(Schema.String),
			argumentHint: Schema.optional(Schema.String),
		}),
	),
	agents: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			description: Schema.optional(Schema.String),
			model: Schema.optional(Schema.String),
		}),
	),
	account: Schema.Struct({
		subscriptionType: Schema.optional(Schema.String),
	}),
});

// Keep the runtime subset honest against the installed SDK: the SDK's
// initialization response must satisfy the shape the probe decodes.
type _ClaudeSdkInitializationResultSubsetFitsSdk = AssertExtends<
	SDKControlInitializeResponse,
	NormalizeSchemaType<
		Schema.Schema.Type<typeof ClaudeSDKInitializationResultSubsetSchema>
	>
>;

const decodeClaudeSDKMessageEnvelope = Schema.decodeUnknownSync(
	ClaudeSDKMessageSchema,
);
const decodeClaudeSDKUserMessageEnvelope = Schema.decodeUnknownSync(
	ClaudeSDKUserMessageSchema,
);
const decodeClaudeSDKOptionsJsonShapeEnvelope = Schema.decodeUnknownSync(
	ClaudeSDKOptionsJsonShapeSchema,
);

export function decodeClaudeSDKMessage(
	raw: unknown,
): SDKMessage | SDKActiveGoalMessage | ClaudeSDKCommandLifecycleMessage {
	// The schema validates the SDK envelope fields Conduit consumes while
	// intentionally leaving nested provider-owned payloads opaque.
	return decodeClaudeSDKMessageEnvelope(raw) as
		| SDKMessage
		| SDKActiveGoalMessage
		| ClaudeSDKCommandLifecycleMessage;
}

export function decodeClaudeSDKUserMessage(raw: unknown): SDKUserMessage {
	decodeClaudeSDKUserMessageEnvelope(raw);
	return raw as SDKUserMessage;
}

export function decodeClaudeSDKOptionsJsonShape(
	options: unknown,
): ClaudeSDKOptions {
	decodeClaudeSDKOptionsJsonShapeEnvelope(options);
	return options as ClaudeSDKOptions;
}
