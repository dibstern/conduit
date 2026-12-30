import { createHash } from "node:crypto";
import { expect, type Page, type WebSocketRoute } from "@playwright/test";
import { Cause, Effect, Exit, Schema, Scope, Stream } from "effect";
import { RpcSchema } from "effect/rpc";
import {
	BROWSER_STREAM_FORMAT,
	BROWSER_STREAM_STALE,
	type BrowserStreamDown,
	BrowserTabId,
	encodeBrowserPicture,
	isBrowserPicture,
} from "../../../src/lib/contracts/browser.js";
import { DEFAULT_CATEGORY_SET } from "../../../src/lib/contracts/category-set.js";
import {
	DEFAULT_USAGE_LIMITS,
	type UsageReading,
} from "../../../src/lib/contracts/limit-recovery.js";
import { DEFAULT_MESSAGE_SURFACING_SETTINGS } from "../../../src/lib/contracts/message-surfacing.js";
import type { DraftReview } from "../../../src/lib/contracts/review-comment.js";
import type { RootMessage } from "../../../src/lib/contracts/root-tasks.js";
import { DEFAULT_TERMINAL_KEYS } from "../../../src/lib/contracts/terminal-keys.js";
import type {
	TextGenerationSetting,
	TextGenerationState,
} from "../../../src/lib/contracts/text-generation.js";
import type { Avatar } from "../../../src/lib/contracts/user-avatar.js";
import {
	DEFAULT_WORKTREE_CLEANUP,
	type ProjectWorktreeCleanup,
	type WorktreeCleanup,
} from "../../../src/lib/contracts/worktree.js";
import {
	type Alert,
	DraftAlreadySent,
	type DraftAttachment,
	DraftAttachmentMissing,
	DraftLaunchFailed,
	GetAgentsResponseSchema,
	GetCommandsResponseSchema,
	GetModelsResponseSchema,
	GetProjectsResponseSchema,
	type GetStatusResponse,
	type InputDraftEnvelope,
	InputDraftKeySchema,
	type PageToolsSettings,
	type ProjectSetting,
	type PublicDaemonSettings,
	SessionDetailItemSchema,
	type SessionDetailWindowRequest,
	SessionDetailWindowRequestSchema,
	WsRpcError,
} from "../../../src/lib/contracts/ws-rpc.js";
import { WsRpcGroup } from "../../../src/lib/frontend/transport/ws-rpc.js";
import { REVIEW_MIME } from "../../../src/lib/persistence/attachment-store.js";
import { isRecord } from "../../../src/lib/utils.js";
import { makeRpcStream, serveRpc } from "../../helpers/rpc-wire.js";
import type { StubTable } from "../../helpers/stub-ws-rpc.js";
import { defaultInstances } from "../fixtures/mockup-state.js";
import {
	mockDetailPage,
	mockDetailSnapshot,
	subscribeMockDetail,
} from "./detail-projection-mock.js";

interface EffectRpcRequest {
	readonly _tag: "Request";
	// Effect 4 clients number their requests; other clients may send strings.
	readonly id: string | number;
	readonly tag: string;
	readonly payload?: Record<string, unknown>;
}

type DraftKey = { readonly session: string } | { readonly draft: string };
const draftKeyId = (key: DraftKey): string =>
	"session" in key ? `session:${key.session}` : `draft:${key.draft}`;

export const MOCK_SERVER_STATUS: GetStatusResponse = {
	uptime: 273_600,
	version: "0.42.1",
	port: 2633,
	host: "0.0.0.0",
	clientCount: 2,
	projectCount: 0,
	sessionCount: 0,
	pinEnabled: false,
	tlsEnabled: false,
	keepAwake: false,
	keepAwakeCommand: null,
	logLevel: "info",
	supervised: true,
	projects: [],
};

/** Page tools on, with the bundled browser installed. */
export const MOCK_PAGE_TOOLS: PageToolsSettings = {
	bundled: { version: "142.0.7444.59", bytes: 120_000_000 },
	browser: {
		state: "ready",
		version: "142.0.7444.59",
		executable:
			"/Users/me/.config/conduit/page-browser/142.0.7444.59/chrome-headless-shell",
	},
};

export const MOCK_DAEMON_SETTINGS: PublicDaemonSettings = {
	pageTools: true,
	browserTools: true,
	sessionTools: false,
	pageBrowserPath: null,
	pinEnabled: false,
	avatar: { kind: "initial" },
	autoSettleAfterDays: 3,
	autoArchiveAfterDays: 30,
	autoDeleteArchivedAfterDays: 30,
	worktreeCleanup: DEFAULT_WORKTREE_CLEANUP,
	usageLimits: DEFAULT_USAGE_LIMITS,
};

/** Daemon-global feeds whose latest value the mock replays to each subscriber. */
type DaemonListTag =
	| "SubscribeInstances"
	| "SubscribeUsage"
	| "SubscribeServerStatus"
	| "SubscribeDaemonSettings"
	| "SubscribePageTools"
	| "SubscribeBrowserTabs";

/** Subscriptions opened once per session, so each session gets its own stream. */
const isSessionStream = (tag: string): boolean =>
	tag === "SubscribeSessionDetail" ||
	tag === "SubscribeSessionPromptIndex" ||
	tag === "SubscribeSessionTodos" ||
	tag === "SubscribeSessionDiff" ||
	tag === "SubscribeInputDraft";

/** Live-only feeds open synchronized, with nothing to replay. */
const isLiveOnlyStream = (tag: string): boolean => tag === "SubscribeAlerts";

/** A stream message as the daemon sends it: a picture as bytes, the rest as JSON. */
const browserStreamWire = (message: BrowserStreamDown): string | Buffer =>
	isBrowserPicture(message)
		? Buffer.from(encodeBrowserPicture(message))
		: JSON.stringify(message);

export interface RpcMockOptions {
	readonly stubs?: StubTable;
	readonly streams?: Record<
		string,
		(params: Record<string, unknown>) => readonly unknown[]
	>;
}

/** Mock-only catalog served by GetModels/GetAgents/GetCommands by default. */
export interface MockCatalog {
	instanceId?: string;
	providers?: readonly unknown[];
	agents?: ReadonlyArray<{
		providerScope: { id: string; name: string };
		agents: readonly unknown[];
	}>;
	commands?: readonly unknown[];
	/** The viewed session's model settings, as GetModels reports them. */
	active?: unknown;
	variant?: unknown;
	contextWindow?: unknown;
}

export type MockModelState = Pick<
	MockCatalog,
	"active" | "variant" | "contextWindow"
>;

export interface RecordedRpcRequest {
	readonly tag: string;
	readonly payload: Record<string, unknown>;
}

