// All types used across Svelte stores and components.
// Single source of truth — import from here, not from vanilla modules.

// These types are shared between server and frontend. Re-exported so
// frontend code can import everything from "./types.js".
// Types also used locally in this file are imported separately.

import type { AttachmentSource } from "../contracts/attachment-ref.js";
import type { SurfacingMark } from "../contracts/category-set.js";
import type { ProjectSetupState } from "../contracts/project-setup.js";
import type { ToolFileChange } from "../contracts/stored-event.js";
import type {
	InputCut,
	ToolPresentation,
	Utf8Bytes,
} from "../contracts/tool-wire.js";

export type { DraftListItem } from "../contracts/ws-rpc.js";

import type {
	AskUserQuestion,
	FileEntry,
	HistoryMessage,
	ModelExecution,
	ModelInfo,
	PermissionId,
	ProviderInfo,
	ProviderPermissionUpdate,
	SessionInfo,
	ToolEndedBy,
} from "../shared-types.js";

export type {
	AgentInfo,
	AgentProviderScope,
	AskUserQuestion,
	BrowserMessage,
	CommandInfo,
	ContextWindowOption,
	DaemonSessionCursor,
	FileEntry,
	HistoryMessage,
	HistoryMessagePart,
	InstanceStatus,
	ModelExecution,
	ModelInfo,
	OpenCodeInstance,
	PartType,
	PermissionId,
	ProjectInfo,
	ProviderInfo,
	ProviderPermissionUpdate,
	ProviderPermissionUpdateDestination,
	PtyInfo,
	PtyStatus,
	RequestId,
	SessionAttention,
	SessionInfo,
	SessionPermissionMode,
	TodoItem,
	TodoStatus,
	ToolEndedBy,
	ToolName,
	ToolStatus,
	UsageInfo,
} from "../shared-types.js";

/**
 * A value the server owns, seen from the outside: read-only all the way down.
 *
 * The stores keep the server's rows and hand them out through getters. Marking
 * the getter read-only stops `state.x = …` but not `state.rows[0].title = …`,
 * which edits the shared copy every other component is reading. Wrap the read
 * type in this and the whole shape — rows, their fields, nested lists — is
 * closed to callers, while the `apply*` functions keep writing plain values.
 */
export type Immutable<T> = T extends (...args: never[]) => unknown
	? T
	: T extends ReadonlyMap<infer K, infer V>
		? ReadonlyMap<K, Immutable<V>>
		: T extends ReadonlySet<infer E>
			? ReadonlySet<Immutable<E>>
			: T extends ReadonlyArray<infer E>
				? ReadonlyArray<Immutable<E>>
				: T extends object
					? { readonly [K in keyof T]: Immutable<T[K]> }
					: T;

/** Cost breakdown for a model (derived from shared ModelInfo). */
export type ModelCost = NonNullable<ModelInfo["cost"]>;

// File Browser Types (frontend extensions)

/** FileEntry with recursive children — for tree views that embed child nodes. */
export interface FileTreeEntry extends FileEntry {
	children?: FileTreeEntry[];
}

export type ChatMessage = (
	| UserMessage
	| AssistantMessage
	| ThinkingMessage
	| ToolMessage
	| ResultMessage
	| SystemMessage
) & {
	/** Canonical turn identity, separate from the rendered part's uuid. */
	turnId?: string | undefined;
	/** Persisted message ordering, independent of each activity's display time. */
	messageOrder?: { ordinal?: number; createdAt: number; id: string };
};

export interface UserMessage {
	type: "user";
	uuid: string;
	messageId?: string;
	/** The browser send it was placed for; its local copy's uuid. */
	inputId?: string;
	text: string;
	attachments?: {
		id: string;
		mime: string;
		name: string;
		source: AttachmentSource;
		size?: number;
	}[];
	/** Unix-ms timestamp from the source HistoryMessage. Used for timestamp-based fork splitting. */
	createdAt?: number;
	modelExecution?: ModelExecution;
	/** Read mid-turn: it joined a turn that was already running. */
	steered?: boolean;
	turnTiming?: HistoryMessage["turnTiming"];
}

export interface AssistantMessage {
	type: "assistant";
	uuid: string;
	rawText: string;
	html: string;
	finalized: boolean;
	messageId?: string;
	partId?: string;
	surfacingOrdinal?: number;
	surfacingProbabilities?: Record<string, number> | null;
	surfacingSetVersion?: number;
	surfacingModel?: string;
	surfacingMark?: SurfacingMark | null;
	surfacingRead?: boolean;
	needsRender?: boolean;
	/** Unix-ms timestamp from the source HistoryMessage. Used for timestamp-based fork splitting. */
	createdAt?: number;
	/** Unix-ms stamp for when this part finished. Bounds the last activity step,
	 *  which has no following step to end it. */
	endedAt?: number;
}

