import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import type { RpcGroup } from "effect/rpc";
import {
	BROWSER_STREAM_FORMAT,
	BROWSER_STREAM_PATH,
	BrowserStreamAttach,
} from "../contracts/browser.js";
import {
	type EnvironmentAction,
	EnvironmentExchange,
	EnvironmentGrant,
	type EnvironmentManagement,
	type EnvironmentRights,
	TicketRequest,
} from "../contracts/environment.js";
import type { WsRpcGroup } from "../contracts/ws-rpc.js";
import { WS_PROTOCOL_VERSION } from "../shared-types.js";

// An added RPC cannot acquire a remote permission without an explicit decision.
type Method = RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"];
type Permission = "host" | "read" | keyof EnvironmentRights;
export const environmentPermissions: Readonly<Record<Method, Permission>> = {
	AddDraftAttachment: "interactive",
	AddDraftReview: "interactive",
	AddInstance: "administrative",
	AnswerQuestion: "interactive",
	CancelCodexLogin: "administrative",
	CancelContinuation: "host",
	CancelCursorLogin: "administrative",
	CancelSession: "interactive",
	CleanUpWorktreesNow: "administrative",
	ClearGoal: "host",
	CloseBrowserTab: "interactive",
	ClosePty: "interactive",
	CommitHeadMove: "host",
	ConfirmEscalation: "host",
	ContinueSession: "host",
	CountSessionCategories: "administrative",
	CreateMcpToken: "host",
	CreatePty: "interactive",
	CreateSession: "interactive",
	DeleteSession: "interactive",
	DetectProxy: "administrative",
	DismissCutOff: "host",
	DismissEscalation: "host",
	DismissWorkspaceHint: "host",
	ExplainAsk: "host",
	FindFolders: "administrative",
	ForkSession: "host",
	GenerateGoalSummary: "host",
	GenerateRecap: "interactive",
	GetAgents: "read",
	GetAutoArchiveSetting: "host",
	GetAutoDeleteArchivedSetting: "host",
	GetAutoSettleSetting: "host",
	GetAvatar: "host",
	GetCategorySet: "administrative",
	GetClaudeSettings: "administrative",
	GetCodexAuth: "administrative",
	GetCommands: "read",
	GetContinuationHandoff: "host",
	GetCursorAuth: "administrative",
	GetFileContent: "interactive",
	GetFileList: "interactive",
	GetFileTree: "interactive",
	GetGoalDetails: "host",
	GetHeadBranches: "read",
	GetHeadLog: "host",
	GetInstanceStatus: "host",
	GetInstances: "administrative",
	GetMessageSurfacing: "administrative",
	GetModels: "read",
	GetProjects: "host",
	GetResumePlan: "read",
	GetServerTime: "read",
	GetSessionAutoSettleOutlook: "read",
	GetSessionSkills: "read",
	GetSkillContent: "host",
	GetSnapshotBudgetSetting: "host",
	GetStatus: "administrative",
	GetSurfacingFeedback: "administrative",
	GetSurfacingLedger: "administrative",
	GetTerminalKeys: "administrative",
	GetTitleGeneration: "host",
	GetToolDetails: "read",
	GetUsageLimitsSetting: "host",
	GetWorktreeCleanupSetting: "administrative",
	InspectSessionWorktrees: "interactive",
	ListArchivedSessions: "read",
	ListBranches: "interactive",
	ListDaemonSessions: "read",
	ListMcpTokens: "host",
	ListPtys: "interactive",
	ListRecaps: "read",
	ListWorktrees: "interactive",
	LoadMoreHistory: "read",
	LogoutCodex: "administrative",
	LogoutCursor: "administrative",
	ManageEnvironment: "host",
	MarkServer: "host",
	MarkSessionRead: "interactive",
	MarkSessionSeen: "interactive",
	MarkSessionUnread: "interactive",
	MoveSessionWorkspace: "host",
	NavigateBrowserTab: "interactive",
	OpenBrowserTab: "interactive",
	OpenCodePageTool: "host",
	OpenCodeUseWorktree: "host",
	PauseGoal: "host",
	PreWarmDraft: "interactive",
	PreWarmSession: "interactive",
	PreviewContinuation: "host",
	PreviewHeadMove: "host",
	ProposeCategoryTuning: "administrative",
	PtyInput: "interactive",
	QuotaForAccounts: "administrative",
	RejectQuestion: "interactive",
	ReloadProviderSession: "administrative",
	RemoveDraftAttachment: "interactive",
	RemoveInstance: "administrative",
	RemoveProject: "administrative",
	RenameInstance: "administrative",
	RenameSession: "host",
	RenameSessionBranch: "host",
	ReplaceCategorySet: "administrative",
	RequestNewWorktree: "host",
	ResizePty: "interactive",
	ResolveClaudeSettings: "administrative",
	ResolveSession: "read",
	ResolveSessionMode: "interactive",
	RespondPermission: "interactive",
	RestartWithConfig: "administrative",
	ResumeGoal: "host",
	RetryPageBrowserInstall: "administrative",
	RevokeMcpToken: "host",
	SaveProject: "administrative",
	ScanNow: "administrative",
	ScoreCategorySet: "administrative",
	SessionDiffDiscard: "interactive",
	SessionDiffFile: "interactive",
	SessionDiffList: "interactive",
	SessionDiffStage: "interactive",
	SetAgent: "interactive",
	SetAutoArchiveSetting: "administrative",
	SetAutoDeleteArchivedSetting: "administrative",
	SetAutoSettleSetting: "administrative",
	SetAvatar: "host",
	SetBrowserDriver: "interactive",
	SetBrowserTabAppearance: "interactive",
	SetBrowserTools: "administrative",
	SetBrowserViewport: "interactive",
	SetClaudeSettings: "administrative",
	SetCursorUsageKeychain: "administrative",
	SetDefault: "administrative",
	SetDefaultModel: "administrative",
	SetDefaultPermissionMode: "administrative",
	SetDefaultSessionMode: "administrative",
	SetGoal: "host",
	SetHarnessDefault: "administrative",
	SetHiddenEntries: "administrative",
	SetKeepAwake: "administrative",
	SetKeepAwakeCommand: "administrative",
	SetLogLevel: "administrative",
	SetMessagesRead: "host",
	SetPageBrowserPath: "administrative",
	SetPageTools: "administrative",
	SetPin: "administrative",
	SetProjectOrder: "administrative",
	SetSessionArchived: "interactive",
	SetSessionAutoSettle: "host",
	SetSessionDiffBase: "interactive",
	SetSessionJev: "host",
	SetSessionPinned: "interactive",
	SetSessionSettled: "interactive",
	SetSessionTools: "administrative",
	SetSnapshotBudgetSetting: "host",
	SetSurfacingMark: "administrative",
	SetTailscaleServe: "administrative",
	SetTerminalKeys: "administrative",
	SetTitleGeneration: "host",
	SetUsageLimitsSetting: "administrative",
	SetWorktreeCleanupSetting: "administrative",
	Shutdown: "administrative",
	SnoozeSession: "interactive",
	StartCodexLogin: "administrative",
	StartCursorLogin: "administrative",
	StartInstance: "administrative",
	StartSideThread: "host",
	StopInstance: "administrative",
	StopServer: "interactive",
	StopTasks: "host",
	SubscribeAlerts: "read",
	SubscribeApprovals: "interactive",
	SubscribeBrowserTabs: "interactive",
	SubscribeDaemonSettings: "administrative",
	SubscribeDraftModels: "interactive",
	SubscribeDrafts: "interactive",
	SubscribeInputDraft: "interactive",
	SubscribeInstances: "interactive",
	SubscribePageTools: "administrative",
	SubscribeProjectSettings: "interactive",
	SubscribePtys: "interactive",
	SubscribeRecaps: "read",
	SubscribeServerStatus: "read",
	SubscribeSessionDetail: "read",
	SubscribeSessionDiff: "interactive",
	SubscribeSessionFamily: "read",
	SubscribeSessionPromptIndex: "read",
	SubscribeSessionTodos: "read",
	SubscribeShell: "read",
	SubscribeUsage: "administrative",
	SwitchAgent: "host",
	SwitchContextWindow: "interactive",
	SwitchModel: "interactive",
	SwitchPermissionMode: "interactive",
	SwitchVariant: "interactive",
	SyncInputDraft: "interactive",
	UnsnoozeSession: "interactive",
	UpdateInstance: "administrative",
	UpdateMessageSurfacing: "administrative",
	ViewSession: "interactive",
	"input.cancel": "interactive",
	"input.sendNow": "interactive",
	"input.submit": "interactive",
};
const Device = Schema.Struct({
	...EnvironmentGrant.fields,
	verifier: Schema.String,
});
type Device = typeof Device.Type;
const Stored = Schema.Struct({
	environmentId: Schema.String.pipe(Schema.check(Schema.isUUID())),
	binding: Schema.String,
	devices: Schema.Array(Device),
	// Permit the browser to observe a denial after its last grant was revoked.
	retired: Schema.optional(
		Schema.Array(
			Schema.Struct({ origin: Schema.String, until: Schema.Number }),
		),
	),
});
type Stored = typeof Stored.Type;
type Invitation = {
	origin: string;
	rights: EnvironmentRights;
	expiresAt: number;
};
type Pending = { device: Device; expiresAt: number; purpose: string };