export class RpcMockControl {
	constructor(private readonly page: Page) {}
	projectSlug = "myapp";
	worktreeCleanupGlobal: WorktreeCleanup = DEFAULT_WORKTREE_CLEANUP;
	readonly worktreeCleanupProjects = new Map<string, ProjectWorktreeCleanup>();
	onConnect?: () => void;
	onSendMessage?: (payload: Record<string, unknown>) => void;
	/** Observe a unary reply after it has been sent to the browser. */
	onReply?: (request: RecordedRpcRequest) => void;
	private readonly sockets = new Set<WebSocketRoute>();
	private connectionCount = 0;
	private readonly requests: RecordedRpcRequest[] = [];
	private readonly streams = new Map<
		string,
		{
			ws: WebSocketRoute;
			id: string;
			emit: (values: readonly unknown[]) => void;
			fail: (message: string) => void;
		}
	>();
	private readonly socketCleanup = new Map<WebSocketRoute, () => void>();
	shellRows: readonly unknown[] | null = null;
	familyRows: readonly unknown[] | null = null;
	private familySequence = 0;
	/** What the server last said of each root, by root id. */
	private readonly rootTasks = new Map<string, RootMessage>();
	/** The session whose root the open SubscribeRootTasks stream follows. */
	private rootTasksOf: string | null = null;
	catalog: MockCatalog = {};
	terminalKeys = DEFAULT_TERMINAL_KEYS;
	textGeneration: Record<TextGenerationSetting, TextGenerationState> = {
		titleGeneration: { selection: null, status: "unverified" },
		summaryGeneration: { selection: null, status: "unverified" },
	};
	avatar: Avatar = {
		choice: { kind: "initial" },
		name: "You",
		macPicture: null,
	};
	private shellSequence = 0;
	private readonly projectSettings = new Map<string, ProjectSetting>();
	private projectSettingsSequence = 0;
	private readonly detailRows = new Map<string, readonly unknown[]>();
	private readonly detailSequences = new Map<string, number>();
	private readonly sessionTodos = new Map<string, readonly unknown[]>();
	private sessionTodosSequence = 0;
	private readonly inputDrafts = new Map<
		string,
		{
			readonly text: string;
			readonly projectId?: string;
			readonly launchError?: string;
		}
	>();
	private readonly draftAttachments = new Map<
		string,
		readonly DraftAttachment[]
	>();
	private readonly queuedAttachments = new Map<
		string,
		readonly Omit<DraftAttachment, "id">[]
	>();
	readonly attachmentData = new Map<string, { mime: string; bytes: Buffer }>();
	private readonly promotedDrafts = new Map<string, string>();
	/** The draft feed and the create reply are separate streams, so a sender can
	 *  hear the reply first: this holds the promotion back that long. */
	draftPromotionLagMs = 0;

	stubs: StubTable = {};

	/** Updates typed replies; a stub may throw a WsRpcError to fail the call. */
	setStubs(stubs: StubTable): void {
		Object.assign(this.stubs, stubs);
	}

	catalogStubs(): Required<
		Pick<StubTable, "GetModels" | "GetCommands" | "GetAgents">
	> {
		return {
			GetModels: (payload) => {
				const {
					providers,
					agents: _agents,
					commands: _commands,
					...modelState
				} = this.catalog;
				if (!providers && !Object.keys(modelState).length)
					return new Promise<never>(() => {});
				return checkedReply("GetModels", () =>
					Schema.decodeUnknownSync(GetModelsResponseSchema)({
						projectSlug: this.projectSlug,
						providers: providers ?? [],
						...modelState,
						...("sessionId" in payload &&
						payload.sessionId &&
						modelState.instanceId === undefined
							? {
									instanceId:
										(modelState.active as { provider?: string } | undefined)
											?.provider === "claude"
											? "claude"
											: "opencode",
								}
							: {}),
					}),
				);
			},
			GetCommands: () =>
				this.catalog.commands
					? checkedReply("GetCommands", () =>
							Schema.decodeUnknownSync(GetCommandsResponseSchema)({
								projectSlug: this.projectSlug,
								commands: this.catalog.commands,
							}),
						)
					: new Promise<never>(() => {}),
			GetAgents: ({ instanceId }) =>
				this.catalog.agents?.length
					? checkedReply("GetAgents", () =>
							Schema.decodeUnknownSync(GetAgentsResponseSchema)({
								projectSlug: this.projectSlug,
								...(this.catalog.agents?.find(
									(list) => list.providerScope.id === instanceId,
								) ?? this.catalog.agents?.at(-1)),
							}),
						)
					: new Promise<never>(() => {}),
		};
	}

	setDetailRows(sessionId: string, rows: readonly unknown[]): void {
		const sequence = (this.detailSequences.get(sessionId) ?? 0) + 1;
		this.detailRows.set(sessionId, rows);
		this.detailSequences.set(sessionId, sequence);
		if (this.streams.has(this.streamKey("SubscribeSessionDetail", sessionId)))
			this.sendChunk(
				"SubscribeSessionDetail",
				[
					{ _tag: "snapshot", rows, sequence, hasMore: false },
					{ _tag: "synchronized" },
				],
				sessionId,
			);
		if (this.hasStream("SubscribeSessionPromptIndex", sessionId))
			this.sendChunk(
				"SubscribeSessionPromptIndex",
				this.initialPromptIndexFrames(sessionId),
				sessionId,
			);
	}

	initialPromptIndexFrames(sessionId: string): readonly unknown[] {
		const snapshot = mockDetailSnapshot(this.page, sessionId);
		if (snapshot._tag !== "snapshot")
			throw new Error("Expected fixture snapshot");
		const rows = (this.detailRows.get(sessionId) ?? snapshot.rows).map((row) =>
			Schema.decodeUnknownSync(SessionDetailItemSchema)(row),
		);
		return [
			{
				_tag: "snapshot",
				sequence: this.detailSequences.get(sessionId) ?? snapshot.sequence,
				rows: rows.flatMap((row) =>
					row._tag === "message" && row.message.role === "user"
						? [
								{
									id: row.message.id,
									createdAt: row.message.time?.created ?? 0,
									preview:
										rows
											.flatMap((part) =>
												part._tag === "part" &&
												part.messageId === row.message.id &&
												part.part.type === "text"
													? [part.part.text ?? ""]
													: [],
											)
											.join(" ")
											.replace(/\s+/g, " ")
											.trim()
											.slice(0, 240) || "Attached files",
									isInherited: false,
								},
							]
						: [],
				),
			},
			{ _tag: "synchronized" },
		];
	}

	/** How the detail feed answers a new subscription: synchronize (default),
	 *  stall after the snapshot, hold with no frames, or fail the stream. */
	detailFeed: "synchronize" | "stall" | "hold" | "fail" = "synchronize";

	initialDetailFrames(
		sessionId: string,
		window?: SessionDetailWindowRequest,
	): readonly unknown[] {
		if (this.detailFeed === "hold" || this.detailFeed === "fail") return [];
		const frames = [
			this.detailRows.has(sessionId)
				? {
						_tag: "snapshot",
						rows: this.detailRows.get(sessionId),
						sequence: this.detailSequences.get(sessionId) ?? 0,
						hasMore: false,
					}
				: mockDetailSnapshot(this.page, sessionId, window),
			{ _tag: "synchronized" },
		];
		return this.detailFeed === "stall" ? frames.slice(0, 1) : frames;
	}

	/** Unowned legacy fixture rows belong to the fixture project. */
	owned(rows: readonly unknown[]): readonly unknown[] {
		return rows.map((row) => ({
			projectSlug: this.projectSlug,
			accountId: null,
			...(row as object),
		}));
	}

	setShellRows(rows: readonly unknown[]): void {
		this.shellRows = rows;
		this.shellSequence++;
		if (this.streams.has("SubscribeShell")) {
			this.sendChunk("SubscribeShell", this.shellSnapshot(rows));
		}
	}

	/** Replace the viewed family on the open SubscribeSessionFamily stream. */
	setFamilyRows(rows: readonly unknown[]): void {
		this.familyRows = rows;
		this.familySequence++;
		if (this.streams.has("SubscribeSessionFamily"))
			this.sendChunk("SubscribeSessionFamily", this.initialFamilyFrames());
	}

	/** Replace one root's Task Runs, on its own stream while that is open and
	 *  with the session list, which carries no ended run. */
	setRootTasks(message: RootMessage): void {
		this.rootTasks.set(message.rootId, message);
		if (
			this.streams.has("SubscribeRootTasks") &&
			this.rootTasksOf !== null &&
			this.rootOf(this.rootTasksOf) === message
		)
			this.sendChunk(
				"SubscribeRootTasks",
				this.initialRootTasksFrames(this.rootTasksOf),
			);
		if (this.streams.has("SubscribeShell"))
			this.sendChunk("SubscribeShell", this.listedRoots([message]));
	}

	/** The root message that names a session. */
	private rootOf(sessionId: string): RootMessage | undefined {
		return [...this.rootTasks.values()].find(
			({ rootId, statuses }) => rootId === sessionId || sessionId in statuses,
		);
	}