export interface ThinkingMessage {
	type: "thinking";
	uuid: string;
	text: string;
	duration?: number;
	done: boolean;
	messageId?: string;
	/** Unix-ms timestamp from the source HistoryMessage. Used for timestamp-based fork splitting. */
	createdAt?: number;
	/** Unix-ms stamp for when this part finished. Bounds the last activity step,
	 *  which has no following step to end it. */
	endedAt?: number;
}

export interface ToolPreview {
	readonly inputCuts?: readonly InputCut[];
	readonly resultBytes?: Utf8Bytes;
	readonly fileChangesBytes?: Utf8Bytes;
}

export interface ToolMessage {
	type: "tool";
	uuid: string;
	id: string;
	name: string;
	/** Tool input parameters — stored for tools that need rich rendering (e.g. task/subagent). */
	input?: unknown;
	/** The server's row: running exactly while it has no end time, else its
	 *  outcome, or `ended` when something else ended it first. */
	status: "running" | "completed" | "error" | "stopped" | "ended";
	/** What ended the tool other than its own outcome. */
	endedBy?: ToolEndedBy;
	/** The tool runs in the background (ADR-0017). */
	background?: true;
	fileChanges?: readonly ToolFileChange[];
	presentation?: ToolPresentation;
	result?: string;
	/** Set while `input` or `result` is a preview: each cut field's full size.
	 *  Expanding the tool loads the rest. */
	preview?: ToolPreview;
	/** Tool part metadata — carries sessionId for Task/subagent tools. */
	metadata?: Record<string, unknown>;
	messageId?: string;
	/** Unix-ms timestamp from the source HistoryMessage. Used for timestamp-based fork splitting. */
	createdAt?: number;
	/** Unix-ms stamp for when this part finished. Bounds the last activity step,
	 *  which has no following step to end it. */
	endedAt?: number;
	/** The server's latest progress for a running tool, absent before any. */
	progressAt?: number;
	/** A running subagent's newest step anywhere in its family, from the server. */
	latestStep?: ToolMessage;
}

export interface ResultMessage {
	type: "result";
	uuid: string;
	cost?: number;
	duration?: number;
	inputTokens?: number;
	outputTokens?: number;
	cacheRead?: number;
	cacheWrite?: number;
	contextTokens?: number;
	context_window?: number;
	messageId?: string;
	/** Unix-ms timestamp from the source HistoryMessage. Used for timestamp-based fork splitting. */
	createdAt?: number;
}

export type SystemMessageVariant = "info" | "error";

export interface SystemMessage {
	type: "system";
	uuid: string;
	text: string;
	variant?: SystemMessageVariant;
	errorCode?: string;
	statusCode?: number;
	details?: Record<string, unknown>;
	/** Post-compaction context size, present on persisted compaction dividers.
	 *  Lets restoreContextFromMessages recover the reduced context-% bar on
	 *  reload when no real turn has run since the compaction. */
	postTokens?: number;
	/** Set when this notice reports a context compaction. A completed one leaves
	 *  the notices and becomes a boundary inside the turn's activity log. */
	compaction?: "started" | "completed" | "failed";
	/** Set on the transient notice of a provider retry the shell row carries. */
	retry?: true;
	preTokens?: number;
	createdAt?: number;
	/** Canonical worktree setup state and its merged process output. */
	setup?: ProjectSetupState;
	setupOutput?: string;
	/** When a finished setup script ended. */
	completedAt?: number;
	/** The Run Input Conduit sent with these words. Only a notice that is one has it. */
	inputId?: string | undefined;
}

// Session Types (frontend-only)

export interface DateGroups {
	today: Immutable<SessionInfo>[];
	yesterday: Immutable<SessionInfo>[];
	older: Immutable<SessionInfo>[];
}
/** The sidebar's sections. Coarser than the server's six attention tiers: a
 *  failure and a pending approval both mean "a human is needed", and one
 *  heading for that reads faster than three. */
export interface AttentionGroups {
	pinned: SessionInfo[];
	settled: SessionInfo[];
	snoozed: SessionInfo[];
	needsYou: SessionInfo[];
	running: SessionInfo[];
	doneUnread: SessionInfo[];
	idle: SessionInfo[];
}