const resourcePattern =
	/^\/environment\/(attachment|page)\/([A-Za-z0-9_-][A-Za-z0-9_.-]*)\/([a-f0-9]{64})(?:\/([A-Za-z0-9_.-]+))?$/;
export function parseResource(path: string) {
	const match = resourcePattern.exec(path);
	if (!match) return;
	const [, kind, slug, hash, build] = match;
	if (!slug || !hash) return;
	if (kind === "attachment" && !build) return { kind, slug, hash } as const;
	if (kind === "page" && build) return { kind, slug, hash, build } as const;
	return undefined;
}
function viewerPath(path: string) {
	if (!path.startsWith(`${BROWSER_STREAM_PATH}?`)) return false;
	const params = new URL(path, "https://localhost").searchParams;
	const attach = Object.fromEntries(params);
	return (
		params.size === 3 &&
		Schema.is(BrowserStreamAttach)(attach) &&
		attach.format === BROWSER_STREAM_FORMAT
	);
}
function canIssue(purpose: string, rights: EnvironmentRights) {
	if (purpose === "rpc" || parseResource(purpose)) return true;
	return rights.interactive && viewerPath(purpose);
}
export interface PairedAccess {
	readonly current: () => boolean;
	readonly allows: (name: string) => boolean;
	readonly administrative: boolean;
	readonly register: (invalidate: () => void) => boolean;
	readonly release: () => void;
}
const digest = (value: string) =>
	createHash("sha256").update(value).digest("base64url");