	private listedRoots(messages: readonly RootMessage[]): readonly unknown[] {
		return messages.length === 0
			? []
			: [
					{
						_tag: "roots",
						roots: messages.map((message) => ({ ...message, ended: [] })),
					},
				];
	}

	private shellSnapshot(all: readonly unknown[]): readonly unknown[] {
		const rows = this.visibleShellRows(all);
		const listed = new Set(rows.map((row) => (row as { id?: string }).id));
		return [
			{ _tag: "snapshot", sequence: this.shellSequence, rows },
			...this.listedRoots(
				[...this.rootTasks.values()].filter(({ rootId }) => listed.has(rootId)),
			),
			{ _tag: "synchronized" },
		];
	}

	initialRootTasksFrames(sessionId: string): readonly unknown[] {
		this.rootTasksOf = sessionId;
		const message = this.rootOf(sessionId);
		return [
			{
				_tag: "snapshot",
				sequence: 0,
				rows: message ? [message] : [],
			},
			{ _tag: "synchronized" },
		];
	}

	initialFamilyFrames(): readonly unknown[] {
		return this.familyRows === null
			? []
			: [
					{
						_tag: "snapshot",
						sequence: this.familySequence,
						rows: this.owned(this.familyRows),
					},
					{ _tag: "synchronized" },
				];
	}

	/** Change the model settings GetModels reports, and make the app refetch
	 *  them the way a reconnect does. */
	setModelState(state: MockModelState): void {
		this.catalog = { ...this.catalog, ...state };
		this.setShellRows(this.shellRows ?? []);
	}

	/** Change one session row the way a live write does: an upsert with no
	 *  re-snapshot, so nothing that follows `synchronized` refetches. */
	upsertShellRow(row: {
		readonly id: string;
		readonly [field: string]: unknown;
	}): void {
		const rows = this.shellRows ?? [];
		this.shellRows = [
			...rows.filter(
				(candidate) => (candidate as { id?: string }).id !== row.id,
			),
			row,
		];
		this.shellSequence++;
		if (this.streams.has("SubscribeShell"))
			this.sendChunk("SubscribeShell", [
				{
					_tag: "upsert",
					item: this.owned([row])[0],
					sequence: this.shellSequence,
				},
			]);
	}

	/** Delete one session row the way the server does: a `remove` naming it,
	 *  and for a failed launch the draft it handed its first message back to. */
	removeShellRow(
		id: string,
		returned?: { readonly returnedTo: string; readonly projectSlug: string },
	): void {
		this.shellRows = (this.shellRows ?? []).filter(
			(candidate) => (candidate as { id?: string }).id !== id,
		);
		this.shellSequence++;
		if (this.streams.has("SubscribeShell"))
			this.sendChunk("SubscribeShell", [
				{
					_tag: "remove",
					id,
					deleted: true,
					sequence: this.shellSequence,
					...returned,
				},
			]);
	}

	/** Publish one project-setting fact, the way another tab's or the CLI's
	 *  write reaches every open SubscribeProjectSettings stream. */
	setProjectSetting(setting: ProjectSetting): void {
		if (setting._tag === "terminalKeys")
			this.terminalKeys = setting.terminalKeys;
		if (
			setting._tag === "titleGeneration" ||
			setting._tag === "summaryGeneration"
		)
			this.textGeneration[setting._tag] = {
				selection: setting.selection,
				status: setting.status,
				...(setting.problem === undefined ? {} : { problem: setting.problem }),
			};
		this.projectSettings.set(setting._tag, setting);
		this.projectSettingsSequence++;
		if (this.streams.has("SubscribeProjectSettings"))
			this.sendChunk("SubscribeProjectSettings", [
				{
					_tag: "upsert",
					item: setting,
					sequence: this.projectSettingsSequence,
				},
			]);
	}

	/** Publish one alert on the open SubscribeAlerts stream, as the server does
	 *  when a session no tab is viewing finishes or fails. */
	sendAlert(alert: Alert): void {
		this.sendChunk("SubscribeAlerts", [alert]);
	}

	/** Persist and publish a draft as another tab's SyncInputDraft would, or, with
	 *  `restored`, as the server does when it returns a message to the composer. */
	sendInputDraft(
		key: DraftKey | string,
		draft: {
			readonly text: string;
			readonly from?: string;
			readonly projectId?: string;
			readonly restored?: string;
		},
	): void {
		const typedKey = typeof key === "string" ? { session: key } : key;
		const id = draftKeyId(typedKey);
		if ("draft" in typedKey && this.promotedDrafts.has(typedKey.draft)) return;
		const kept = this.inputDrafts.get(id);
		const stored = {
			text: draft.text,
			...(draft.projectId !== undefined && { projectId: draft.projectId }),
			...(kept?.launchError !== undefined &&
				kept.text === draft.text && { launchError: kept.launchError }),
		};
		if (
			draft.text === "" &&
			"draft" in typedKey &&
			!this.draftAttachments.get(id)?.length
		)
			this.inputDrafts.delete(id);
		else this.inputDrafts.set(id, stored);
		this.publishInputDraft(id, {
			...stored,
			...(draft.from !== undefined && { from: draft.from }),
			...(draft.restored !== undefined && { restored: draft.restored }),
		});
	}

	private publishInputDraft(
		id: string,
		draft: {
			readonly text: string;
			readonly from?: string;
			readonly projectId?: string;
			readonly launchError?: string;
			readonly restored?: string;
		},
	): void {
		if (this.hasStream("SubscribeInputDraft", id))
			this.sendChunk(
				"SubscribeInputDraft",
				[
					{
						_tag: "draft",
						...draft,
						attachments: this.draftAttachments.get(id) ?? [],
					},
				],
				id,
			);
	}

	addDraftAttachment(
		key: DraftKey,
		id: string,
		name: string,
		mime: string,
		dataUrl: string,
	): { attachment: DraftAttachment } {
		return this.saveDraftAttachment(
			key,
			{ id, name, mime },
			Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"),
		);
	}

	addDraftReview(
		key: DraftKey,
		id: string,
		review: DraftReview,
	): { attachment: DraftAttachment } {
		return this.saveDraftAttachment(
			key,
			{ id, name: review.path, mime: REVIEW_MIME, review },
			Buffer.from(JSON.stringify(review)),
		);
	}

	private saveDraftAttachment(
		key: DraftKey,
		saved: Omit<DraftAttachment, "size" | "hash">,
		bytes: Buffer,
	): { attachment: DraftAttachment } {
		const keyId = draftKeyId(key);
		const attachments = this.draftAttachments.get(keyId) ?? [];
		const existing = attachments.find((item) => item.id === saved.id);
		if (existing) return { attachment: existing };
		const hash = createHash("sha256")
			.update(saved.mime)
			.update(Buffer.from([0]))
			.update(bytes)
			.digest("hex");
		const attachment = { ...saved, size: bytes.length, hash };
		this.attachmentData.set(hash, { mime: saved.mime, bytes });
		this.draftAttachments.set(keyId, [...attachments, attachment]);
		this.sendInputDraft(key, this.inputDrafts.get(keyId) ?? { text: "" });
		return { attachment };
	}

	removeDraftAttachment(key: DraftKey, id: string): void {
		const keyId = draftKeyId(key);
		this.draftAttachments.set(
			keyId,
			(this.draftAttachments.get(keyId) ?? []).filter((item) => item.id !== id),
		);
		this.sendInputDraft(key, this.inputDrafts.get(keyId) ?? { text: "" });
	}

	rememberQueuedAttachments(inputId: string, images: unknown): void {
		if (!Array.isArray(images)) return;
		this.queuedAttachments.set(
			inputId,
			images.flatMap((image) => {
				if (
					!isRecord(image) ||
					typeof image["attachmentHash"] !== "string" ||
					typeof image["mime"] !== "string"
				)
					return [];
				return [
					{
						hash: image["attachmentHash"],
						mime: image["mime"],
						name:
							typeof image["name"] === "string" ? image["name"] : image["mime"],
						size:
							this.attachmentData.get(image["attachmentHash"])?.bytes.length ??
							0,
					},
				];
			}),
		);
	}

