// src/lib/provider/claude/index.ts
/**
 * Claude Agent SDK provider instance module.
 *
 * Re-exports the public surface for the Claude provider instance.
 */

export type {
	ClaudeCapabilitiesService,
	ClaudeCapabilitiesServiceDeps,
} from "./claude-capabilities-service.js";
export {
	ClaudeCapabilitiesServiceLive,
	ClaudeCapabilitiesServiceTag,
	makeClaudeCapabilitiesService,
} from "./claude-capabilities-service.js";
export type { ClaudeEventTranslatorDeps } from "./claude-event-translator.js";
export { ClaudeEventTranslator } from "./claude-event-translator.js";
export type { ClaudePermissionBridgeDeps } from "./claude-permission-bridge.js";
export { ClaudePermissionBridge } from "./claude-permission-bridge.js";
export {
	ClaudePermissionService,
	type ClaudePermissionServiceDeps,
} from "./claude-permission-service.js";
export type { ClaudeProviderInstanceDeps } from "./claude-provider-instance.js";
export {
	ClaudeDriver,
	ClaudeProviderInstance,
} from "./claude-provider-instance.js";
export {
	ClaudeProviderRuntime,
	ClaudeProviderRuntimeLive,
	ClaudeProviderRuntimeTag,
	makeClaudeProviderRuntime,
} from "./claude-provider-runtime.js";
export type { ClaudeSubagentSdk } from "./claude-subagent-materializer.js";
export {
	claudeSubagentSessionId,
	defaultClaudeSubagentSdk,
} from "./claude-subagent-materializer.js";
export {
	EffectPromptQueue,
	makeEffectPromptQueue,
} from "./effect-prompt-queue.js";
export type {
	ApprovalResolver,
	CanUseTool,
	ClaudeResumeCursor,
	ClaudeSessionContext,
	Options,
	PermissionMode,
	PermissionResult,
	PromptQueueController,
	Query,
	QuestionResolver,
	SDKAssistantMessage,
	SDKMessage,
	SDKPartialAssistantMessage,
	SDKResultError,
	SDKResultMessage,
	SDKResultSuccess,
	SDKSystemMessage,
	SDKUserMessage,
	SessionMessage,
	ToolInFlight,
} from "./types.js";