const secret = () => randomBytes(32).toString("base64url");
const visible = ({ grantId, origin, rights, version, expiresAt }: Device) => ({
	grantId,
	origin,
	rights,
	version,
	expiresAt,
});
const isServeOrigin = (value: string) =>
	URL.canParse(value) &&
	value === new URL(value).origin &&
	value.startsWith("https://") &&
	new URL(value).hostname.endsWith(".ts.net");
function purgeExpired(map: Map<string, { expiresAt: number }>) {
	for (const [key, item] of map)
		if (item.expiresAt <= Date.now()) map.delete(key);
}

/** One writer under the daemon store lease. Redemption and registration have
 * no async boundary between checking the grant and consuming the capability. */
export class EnvironmentAccess {
	private readonly file: string;
	private state: Stored | undefined;
	private readonly invitations = new Map<string, Invitation>();
	private readonly pending = new Map<string, Pending>();
	private readonly clients = new Map<() => void, Device>();
	constructor(dir: string) {
		this.file = join(dir, "environment-access.json");
	}
	private save(next: Stored) {
		const tmp = `${this.file}.${randomUUID()}.new`;
		writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
		renameSync(tmp, this.file);
		this.state = next;
		for (const [key, pending] of this.pending)
			if (!this.current(pending.device)) this.pending.delete(key);
		this.expire();
	}
	private read(binding: string) {
		if (!this.state) {
			if (!existsSync(this.file))
				this.save({ environmentId: randomUUID(), binding, devices: [] });
			this.state = Schema.decodeUnknownSync(Schema.fromJsonString(Stored))(
				readFileSync(this.file, "utf8"),
			);
		}
		return this.state;
	}
	bind(origin: string, pinHash: string) {
		const binding = digest(JSON.stringify([origin, pinHash]));
		const state = this.read(binding);
		if (state.binding !== binding) {
			this.disconnect();
			this.save({ environmentId: state.environmentId, binding, devices: [] });
		}
	}
	invalidate() {
		this.disconnect();
		if (!this.state && !existsSync(this.file)) return;
		const state = this.read("");
		if (state.binding)
			this.save({
				environmentId: state.environmentId,
				binding: "",
				devices: [],
			});
	}
	disconnect() {
		this.invitations.clear();
		this.pending.clear();
		for (const close of this.clients.keys()) close();
		this.clients.clear();
	}
	get connected() {
		return this.clients.size > 0;
	}
	private current(device: Device) {
		return (
			device.expiresAt > Date.now() &&
			this.state?.devices.includes(device) === true
		);
	}
	expire() {
		purgeExpired(this.pending);
		purgeExpired(this.invitations);
		for (const [close, device] of this.clients)
			if (!this.current(device)) {
				this.clients.delete(close);
				close();
			}
	}
	private updateGrant(
		state: Stored,
		action: Extract<EnvironmentAction, { kind: "change" | "revoke" }>,
	) {
		const device = state.devices.find((x) => x.grantId === action.grantId);
		if (!device || !this.current(device)) return;
		const devices = state.devices.filter((x) => x !== device);
		if (action.kind === "change")
			devices.push({
				...device,
				rights: action.rights,
				version: device.version + 1,
			});
		const retired = this.retiredOrigins().filter(
			(x) => x.origin !== device.origin,
		);
		if (action.kind === "revoke")
			retired.push({ origin: device.origin, until: device.expiresAt });
		this.save({ ...state, devices, retired });
		return true;
	}
	private invite(
		action: Extract<EnvironmentAction, { kind: "invite" }>,
		host: string,
	) {
		if (
			!isServeOrigin(action.origin) ||
			action.origin === host ||
			this.invitations.size >= 64
		)
			return;
		const invitation = secret();
		this.invitations.set(digest(invitation), {
			origin: action.origin,
			rights: action.rights,
			expiresAt: Date.now() + 300_000,
		});
		return invitation;
	}
	manage(
		action: EnvironmentAction,
		host: string,
	): EnvironmentManagement | undefined {
		if (!this.state) return;
		this.expire();
		let invitation: string | undefined;
		switch (action.kind) {
			case "invite": {
				invitation = this.invite(action, host);
				if (!invitation) return;
				break;
			}
			case "change":
			case "revoke": {
				if (!this.updateGrant(this.state, action)) return;
				break;
			}
			case "reset":
				this.save({ ...this.state, environmentId: randomUUID(), devices: [] });
				this.disconnect();
				break;
			case "list":
				break;
		}
		return {
			environmentId: this.state.environmentId,
			origin: host,
			grants: this.state.devices.filter((x) => this.current(x)).map(visible),
			invitation,
		};
	}
	private retiredOrigins() {
		return this.state?.retired?.filter((x) => x.until > Date.now()) ?? [];
	}
	private approved(origin: string) {
		return (
			[...this.invitations.values()].some((x) => x.origin === origin) ||
			this.state?.devices.some((x) => x.origin === origin && this.current(x))
		);
	}
	private exchange(state: Stored, origin: string, data: unknown) {
		if (
			!Schema.is(EnvironmentExchange)(data) ||
			data.environmentId !== state.environmentId
		)
			return;
		const key = digest(data.invitation),
			invite = this.invitations.get(key);
		if (!invite || invite.origin !== origin) return;
		this.invitations.delete(key);
		const credential = secret();
		const device = {
			grantId: randomUUID(),
			origin,
			rights: invite.rights,
			expiresAt: Date.now() + 90 * 86400000,
			version: 1,
			verifier: digest(credential),
		};
		const previous = data.previousCredential && digest(data.previousCredential);
		const devices = state.devices.filter(
			(x) =>
				this.current(x) && !(x.origin === origin && x.verifier === previous),
		);
		this.save({ ...state, devices: [...devices, device] });
		return { ...visible(device), credential };
	}
	private issueTicket(state: Stored, origin: string, data: unknown) {
		if (
			!Schema.is(TicketRequest)(data) ||
			data.environmentId !== state.environmentId
		)
			return;
		const verifier = digest(data.credential);
		const device = state.devices.find(
			(x) => x.origin === origin && x.verifier === verifier,
		);
		if (!device || !this.current(device)) return null;
		if (!canIssue(data.purpose, device.rights)) return;
		if (this.pending.size >= 512) return;
		const ticket = secret();
		this.pending.set(digest(ticket), {
			device,
			purpose: data.purpose,
			expiresAt: Date.now() + 15000,
		});
		return { ...visible(device), ticket };
	}