	restoreDraftAttachments(key: DraftKey, inputId: string): void {
		const keyId = draftKeyId(key);
		const existing = this.draftAttachments.get(keyId) ?? [];
		const restored = (this.queuedAttachments.get(inputId) ?? []).map(
			(attachment, index) => ({ ...attachment, id: `${inputId}:${index}` }),
		);
		this.draftAttachments.set(keyId, [
			...existing,
			...restored.filter(
				(item) => !existing.some((saved) => saved.id === item.id),
			),
		]);
		this.sendInputDraft(key, this.inputDrafts.get(keyId) ?? { text: "" });
	}

	initialInputDraftFrames(
		key: DraftKey,
	): readonly Extract<InputDraftEnvelope, { _tag: "synchronized" }>[] {
		if ("draft" in key) {
			const promotedSessionId = this.promotedDrafts.get(key.draft);
			if (promotedSessionId)
				return [{ _tag: "synchronized", promotedSessionId, attachments: [] }];
		}
		return [
			{
				_tag: "synchronized",
				...this.inputDrafts.get(draftKeyId(key)),
				attachments: this.draftAttachments.get(draftKeyId(key)) ?? [],
			},
		];
	}

	/** As the server does, refuses a sent draft and clears the last send's error. */
	startDraftLaunch(draftId: string): void {
		if (this.promotedDrafts.has(draftId))
			throw new DraftAlreadySent({ draftId });
		if (this.inputDrafts.get(draftKeyId({ draft: draftId }))?.launchError)
			this.settleInputDraftLaunchError(draftId, undefined);
	}

	/** True when the draft now shows `launchError`. */
	failDraftLaunch(draftId: string, launchError?: string): boolean {
		return (
			launchError !== undefined &&
			this.settleInputDraftLaunchError(draftId, launchError)
		);
	}

	private settleInputDraftLaunchError(
		draftId: string,
		launchError: string | undefined,
	): boolean {
		const id = draftKeyId({ draft: draftId });
		const kept = this.inputDrafts.get(id);
		// An empty draft has no row to hold an error.
		if (!kept) return false;
		const { launchError: _previous, ...draft } = kept;
		const stored = {
			...draft,
			...(launchError !== undefined && { launchError }),
		};
		this.inputDrafts.set(id, stored);
		this.publishInputDraft(id, stored);
		return true;
	}

	/** A failed launch hands its first message back to the draft it promoted, with the error. */
	returnInputDraft(draftId: string, text: string, launchError: string): void {
		this.promotedDrafts.delete(draftId);
		const id = draftKeyId({ draft: draftId });
		this.inputDrafts.set(id, { text, launchError });
		this.publishInputDraft(id, { text, launchError });
	}

	/** Publish another device's successful draft send and retain its tombstone. */
	promoteInputDraft(
		draftId: string,
		sessionId: string,
		projectSlug: string,
		text: string,
	): void {
		this.promotedDrafts.set(draftId, sessionId);
		const id = draftKeyId({ draft: draftId });
		this.inputDrafts.delete(id);
		if (this.hasStream("SubscribeInputDraft", id))
			this.sendChunk(
				"SubscribeInputDraft",
				[{ _tag: "promoted", sessionId, projectSlug, text }],
				id,
			);
	}

	/** Replace one session's todo list, the way a TodoWrite does: an upsert on
	 *  that session's open SubscribeSessionTodos stream. */
	setSessionTodos(sessionId: string, items: readonly unknown[]): void {
		this.sessionTodos.set(sessionId, items);
		this.sessionTodosSequence++;
		if (this.streams.has(this.streamKey("SubscribeSessionTodos", sessionId)))
			this.sendChunk(
				"SubscribeSessionTodos",
				[
					{
						_tag: "upsert",
						item: { sessionId, items },
						sequence: this.sessionTodosSequence,
					},
				],
				sessionId,
			);
	}

	initialSessionTodosFrames(sessionId: string): readonly unknown[] {
		const items = this.sessionTodos.get(sessionId);
		return [
			{
				_tag: "snapshot",
				sequence: this.sessionTodosSequence,
				rows: items ? [{ sessionId, items }] : [],
			},
			{ _tag: "synchronized" },
		];
	}

	initialProjectSettingsFrames(): readonly unknown[] {
		return [
			{
				_tag: "snapshot",
				sequence: this.projectSettingsSequence,
				rows: [...this.projectSettings.values()],
			},
			{ _tag: "synchronized" },
		];
	}

	initialShellFrames(): readonly unknown[] {
		return [
			...this.initialProjectsFrames(),
			...(this.shellRows === null ? [] : this.shellSnapshot(this.shellRows)),
		];
	}

	private projects: Record<string, unknown> = { projects: [] };
	private projectsSet = false;

	private visibleShellRows(rows: readonly unknown[]): readonly unknown[] {
		const owned = this.owned(rows);
		if (!this.projectsSet) return owned;
		const projects = Array.isArray(this.projects["projects"])
			? this.projects["projects"]
			: [];
		const visible = new Set(
			projects
				.filter(
					(project: { unavailableReason?: string }) =>
						project.unavailableReason === undefined,
				)
				.map((project: { slug: string }) => project.slug),
		);
		return owned.filter((row) =>
			visible.has((row as { projectSlug: string }).projectSlug),
		);
	}

	/** Stays silent until a test sets projects: an empty list would read as the
	 *  attached project being removed and navigate away. */
	initialProjectsFrames(): readonly unknown[] {
		return this.projectsSet ? [this.projectsFrame()] : [];
	}

	projectsFrame(): Record<string, unknown> {
		return { ...this.projects, _tag: "projects" };
	}

	setProjects(value: Record<string, unknown>): void {
		const membership = (list: Record<string, unknown>) =>
			JSON.stringify(
				(Array.isArray(list["projects"]) ? list["projects"] : [])
					.map((project: { slug: string; unavailableReason?: string }) => [
						project.slug,
						project.unavailableReason !== undefined,
					])
					.sort(),
			);
		const changed = membership(this.projects) !== membership(value);
		this.projects = value;
		this.projectsSet = true;
		if (this.streams.has("SubscribeShell")) {
			this.sendChunk("SubscribeShell", [this.projectsFrame()]);
			if (changed && this.shellRows !== null) this.setShellRows(this.shellRows);
		}
	}

	/** The daemon-global lists, keyed by subscription tag; unset lists stay silent. */
	private readonly daemonLists = new Map<
		DaemonListTag,
		Record<string, unknown>
	>();

	setDaemonList(tag: DaemonListTag, value: Record<string, unknown>): void {
		if (tag === "SubscribeDaemonSettings")
			value = {
				...MOCK_DAEMON_SETTINGS,
				avatar: this.avatar.choice,
				...this.daemonLists.get(tag),
				...value,
			};
		this.daemonLists.set(tag, value);
		if (this.streams.has(tag)) this.sendChunk(tag, [value]);
	}

	setUsageReadings(readings: readonly UsageReading[]): void {
		this.setDaemonList("SubscribeUsage", { readings });
	}

	initialDaemonList(tag: DaemonListTag): readonly unknown[] {
		return this.daemonLists.has(tag)
			? [this.daemonLists.get(tag)]
			: tag === "SubscribeUsage"
				? [{ readings: [] }]
				: tag === "SubscribeInstances"
					? [{ instances: defaultInstances }]
					: tag === "SubscribePageTools"
						? [MOCK_PAGE_TOOLS]
						: tag === "SubscribeDaemonSettings"
							? [
									{
										...MOCK_DAEMON_SETTINGS,
										avatar: this.avatar.choice,
										worktreeCleanup: this.worktreeCleanupGlobal,
									},
								]
							: tag === "SubscribeBrowserTabs"
								? [{ tabs: [] }]
								: [];
	}