export interface TabEntry {
	ptyId: string;
	title: string;
	exited: boolean;
}

// Discovery Types (frontend-only)

export interface ProviderGroup {
	provider: ProviderInfo;
	models: ModelInfo[];
}

export interface BreadcrumbSegment {
	label: string;
	path: string;
}

export interface PermissionRequest {
	requestId: PermissionId;
	sessionId: string;
	toolName: string;
	toolInput?: Record<string, unknown>;
	toolUseId?: string;
	always?: string[]; // Suggested patterns for "always" scope
	permissionSuggestions?: ProviderPermissionUpdate[];
	permissionTitle?: string;
	permissionDisplayName?: string;
	permissionDescription?: string;
	permissionReason?: string;
}

export interface QuestionRequest {
	toolId: string;
	/** Which session owns this question. */
	sessionId: string;
	/** The tool-use callID (toolu_ ID) that triggered this question.
	 *  Matches the ToolMessage.id in the chat timeline, allowing the frontend
	 *  to reliably link a pending question to its ToolItem. */
	toolUseId?: string;
	/** Provider that owns this question, when known. */
	providerId?: string;
	/** Async questions remain answerable while the agent keeps working. */
	delivery?: "async";
	questions: AskUserQuestion[];
}

// HistoryMessage and HistoryMessagePart are re-exported from shared-types.ts above.

export interface Turn {
	user?: HistoryMessage;
	assistant?: HistoryMessage;
}

/** `pinned` explains an action a pin blocks ("Unpin to snooze"). */
export type ToastVariant =
	| "default"
	| "success"
	| "warn"
	| "error"
	| "pinned"
	| "attention";

/**
 * One button in a toast's action row. `primary` is the filled call to action,
 * `secondary` a ghost beside it, and `dismiss` a ghost pushed to the far right
 * ("Later"). Every action closes its toast once it has run, so a dismiss needs
 * no `run` of its own.
 */
export type ToastAction =
	| { kind: "primary" | "secondary"; label: string; run: () => void }
	| { kind: "dismiss"; label: string; run?: () => void };

/** What `showToast` takes: a titled card. */
export interface ToastCard {
	title: string;
	/** Connection-bound content expires with its source. */
	signal?: AbortSignal | undefined;
	/** One line of secondary text under the title. */
	body?: string;
	/** A term inside `body` to emphasise; its first occurrence is highlighted. */
	emphasis?: string;
	actions?: readonly ToastAction[];
	variant?: ToastVariant;
	duration?: number;
}

export interface Toast {
	id: string;
	title: string;
	body?: string;
	emphasis?: string;
	actions: readonly ToastAction[];
	variant: ToastVariant;
	duration: number;
}

export type BannerVariant =
	| "update"
	| "onboarding"
	| "skip-permissions"
	| "error"
	| "warning"
	| "info";

export interface BannerConfig {
	id: string;
	variant: BannerVariant;
	icon: string;
	text: string;
	/** One line for the collapsed phone header when `text` runs long. */
	summary?: string;
	dismissible: boolean;
	link?: string;
	action?: { label: string; run: () => void };
}

export type PanelId = "usage-panel" | "status-panel" | "context-panel";

export interface UsageData {
	cost?: number;
	inputTokens?: number;
	outputTokens?: number;
	cacheRead?: number;
	cacheWrite?: number;
	turns?: number;
}

export interface StatusData {
	pid?: number;
	uptime?: number;
	memory?: number;
	activeSessions?: number;
	processingSessions?: number;
	clients?: number;
	terminals?: number;
}

export interface ContextData {
	usedTokens?: number;
	windowSize?: number;
	maxOutput?: number;
	model?: string;
	cost?: number;
	turns?: number;
}

export interface NotifSettings {
	push: boolean;
	browser: boolean;
	sound: boolean;
}

// Todo Types (frontend-only)

export interface TodoProgress {
	completed: number;
	total: number;
	percentage: number;
}

export interface DiffOp {
	type: "add" | "remove" | "equal";
	line: string;
	oldLineNo?: number;
	newLineNo?: number;
}

export interface SplitRow {
	type: "add" | "remove" | "equal" | "change";
	oldLineNo: number | null;
	oldLine: string | null;
	newLineNo: number | null;
	newLine: string | null;
}

// ProjectInfo is re-exported from shared-types.ts above.

export interface PlanApproval {
	onApprove: () => void;
	onReject: () => void;
}

export type ConnectionStatus =
	| "connected"
	| "connecting"
	| "processing"
	| "error"
	| "disconnected"
	| "";