	request(origin: string, path: string, method: string, data: unknown) {
		this.expire();
		const state = this.state;
		if (!state) return;
		if (!this.approved(origin)) return this.denial(origin, method);
		const descriptor = {
			environmentId: state.environmentId,
			protocolVersion: WS_PROTOCOL_VERSION,
		};
		if (method === "OPTIONS") return {};
		if (method === "GET" && path === "/environment/descriptor")
			return descriptor;
		if (method !== "POST") return;

		const response =
			path === "/environment/exchange"
				? this.exchange(state, origin, data)
				: this.issueTicket(state, origin, data);
		return response ? { ...descriptor, ...response } : response;
	}
	private denial(origin: string, method: string) {
		if (!this.retiredOrigins().some((x) => x.origin === origin)) return;
		return method === "OPTIONS" ? {} : null;
	}
	consume(
		origin: string,
		ticket: string,
		purpose: string,
	): PairedAccess | undefined {
		const key = digest(ticket);
		const pending = this.pending.get(key);
		if (
			!pending ||
			pending.device.origin !== origin ||
			pending.purpose !== purpose
		)
			return;
		this.pending.delete(key);
		const { device, expiresAt } = pending;
		if (expiresAt <= Date.now() || !this.current(device)) return;
		return this.connection(device, expiresAt);
	}
	private connection(device: Device, expiresAt: number): PairedAccess {
		let invalidate: (() => void) | undefined;
		const current = () => this.current(device) && expiresAt > Date.now();
		return {
			current,
			administrative: device.rights.administrative,
			register: (close) => {
				if (!current() || invalidate) return false;
				invalidate = close;
				this.clients.set(close, device);
				return true;
			},
			release: () => {
				if (invalidate) this.clients.delete(invalidate);
			},
			allows: (name) => {
				if (
					!invalidate ||
					!this.clients.has(invalidate) ||
					!this.current(device)
				)
					return false;
				return permitted(device.rights, name);
			},
		};
	}
}

function permitted(rights: EnvironmentRights, name: string) {
	if (!Object.hasOwn(environmentPermissions, name)) return false;
	const required = environmentPermissions[name as Method];
	if (
		(name === "SubscribeInstances" || name === "SubscribeProjectSettings") &&
		rights.administrative
	)
		return true;
	return required === "read" || (required !== "host" && rights[required]);
}