	/** Each Browser Tab's stream slots, replayed to a viewer when it attaches. */
	readonly browserSlots = new Map<string, Map<string, BrowserStreamDown>>();
	/** The open stream sockets and the tab each one views. */
	readonly browserViewers = new Map<WebSocketRoute, string>();
	/** Each stream socket's tab and viewer kind, in the order they attached. */
	readonly browserAttaches: {
		readonly tabId: string;
		readonly viewer: string;
	}[] = [];
	/** What viewers sent up their stream sockets, oldest first. */
	readonly browserUp: {
		readonly tabId: string;
		readonly viewer: string;
		readonly message: unknown;
	}[] = [];

	/** While set, stream sockets are refused as they dial, as if the daemon were unreachable. */
	browserStreamDown = false;

	/** The stream format the mock speaks; a viewer dialing with another is refused as stale. */
	browserStreamFormat = BROWSER_STREAM_FORMAT;

	/** Restart as a daemon built for a newer stream format: viewers drop, and their redials are refused. */
	updateBrowserStreamFormat(): void {
		this.browserStreamFormat = `${BROWSER_STREAM_FORMAT}-next`;
		for (const ws of this.browserViewers.keys())
			ws.close().catch(() => undefined);
		this.browserViewers.clear();
	}

	/** Drop every stream socket and refuse redials until the stream reopens. */
	dropBrowserStream(): void {
		this.browserStreamDown = true;
		for (const ws of this.browserViewers.keys())
			ws.close().catch(() => undefined);
		this.browserViewers.clear();
	}

	/** Fill a tab's slot and send it to every viewer attached to the tab. */
	sendBrowserStream(tabId: string, message: BrowserStreamDown): void {
		const slots = this.browserSlots.get(tabId) ?? new Map();
		this.browserSlots.set(tabId, slots.set(message._tag, message));
		for (const [ws, viewing] of this.browserViewers)
			if (viewing === tabId) ws.send(browserStreamWire(message));
	}

	/** GetProjects answers from the mocked list, as the daemon does. */
	projectsHandler(): StubTable["GetProjects"] | undefined {
		const list = this.projects;
		return (
			list &&
			(() =>
				checkedReply("GetProjects", () =>
					Schema.decodeUnknownSync(GetProjectsResponseSchema)({
						projectSlug: this.projectSlug,
						...list,
					}),
				))
		);
	}

	record(tag: string, payload: Record<string, unknown>): void {
		this.requests.push({ tag, payload });
	}

	getRequests(): readonly RecordedRpcRequest[] {
		return this.requests;
	}

	/** RPC sockets opened so far, including reconnects and page reloads. */
	get connections(): number {
		return this.connectionCount;
	}

	registerSocket(ws: WebSocketRoute, cleanup: () => void): void {
		this.sockets.add(ws);
		this.socketCleanup.set(ws, cleanup);
		this.connectionCount++;
	}

	unregisterSocket(ws: WebSocketRoute): void {
		this.sockets.delete(ws);
		this.socketCleanup.get(ws)?.();
		this.socketCleanup.delete(ws);
		for (const [key, stream] of this.streams)
			if (stream.ws === ws) this.streams.delete(key);
	}

	closeSockets(options?: { code?: number; reason?: string }): void {
		for (const ws of this.sockets) {
			this.unregisterSocket(ws);
			void ws.close(options);
		}
	}

	private streamKey(tag: string, sessionId?: string): string {
		if (tag === "SubscribeInputDraft" && sessionId)
			return `${tag}:${/^(session|draft):/.test(sessionId) ? sessionId : `session:${sessionId}`}`;
		return isSessionStream(tag) ? `${tag}:${sessionId ?? ""}` : tag;
	}

	registerStream(
		tag: string,
		ws: WebSocketRoute,
		id: string,
		emit: (values: readonly unknown[]) => void,
		fail: (message: string) => void,
		sessionId?: string,
	): void {
		this.streams.set(this.streamKey(tag, sessionId), { ws, id, emit, fail });
	}

	hasStream(tag: string, sessionId?: string): boolean {
		return this.streams.has(this.streamKey(tag, sessionId));
	}

	interruptStream(requestId: string, ws?: WebSocketRoute): void {
		for (const [key, stream] of this.streams)
			if (stream.id === requestId && (!ws || stream.ws === ws))
				this.streams.delete(key);
	}

	sendChunk(tag: string, values: readonly unknown[], sessionId?: string): void {
		const stream = this.streams.get(this.streamKey(tag, sessionId));
		if (!stream) throw new Error(`No active ${tag} stream`);
		stream.emit(values);
	}

	failStream(tag: string, message: string, sessionId?: string): void {
		const key = this.streamKey(tag, sessionId);
		const stream = this.streams.get(key);
		if (!stream) throw new Error(`No active ${tag} stream`);
		this.streams.delete(key);
		stream.fail(message);
	}

	closeStreamSocket(tag: string, sessionId?: string): void {
		const key = this.streamKey(tag, sessionId);
		const stream = this.streams.get(key);
		if (!stream) throw new Error(`No active ${tag} stream`);
		this.unregisterSocket(stream.ws);
		void stream.ws.close();
	}

	async waitForRequest(
		predicate: (request: RecordedRpcRequest) => boolean,
		timeout = 5000,
	): Promise<RecordedRpcRequest> {
		const start = Date.now();
		while (Date.now() - start < timeout) {
			const match = this.requests.find(predicate);
			if (match) return match;
			await new Promise((r) => setTimeout(r, 50));
		}
		throw new Error("Timed out waiting for RPC request");
	}
}

const isEffectRpcRequest = (value: unknown): value is EffectRpcRequest =>
	isRecord(value) &&
	value["_tag"] === "Request" &&
	typeof value["tag"] === "string" &&
	(typeof value["id"] === "string" || typeof value["id"] === "number");

const controls = new WeakMap<Page, RpcMockControl>();
const pendingDaemonLists = new WeakMap<
	Page,
	Map<DaemonListTag, Record<string, unknown>>
>();
const pendingShellRows = new WeakMap<Page, readonly unknown[]>();
const pendingProjects = new WeakMap<Page, Record<string, unknown>>();
const pendingFamilyRows = new WeakMap<Page, readonly unknown[]>();
const pendingProjectSlugs = new WeakMap<Page, string>();
const pendingCatalogs = new WeakMap<Page, MockCatalog>();
const pendingAvatars = new WeakMap<Page, Avatar>();
const pendingProjectSettings = new WeakMap<Page, ProjectSetting[]>();

/** Seed before navigation, or change what a reconnect reads from the daemon. */
export function setMockAvatar(page: Page, avatar: Avatar): void {
	pendingAvatars.set(page, avatar);
	const control = controls.get(page);
	if (control) control.avatar = avatar;
}

export function setMockRpcProjectSlug(page: Page, slug: string): void {
	const control = controls.get(page);
	if (control) control.projectSlug = slug;
	else pendingProjectSlugs.set(page, slug);
}

export function setMockRpcCatalog(page: Page, catalog: MockCatalog): void {
	const control = controls.get(page);
	if (control) control.catalog = catalog;
	else pendingCatalogs.set(page, catalog);
}

export function sendMockModelState(page: Page, state: MockModelState): void {
	const control = controls.get(page);
	if (control) control.setModelState(state);
	else pendingCatalogs.set(page, { ...pendingCatalogs.get(page), ...state });
}

/** Mock-only input: publish project metadata through the shell feed. */
export function sendMockProjects(
	page: Page,
	value: Record<string, unknown>,
): void {
	const control = controls.get(page);
	if (control) control.setProjects(value);
	else pendingProjects.set(page, value);
}

/** Mock-only input: deliver a daemon list through its RPC subscription. */
export function sendMockDaemonList(
	page: Page,
	tag: DaemonListTag,
	value: Record<string, unknown>,
): void {
	const control = controls.get(page);
	if (control) control.setDaemonList(tag, value);
	else
		pendingDaemonLists.set(
			page,
			new Map(pendingDaemonLists.get(page)).set(tag, value),
		);
}

/** Mock-only input: publish one project setting through its subscription. */
export function sendMockProjectSetting(
	page: Page,
	setting: ProjectSetting,
): void {
	const control = controls.get(page);
	if (control) control.setProjectSetting(setting);
	else
		pendingProjectSettings.set(page, [
			...(pendingProjectSettings.get(page) ?? []),
			setting,
		]);
}

/** Mock-only input: once the page follows the key, deliver another tab's edit. */
export async function sendMockInputDraft(
	page: Page,
	key: DraftKey | string,
	draft: {
		readonly text: string;
		readonly from?: string;
		readonly projectId?: string;
	},
): Promise<void> {
	const control = controls.get(page);
	if (!control) throw new Error("mockWsRpc is not installed on this page");
	const typedKey = typeof key === "string" ? { session: key } : key;
	await control.waitForRequest(
		(request) =>
			request.tag === "SubscribeInputDraft" &&
			draftKeyId(request.payload["key"] as DraftKey) === draftKeyId(typedKey),
	);
	control.sendInputDraft(typedKey, draft);
}

export function sendMockShellSnapshot(
	page: Page,
	rows: readonly unknown[],
): void {
	const control = controls.get(page);
	if (control) control.setShellRows(rows);
	else pendingShellRows.set(page, rows);
}

/** Patch an existing session row the way a live write does (ni8.35: the
 *  shell row is the only server signal for a running turn or a goal). */
export function sendMockShellRowPatch(
	page: Page,
	sessionId: string,
	patch: (
		row: Readonly<Record<string, unknown>>,
	) => Readonly<Record<string, unknown>>,
): void {
	const control = controls.get(page);
	const rows = control?.shellRows ?? pendingShellRows.get(page) ?? [];
	const existing = rows.find(
		(row) => (row as { id?: string }).id === sessionId,
	) as Readonly<Record<string, unknown>> | undefined;
	if (!existing) return;
	const row = { ...existing, ...patch(existing), id: sessionId };
	if (control) control.upsertShellRow(row);
	else
		pendingShellRows.set(
			page,
			rows.map((candidate) => (candidate === existing ? row : candidate)),
		);
}

/** Mock-only input: deliver the viewed family through SubscribeSessionFamily. */
export function sendMockFamily(page: Page, rows: readonly unknown[]): void {
	const control = controls.get(page);
	if (control) control.setFamilyRows(rows);
	else pendingFamilyRows.set(page, rows);
}

/** Validation makes an invalid typed fixture fail its owning Playwright spec.
 * The real engine still owns every response frame and its serialization. */
function checkedReply<A>(tag: string, validate: () => A): A {
	try {
		return validate();
	} catch (error) {
		expect
			.soft(false, `Invalid typed RPC reply for ${tag}: ${String(error)}`)
			.toBe(true);
		throw error;
	}
}

function initialStream(
	tag: string,
	payload: Record<string, unknown>,
	options: RpcMockOptions,
	control: RpcMockControl,
): readonly unknown[] {
	const stream = options.streams?.[tag];
	if (stream) {
		const frames = stream(payload);
		return tag === "SubscribeShell" &&
			(frames[0] as { _tag?: string } | undefined)?._tag !== "projects"
			? [...control.initialProjectsFrames(), ...frames]
			: frames;
	}
	switch (tag) {
		case "SubscribeShell":
			return control.initialShellFrames();
		case "SubscribeSessionDetail":
			return control.initialDetailFrames(
				String(payload["sessionId"] ?? ""),
				payload["window"] === undefined
					? undefined
					: Schema.decodeUnknownSync(SessionDetailWindowRequestSchema)(
							payload["window"],
						),
			);
		case "SubscribeSessionPromptIndex":
			return control.initialPromptIndexFrames(
				String(payload["sessionId"] ?? ""),
			);
		case "SubscribeSessionTodos":
			return control.initialSessionTodosFrames(
				String(payload["sessionId"] ?? ""),
			);
		case "SubscribeInputDraft":
			return control.initialInputDraftFrames(payload["key"] as DraftKey);
		case "SubscribeDrafts":
			return [[]];
		case "SubscribeSessionFamily":
			return control.initialFamilyFrames();
		case "SubscribeRootTasks":
			return control.initialRootTasksFrames(String(payload["sessionId"] ?? ""));
		case "SubscribeProjectSettings":
			return control.initialProjectSettingsFrames();
		case "SubscribeInstances":
		case "SubscribeUsage":
		case "SubscribeServerStatus":
		case "SubscribeDaemonSettings":
		case "SubscribePageTools":
		case "SubscribeBrowserTabs":
			return control.initialDaemonList(tag);
		default:
			return isLiveOnlyStream(tag) ? [{ _tag: "synchronized" }] : [];
	}
}

function socketTable(
	ws: WebSocketRoute,
	options: RpcMockOptions,
	control: RpcMockControl,
	requests: Map<string, EffectRpcRequest[]>,
): StubTable {
	// Iterating the group erases the tag/payload correlation checked by StubTable.
	const stubs = control.stubs as Readonly<
		Record<string, ((payload: Record<string, unknown>) => unknown) | undefined>
	>;
	const table: Record<string, (payload: never) => unknown> = {};
	for (const rpc of WsRpcGroup.requests.values()) {
		const streamSchema = RpcSchema.isStreamSchema(rpc.successSchema)
			? rpc.successSchema
			: undefined;
		table[rpc._tag] = (payload: Record<string, unknown>) => {
			const request = requests.get(rpc._tag)?.shift();
			if (!request) throw new Error(`Missing request for ${rpc._tag}`);
			const stub = stubs[rpc._tag];
			if (streamSchema) {
				const schema = Schema.make<Schema.Codec<unknown>>(
					streamSchema.success.ast,
				);
				// The group's stream schema establishes this result's shape.
				const source = stub
					? (stub(payload) as Stream.Stream<unknown, unknown>)
					: undefined;
				return Stream.unwrap(
					Effect.gen(function* () {
						const queue = yield* makeRpcStream<unknown, WsRpcError>();
						const sessionId =
							rpc._tag === "SubscribeInputDraft"
								? draftKeyId(payload["key"] as DraftKey)
								: isSessionStream(rpc._tag)
									? String(payload["sessionId"] ?? "")
									: undefined;
						control.registerStream(
							rpc._tag,
							ws,
							String(request.id),
							(values) => Effect.runSync(queue.emit(...values)),
							(message) =>
								Effect.runSync(queue.fail(new WsRpcError({ message }))),
							sessionId,
						);
						if (source) {
							return Stream.merge(source, queue.stream, {
								haltStrategy: "left",
							});
						}
						if (rpc._tag === "SubscribeDraftModels") {
							const handler = stubs["GetModels"];
							if (handler) {
								const response = yield* Effect.tryPromise({
									try: async () => handler(payload),
									catch: (error) => new WsRpcError({ message: String(error) }),
								});
								if (!isRecord(response))
									return yield* Effect.die(
										new Error("Mock GetModels must return an object"),
									);
								yield* queue.emit({
									...response,
									instanceId: payload["instanceId"],
								});
							}
						} else {
							yield* queue.emit(
								...initialStream(rpc._tag, payload, options, control),
							);
						}
						if (
							rpc._tag === "SubscribeSessionDetail" &&
							control.detailFeed === "fail"
						)
							yield* queue.fail(
								new WsRpcError({ message: "detail feed unavailable" }),
							);
						return queue.stream;
					}),
				).pipe(
					Stream.map((value) =>
						stub
							? checkedReply(rpc._tag, () => {
									Schema.encodeUnknownSync(schema)(value);
									return value;
								})
							: Schema.decodeUnknownSync(schema)(value),
					),
					Stream.mapError((error) =>
						stub
							? checkedReply(rpc._tag, () => {
									Schema.encodeUnknownSync(
										Schema.make<Schema.Codec<unknown>>(streamSchema.error.ast),
									)(error);
									return error;
								})
							: error,
					),
					Stream.ensuring(
						Effect.sync(() => control.interruptStream(String(request.id), ws)),
					),
				);
			}
			if (!stub) return new Promise<never>(() => {});
			return (async () => {
				const draftId =
					rpc._tag === "CreateSession" && typeof payload["draftId"] === "string"
						? payload["draftId"]
						: undefined;
				if (draftId) control.startDraftLaunch(draftId);
				let response: unknown;
				try {
					response = await stub(payload);
				} catch (error) {
					if (!draftId) throw error;
					// A draft already sent is not this send's failure, and a missing attachment shows on its chip.
					const launchError =
						error instanceof DraftAlreadySent ||
						error instanceof DraftAttachmentMissing
							? undefined
							: error instanceof Error
								? error.message
								: String(error);
					// As the server does, tell the sender of a failure the draft now shows.
					if (
						control.failDraftLaunch(draftId, launchError) &&
						launchError !== undefined
					)
						throw new DraftLaunchFailed({ draftId, message: launchError });
					throw error;
				}
				const value = checkedReply(rpc._tag, () => {
					Schema.encodeUnknownSync(
						Schema.make<Schema.Codec<unknown>>(rpc.successSchema.ast),
					)(response);
					return response;
				});
				if (
					rpc._tag === "input.cancel" &&
					payload["restoreTo"] &&
					isRecord(value) &&
					value["ok"] === true
				)
					control.restoreDraftAttachments(
						Schema.decodeUnknownSync(InputDraftKeySchema)(payload["restoreTo"]),
						String(payload["inputId"]),
					);
				// Setting writes must survive the follow-up GetModels read.
				if (isRecord(value)) {
					if (rpc._tag === "SwitchVariant")
						control.catalog.variant = {
							variant: value["variant"],
							variants: value["variants"],
						};
					if (rpc._tag === "SwitchContextWindow")
						control.catalog.contextWindow = {
							contextWindow: value["contextWindow"],
							options: value["options"],
						};
				}
				if (
					draftId &&
					isRecord(value) &&
					typeof value["sessionId"] === "string"
				) {
					const promote = control.promoteInputDraft.bind(
						control,
						draftId,
						value["sessionId"],
						String(payload["projectSlug"]),
						typeof payload["draftText"] === "string"
							? payload["draftText"]
							: "",
					);
					if (control.draftPromotionLagMs > 0)
						setTimeout(promote, control.draftPromotionLagMs);
					else promote();
				}
				if (!rpc._tag.startsWith("Get") && isRecord(value)) {
					if (Array.isArray(value["projects"]))
						control.setProjects({
							...control.projectsFrame(),
							projects: value["projects"],
						});
					if (Array.isArray(value["instances"]))
						control.setDaemonList("SubscribeInstances", {
							instances: value["instances"],
						});
				}
				return value;
			})();
		};
	}
	// Runtime iteration loses tag/payload correlation; the public stubs table retains it.
	return table as StubTable;
}

export async function mockWsRpc(
	page: Page,
	options: RpcMockOptions = {},
): Promise<RpcMockControl> {
	// Vite preview has no daemon HTTP edge. Redials accept /info without a
	// buildId, as they do for an older daemon.
	await page.route("**/info", (route) =>
		route.fulfill({ json: MOCK_SERVER_STATUS }),
	);
	const control = controls.get(page) ?? new RpcMockControl(page);
	controls.set(page, control);
	await page.route("**/p/*/attachments/*", (route) => {
		const hash =
			new URL(route.request().url()).pathname.split("/").at(-1) ?? "";
		const attachment = control.attachmentData.get(hash);
		return attachment
			? route.fulfill({ contentType: attachment.mime, body: attachment.bytes })
			: route.fulfill({ status: 404 });
	});
	control.stubs = {
		GetMessageSurfacing: () => ({
			...DEFAULT_MESSAGE_SURFACING_SETTINGS,
			active: false,
			key: { source: "none", rejected: false },
		}),
		GetCategorySet: () => DEFAULT_CATEGORY_SET,
		SetGoal: () => ({ ok: true }),
		ClearGoal: () => ({ ok: true }),
		// The daemon answers ok and echoes the change on the tab list and stream;
		// steps send the echo.
		SetBrowserDriver: () => ({ ok: true }),
		SetBrowserTabAppearance: () => ({ ok: true }),
		SetBrowserViewport: () => ({ ok: true }),
		CloseBrowserTab: () => ({ ok: true }),
		OpenBrowserTab: () => ({ tabId: BrowserTabId.make("tab-reopened") }),
		NavigateBrowserTab: () => ({ ok: true }),
		ListRecaps: () => [],
		// A session with no unstaged changes, until a step seeds some.
		SessionDiffList: () => ({ revision: "clean", folders: [] }),
		SubscribeRecaps: () =>
			Stream.concat(
				Stream.succeed({ versions: [], generating: false, error: null }),
				Stream.never,
			),
		"input.submit": ({ sessionId }) => ({
			ok: true,
			sessionId,
			handedOff: true,
		}),
		GetProjects: (payload) =>
			control.projectsHandler()?.(payload) ?? new Promise<never>(() => {}),
		ResolveSession: () => ({ projectSlug: control.projectSlug }),
		SyncInputDraft: ({ key, text, projectSlug, originId }) => {
			control.sendInputDraft(key, {
				text,
				...(originId !== undefined && { from: originId }),
				...(projectSlug !== undefined && { projectId: projectSlug }),
			});
			return { ok: true };
		},
		AddDraftAttachment: ({ key, id, name, mime, dataUrl }) =>
			control.addDraftAttachment(key, id, name, mime, dataUrl),
		AddDraftReview: ({ key, id, review }) =>
			control.addDraftReview(key, id, review),
		RemoveDraftAttachment: ({ key, id }) =>
			control.removeDraftAttachment(key, id),
		ViewSession: () => ({ ok: true }),
		InspectSessionWorktrees: () => ({
			worktrees: [],
			removeWorktrees: false,
			onDelete: "ask",
		}),
		...control.catalogStubs(),
		ResolveSessionMode: () => ({ mode: "local", source: "global" }),
		// 82tn.52: the composer reads how its next message continues for every
		// transcript; a session on its own path continues as it is.
		GetResumePlan: () => ({ plan: "current" }),
		// 82tn.51: the transcript reads where it branched whenever its user rows change.
		GetHeadBranches: () => ({ forks: [] }),
		GetCursorAuth: () => ({
			source: "none",
			status: "logged-out",
			expiresSoon: false,
			login: { state: "idle" },
		}),
		GetStatus: () => MOCK_SERVER_STATUS,
		// The page's own clock, pinned or not, so its offset stays 0.
		GetServerTime: async () => ({ now: await page.evaluate(() => Date.now()) }),
		GetAvatar: () => control.avatar,
		SetAvatar: ({ choice }) => {
			control.avatar = { ...control.avatar, choice };
			control.setDaemonList("SubscribeDaemonSettings", { avatar: choice });
			return control.avatar;
		},
		GetTerminalKeys: () => ({ terminalKeys: control.terminalKeys }),
		GetTitleGeneration: ({ projectSlug }) => ({
			projectSlug,
			...control.textGeneration.titleGeneration,
		}),
		SetTitleGeneration: ({ projectSlug, selection }) => {
			control.setProjectSetting({
				_tag: "titleGeneration",
				selection,
				status: "unverified",
			});
			return { projectSlug, ...control.textGeneration.titleGeneration };
		},
		SetSummaryGeneration: ({ projectSlug, selection }) => {
			control.setProjectSetting({
				_tag: "summaryGeneration",
				selection,
				status: "unverified",
			});
			return { projectSlug, ...control.textGeneration.summaryGeneration };
		},
		SetTerminalKeys: ({ terminalKeys }) => {
			control.setProjectSetting({ _tag: "terminalKeys", terminalKeys });
			return { terminalKeys };
		},
		GetWorktreeCleanupSetting: ({ projectSlug }) => ({
			global: control.worktreeCleanupGlobal,
			...(projectSlug !== undefined && {
				project: control.worktreeCleanupProjects.get(projectSlug) ?? null,
			}),
		}),
		SetWorktreeCleanupSetting: (payload) => {
			if (payload.scope === "global") {
				control.worktreeCleanupGlobal = payload.rules;
				control.setDaemonList("SubscribeDaemonSettings", {
					worktreeCleanup: payload.rules,
				});
				return { global: control.worktreeCleanupGlobal };
			}
			if (payload.override === null)
				control.worktreeCleanupProjects.delete(payload.projectSlug);
			else
				control.worktreeCleanupProjects.set(
					payload.projectSlug,
					payload.override,
				);
			return {
				global: control.worktreeCleanupGlobal,
				project:
					control.worktreeCleanupProjects.get(payload.projectSlug) ?? null,
			};
		},
		SetUsageLimitsSetting: ({ usageLimits }) => {
			control.setDaemonList("SubscribeDaemonSettings", { usageLimits });
			return { usageLimits };
		},
		GetUsageLimitsSetting: () => ({
			usageLimits: {
				autoResume: false,
				autoSwitch: false,
				warnAt: 80,
				order: [],
			},
		}),
		...options.stubs,
	};
	control.projectSlug = pendingProjectSlugs.get(page) ?? control.projectSlug;
	control.catalog = pendingCatalogs.get(page) ?? control.catalog;
	control.avatar = pendingAvatars.get(page) ?? control.avatar;
	pendingAvatars.delete(page);
	subscribeMockDetail(page, (sessionId, envelope) => {
		if (control.hasStream("SubscribeSessionDetail", sessionId))
			control.sendChunk("SubscribeSessionDetail", [envelope], sessionId);
		if (control.hasStream("SubscribeSessionPromptIndex", sessionId))
			control.sendChunk(
				"SubscribeSessionPromptIndex",
				control.initialPromptIndexFrames(sessionId),
				sessionId,
			);
	});
	const projects = pendingProjects.get(page);
	if (projects) control.setProjects(projects);
	const rows = pendingShellRows.get(page);
	if (rows) control.setShellRows(rows);
	const familyRows = pendingFamilyRows.get(page);
	if (familyRows) control.setFamilyRows(familyRows);
	for (const [tag, value] of pendingDaemonLists.get(page) ?? [])
		control.setDaemonList(tag, value);
	for (const setting of pendingProjectSettings.get(page) ?? [])
		control.setProjectSetting(setting);
	pendingProjectSettings.delete(page);
	// The mock is the server, so it answers the redial build check too. Under
	// vite preview /info is the SPA's HTML, so the check would retry forever and
	// a dropped socket would never reconnect. No buildId reads as "dial at once".
	await page.route(
		(url) => url.pathname === "/info",
		(route) => route.fulfill({ json: {} }),
	);
	await page.routeWebSocket(/\/browser-stream/, (ws: WebSocketRoute) => {
		if (control.browserStreamDown) {
			ws.close().catch(() => undefined);
			return;
		}
		const params = new URL(ws.url()).searchParams;
		if (params.get("format") !== control.browserStreamFormat) {
			ws.close({ code: BROWSER_STREAM_STALE, reason: "reload conduit" }).catch(
				() => undefined,
			);
			return;
		}
		const tabId = params.get("tabId") ?? "";
		const viewer = params.get("viewer") ?? "";
		control.browserAttaches.push({ tabId, viewer });
		control.browserViewers.set(ws, tabId);
		for (const message of control.browserSlots.get(tabId)?.values() ?? [])
			ws.send(browserStreamWire(message));
		ws.onMessage((data) => {
			if (typeof data !== "string") return;
			const message = JSON.parse(data);
			// Acks pace the daemon's frames, which the mock doesn't.
			if (message._tag !== "ack")
				control.browserUp.push({ tabId, viewer, message });
		});
		ws.onClose(() => {
			control.browserViewers.delete(ws);
			ws.close().catch(() => undefined);
		});
	});
	await page.routeWebSocket(/\/rpc/, (ws: WebSocketRoute) => {
		const scope = Effect.runSync(Scope.make());
		const onClose = () => control.unregisterSocket(ws);
		// Closing the scope makes the Effect 4 server reply to every pending call
		// with an interrupt. A dropped connection delivers nothing, so mute it.
		let closed = false;
		const cleanup = () => {
			closed = true;
			page.off("close", onClose);
			void Effect.runPromise(Scope.close(scope, Exit.void));
		};
		control.registerSocket(ws, cleanup);
		// A handler turns off Playwright's close forwarding, so finish a
		// page-initiated close here or the page socket stays CLOSING and never redials.
		ws.onClose(() => {
			onClose();
			ws.close().catch(() => undefined);
		});
		page.once("close", onClose);
		const requests = new Map<string, EffectRpcRequest[]>();
		const submissions = new Map<string, Record<string, unknown>>();
		const requestsById = new Map<string, RecordedRpcRequest>();
		const ready = Effect.runPromise(
			serveRpc(socketTable(ws, options, control, requests), (json) =>
				Effect.sync(() => {
					if (closed) return;
					ws.send(json);
					const frame: unknown = JSON.parse(json);
					if (!isRecord(frame) || frame["_tag"] !== "Exit") return;
					const id = String(frame["requestId"]);
					const request = requestsById.get(id);
					requestsById.delete(id);
					if (request) control.onReply?.(request);
					const payload = submissions.get(id);
					submissions.delete(id);
					// Replay a submitted turn after its answer, as the old mock did.
					if (
						payload &&
						isRecord(frame["exit"]) &&
						frame["exit"]["_tag"] === "Success"
					)
						control.onSendMessage?.(payload);
				}),
			).pipe(Scope.provide(scope)),
		);
		control.onConnect?.();
		ws.onMessage(async (data) => {
			if (typeof data !== "string") return;
			const raw: unknown = JSON.parse(data);
			for (const frame of Array.isArray(raw) ? raw : [raw]) {
				if (isEffectRpcRequest(frame)) {
					control.record(frame.tag, frame.payload ?? {});
					requestsById.set(String(frame.id), {
						tag: frame.tag,
						payload: frame.payload ?? {},
					});
					if (frame.tag === "input.submit")
						submissions.set(String(frame.id), frame.payload ?? {});
					const pending = requests.get(frame.tag) ?? [];
					pending.push(frame);
					requests.set(frame.tag, pending);
				} else if (
					isRecord(frame) &&
					frame["_tag"] === "Interrupt" &&
					(typeof frame["requestId"] === "string" ||
						typeof frame["requestId"] === "number")
				)
					control.interruptStream(String(frame["requestId"]), ws);
			}
			const receive = await ready;
			const exit = await Effect.runPromiseExit(receive(data));
			// A frame that races the page closing its socket meets an interrupted server.
			if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
				throw Cause.squash(exit.cause);
		});
	});
	return control;
}

/** Legacy relay-message fixtures share the page's RPC mock and its replayable detail feed. */
export async function ensureMockTranscriptRpc(
	page: Page,
): Promise<RpcMockControl> {
	const control = controls.get(page);
	if (control) return control;
	return mockWsRpc(page, {
		stubs: {
			LoadMoreHistory: ({ sessionId, before }) => ({
				projectSlug: "e2e-replay",
				sessionId,
				...mockDetailPage(page, sessionId, before),
			}),
			ViewSession: () => ({ ok: true }),
			ResolveSession: () => ({
				projectSlug: "e2e-replay",
			}),
			ListDaemonSessions: () => ({
				sessions: [],
				availability: [],
				hasMore: false,
				nextCursor: null,
			}),
			ListArchivedSessions: () => ({
				sessions: [],
				availability: [],
				hasMore: false,
				nextCursor: null,
			}),
		},
	});
}
