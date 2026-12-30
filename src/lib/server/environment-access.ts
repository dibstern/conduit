import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Record as EffectRecord, Predicate, Schema } from "effect";
import type { RpcGroup } from "effect/rpc";
import {
	BROWSER_STREAM_FORMAT,
	BROWSER_STREAM_PATH,
	BrowserStreamAttach,
} from "../contracts/browser.js";
import {
	devicePermissions,
	type EnvironmentAction,
	EnvironmentExchange,
	EnvironmentGrant,
	type EnvironmentManagement,
	type EnvironmentRights,
	instanceReaders,
	serveOrigin,
	TicketRequest,
} from "../contracts/environment.js";
import {
	type EnrollFrom,
	EnrollmentExchange,
} from "../contracts/worker-pool.js";
import type { WsRpcGroup } from "../contracts/ws-rpc.js";
import { WS_PROTOCOL_VERSION } from "../shared-types.js";
import { Challenges, openGrant } from "./enrollment.js";

// An added RPC cannot acquire a remote permission without an explicit decision.
type Method = RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"];
type Scope = keyof EnvironmentRights;
type Permission = "host" | "read" | Scope | readonly Scope[];
const settingsReaders = [
	"administrative",
	"maintenance",
	"providers",
	"diagnostics",
] as const;
export const environmentPermissions: Readonly<Record<Method, Permission>> = {
	AddDraftAttachment: "interactive",
	AddDraftReview: "interactive",
	AddInstance: "providers",
	AnswerQuestion: "interactive",
	CancelCodexLogin: "providers",
	CancelContinuation: "host",
	CancelCursorLogin: "providers",
	CancelSession: "interactive",
	CleanUpWorktreesNow: "maintenance",
	ClearGoal: "host",
	CloseBrowserTab: "previews",
	ClosePty: "terminalWrite",
	CommitHeadMove: "host",
	ConfirmEscalation: "host",
	ContinueSession: "host",
	CountSessionCategories: "administrative",
	CreateMcpToken: "host",
	CreatePty: "terminalWrite",
	CreateSession: "interactive",
	DeleteSession: "interactive",
	DetectProxy: "administrative",
	DismissCutOff: "host",
	DismissEscalation: "host",
	DismissWorkspaceHint: "host",
	ExplainAsk: "host",
	FindFolders: "projects",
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
	GetCodexAuth: "providers",
	GetCommands: "read",
	GetContinuationHandoff: "host",
	GetCursorAuth: "providers",
	GetFileContent: "files",
	GetFileList: "files",
	GetFileTree: "files",
	GetGoalDetails: "host",
	GetHeadBranches: "read",
	GetHeadLog: "host",
	GetInstanceStatus: "host",
	GetInstances: "providers",
	GetMessageSurfacing: "administrative",
	GetModels: "read",
	GetProjects: "host",
	GetResumePlan: "read",
	GetServerTime: "read",
	GetSessionAutoSettleOutlook: "read",
	GetSessionSkills: "read",
	GetSkillContent: "host",
	GetSnapshotBudgetSetting: "host",
	GetStatus: settingsReaders,
	GetSurfacingFeedback: "administrative",
	GetSurfacingLedger: "administrative",
	GetTerminalKeys: "administrative",
	GetTitleGeneration: "host",
	GetToolDetails: "read",
	GetUsageLimitsSetting: "host",
	GetWorktreeCleanupSetting: "administrative",
	InspectSessionWorktrees: "files",
	ListArchivedSessions: "read",
	ListBranches: "files",
	ListDaemonSessions: "read",
	ListMcpTokens: "host",
	ListPtys: "terminalRead",
	ListRecaps: "read",
	ListWorktrees: "files",
	LoadMoreHistory: "read",
	LogoutCodex: "providers",
	LogoutCursor: "providers",
	ManageEnvironment: "manageAccess",
	ManageWorkerPool: "host",
	MarkServer: "host",
	MarkSessionRead: "interactive",
	MarkSessionSeen: "interactive",
	MarkSessionUnread: "interactive",
	MoveSessionWorkspace: "host",
	NavigateBrowserTab: "previews",
	OpenBrowserTab: "previews",
	OpenCodePageTool: "host",
	OpenCodeUseWorktree: "host",
	PauseGoal: "host",
	PreWarmDraft: "interactive",
	PreWarmSession: "interactive",
	PreviewContinuation: "host",
	PreviewHeadMove: "host",
	ProposeCategoryTuning: "administrative",
	PtyInput: "terminalWrite",
	QuotaForAccounts: "diagnostics",
	RejectQuestion: "interactive",
	ReloadProviderSession: "providers",
	RemoveDraftAttachment: "interactive",
	RemoveInstance: "providers",
	RemoveProject: "projects",
	RenameInstance: "providers",
	RenameSession: "host",
	RenameSessionBranch: "host",
	ReplaceCategorySet: "administrative",
	RequestNewWorktree: "host",
	ResizePty: "terminalWrite",
	ResolveClaudeSettings: "administrative",
	ResolveSession: "read",
	ResolveSessionMode: "interactive",
	RespondPermission: "interactive",
	RestartWithConfig: "maintenance",
	ResumeGoal: "host",
	RetryPageBrowserInstall: "maintenance",
	RevokeMcpToken: "host",
	SaveProject: "projects",
	ScanNow: "providers",
	ScoreCategorySet: "administrative",
	SessionDiffDiscard: "sourceControl",
	SessionDiffFile: "files",
	SessionDiffList: "files",
	SessionDiffStage: "sourceControl",
	SetAgent: "interactive",
	SetAutoArchiveSetting: "administrative",
	SetAutoDeleteArchivedSetting: "administrative",
	SetAutoSettleSetting: "administrative",
	SetAvatar: "host",
	SetBrowserDriver: "previews",
	SetBrowserTabAppearance: "previews",
	SetBrowserTools: "administrative",
	SetBrowserViewport: "previews",
	SetClaudeSettings: "administrative",
	SetCursorUsageKeychain: "providers",
	SetDefault: "administrative",
	SetDefaultModel: "administrative",
	SetDefaultPermissionMode: "administrative",
	SetDefaultSessionMode: "administrative",
	SetGoal: "host",
	SetHarnessDefault: "administrative",
	SetHiddenEntries: "administrative",
	SetKeepAwake: "maintenance",
	SetKeepAwakeCommand: "maintenance",
	SetLogLevel: "administrative",
	SetMessagesRead: "host",
	SetPageBrowserPath: "maintenance",
	SetPageTools: "administrative",
	SetPin: "maintenance",
	SetProjectOrder: "projects",
	SetSessionArchived: "interactive",
	SetSessionAutoSettle: "host",
	SetSessionDiffBase: "sourceControl",
	SetSessionJev: "host",
	SetSessionPinned: "interactive",
	SetSessionSettled: "interactive",
	SetSessionTools: "administrative",
	SetSnapshotBudgetSetting: "host",
	SetSurfacingMark: "administrative",
	SetTailscaleServe: "maintenance",
	SetTerminalKeys: "administrative",
	SetSummaryGeneration: "host",
	SetTitleGeneration: "host",
	SetUsageLimitsSetting: "administrative",
	SetWorktreeCleanupSetting: "administrative",
	Shutdown: "maintenance",
	GetActivity: "read",
	BeginDrain: "maintenance",
	CancelDrain: "maintenance",
	CheckDrain: "maintenance",
	SnoozeSession: "interactive",
	StartCodexLogin: "providers",
	StartCursorLogin: "providers",
	StartInstance: "providers",
	StartSideThread: "host",
	StopInstance: "providers",
	StopServer: "previews",
	StopTasks: "host",
	SubscribeAlerts: "read",
	SubscribeApprovals: "interactive",
	SubscribeBrowserTabs: "previews",
	SubscribeDaemonSettings: settingsReaders,
	SubscribeDraftModels: "interactive",
	SubscribeDrafts: "interactive",
	SubscribeInputDraft: "interactive",
	SubscribeInstances: instanceReaders,
	SubscribePageTools: settingsReaders,
	SubscribeProjectSettings: ["interactive", "administrative"],
	SubscribePtys: "terminalRead",
	SubscribeRecaps: "read",
	SubscribeRootTasks: "read",
	SubscribeServerStatus: "read",
	SubscribeSessionDetail: "read",
	SubscribeSessionDiff: "files",
	SubscribeSessionFamily: "read",
	SubscribeSessionPromptIndex: "read",
	SubscribeSessionTodos: "read",
	SubscribeShell: "read",
	SubscribeUsage: "diagnostics",
	SwitchAgent: "host",
	SwitchContextWindow: "interactive",
	SwitchModel: "interactive",
	SwitchPermissionMode: "interactive",
	SwitchVariant: "interactive",
	SyncInputDraft: "interactive",
	UnsnoozeSession: "interactive",
	UpdateInstance: "providers",
	UpdateMessageSurfacing: "administrative",
	ViewSession: "interactive",
	"input.cancel": "interactive",
	"input.sendNow": "interactive",
	"input.submit": "interactive",
};
const Device = Schema.Struct({
	...EnvironmentGrant.fields,
	verifier: Schema.String,
	/** The browser an enrollment was granted to. Invited devices have none. */
	browser: Schema.optional(Schema.String),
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
	// A revoked browser could otherwise enroll again on its own.
	revoked: Schema.optional(
		Schema.Array(
			Schema.Struct({ browser: Schema.String, until: Schema.Number }),
		),
	),
});
type Stored = typeof Stored.Type;
type Invitation = {
	issuer: Device | undefined;
	audience: { origin: string } | { tailnet: string };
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
	return devicePermissions(rights).previews && viewerPath(purpose);
}
export interface PairedAccess {
	readonly grantId: string;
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
function tailnet(origin: string) {
	if (!serveOrigin(origin)) return;
	const parts = new URL(origin).hostname.split(".");
	return parts.length === 4 ? parts.slice(1).join(".") : undefined;
}
export const pairingPaths: ReadonlySet<string> = new Set([
	"/environment/descriptor",
	"/environment/exchange",
	"/environment/enroll",
]);
/** What both sides allow. */
function commonRights(a: EnvironmentRights, b: EnvironmentRights) {
	const [granted, ceiling] = [devicePermissions(a), devicePermissions(b)];
	return devicePermissions(
		EffectRecord.map(granted, (allowed, scope) => allowed && ceiling[scope]),
	);
}
function matchesAudience(audience: Invitation["audience"], origin: string) {
	return "origin" in audience
		? origin === audience.origin
		: tailnet(origin) === audience.tailnet;
}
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
	private readonly challenges = new Challenges();
	private own = "";
	private trust: EnrollFrom | undefined;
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
	/** Survives restarts and new pairings; only a reset replaces it. */
	get environmentId() {
		return this.read("").environmentId;
	}
	bind(origin: string, pinHash: string, trust?: EnrollFrom) {
		this.own = origin;
		this.trust = trust;
		const binding = digest(JSON.stringify([origin, pinHash]));
		const state = this.read(binding);
		if (state.binding !== binding) {
			this.disconnect();
			this.unpair(state, binding);
		}
	}
	/** Drops every device, but remembers which browsers were turned away. */
	private unpair({ environmentId, revoked }: Stored, binding: string) {
		this.save({ environmentId, binding, devices: [], revoked });
	}
	invalidate() {
		this.disconnect();
		if (!this.state && !existsSync(this.file)) return;
		const state = this.read("");
		if (state.binding) this.unpair(state, "");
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
		for (const [key, { issuer }] of this.invitations)
			if (issuer && !this.current(issuer)) this.invitations.delete(key);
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
		const revoked = this.revokedBrowsers();
		if (action.kind === "revoke") {
			const until = device.expiresAt;
			retired.push({ origin: device.origin, until });
			if (device.browser) revoked.push({ browser: device.browser, until });
		}
		this.save({ ...state, devices, retired, revoked });
		return true;
	}
	private invite(
		action: Extract<EnvironmentAction, { kind: "invite" }>,
		host: string,
		issuer: Device | undefined,
	) {
		if (action.origin === host || this.invitations.size >= 64) return;
		const network = tailnet(host);
		let audience: Invitation["audience"];
		if (action.origin === undefined) {
			if (!network) return;
			audience = { tailnet: network };
		} else {
			if (!serveOrigin(action.origin)) return;
			audience = { origin: action.origin };
		}
		const invitation = secret();
		this.invitations.set(digest(invitation), {
			audience,
			issuer,
			rights: action.rights,
			expiresAt: Date.now() + 300_000,
		});
		return invitation;
	}
	/** Undefined when the action is refused. */
	private apply(
		state: Stored,
		action: EnvironmentAction,
		host: string,
		issuer: Device | undefined,
	): { invitation?: string } | undefined {
		switch (action.kind) {
			case "invite": {
				const invitation = this.invite(action, host, issuer);
				return invitation ? { invitation } : undefined;
			}
			case "change":
			case "revoke":
				return this.updateGrant(state, action) ? {} : undefined;
			case "reset":
				this.save({
					...state,
					environmentId: randomUUID(),
					devices: [],
					revoked: [],
				});
				this.disconnect();
				return {};
			case "list":
				return {};
		}
	}
	manage(
		action: EnvironmentAction,
		host: string,
		caller?: PairedAccess,
	): EnvironmentManagement | undefined {
		if (!this.state) return;
		this.expire();
		let issuer: Device | undefined;
		if (caller) {
			// Serve verification can yield between RPC admission and this mutation.
			if (!caller.allows("ManageEnvironment") || action.kind === "reset")
				return;
			issuer = this.state.devices.find((d) => d.grantId === caller.grantId);
			if (!issuer || ("grantId" in action && action.grantId === issuer.grantId))
				return;
		}
		const applied = this.apply(this.state, action, host, issuer);
		if (!applied) return;
		return {
			environmentId: this.state.environmentId,
			origin: host,
			grants: this.state.devices.filter((x) => this.current(x)).map(visible),
			invitation: applied.invitation,
			enrollFrom: this.enrollFrom,
		};
	}
	private revokedBrowsers() {
		return this.state?.revoked?.filter((x) => x.until > Date.now()) ?? [];
	}
	private retiredOrigins() {
		return this.state?.retired?.filter((x) => x.until > Date.now()) ?? [];
	}
	/** Where the worker pool this machine trusts is approved. */
	private get enrollFrom() {
		return this.trust?.origin;
	}
	private knows(state: Stored, origin: string) {
		return (
			origin === this.enrollFrom ||
			state.devices.some((x) => x.origin === origin && this.current(x))
		);
	}
	private admission(
		state: Stored,
		origin: string,
		path: string,
		method: string,
	) {
		const pairing = pairingPaths.has(path);
		if (pairing && method === "POST") return "proof";
		const pairingPreflight = method === "OPTIONS" && pairing;
		const approved =
			this.knows(state, origin) ||
			[...this.invitations.values()].some(
				({ audience }) =>
					("origin" in audience || pairingPreflight) &&
					matchesAudience(audience, origin),
			);
		return approved ? "approved" : "denied";
	}
	private pair(state: Stored, origin: string, data: unknown, path: string) {
		if (
			!Schema.is(EnvironmentExchange)(data) ||
			data.environmentId !== state.environmentId
		)
			return;
		const key = digest(data.invitation),
			invite = this.invitations.get(key);
		if (!invite || !matchesAudience(invite.audience, origin)) return;
		// Validate the invitation before disclosing the protocol. Only exchange consumes it.
		if (path === "/environment/descriptor") return {};
		this.invitations.delete(key);
		return this.mint(state, origin, invite.rights, data.previousCredential);
	}
	/** Saves a new device in place of the one this browser held before. */
	private mint(
		state: Stored,
		origin: string,
		rights: EnvironmentRights,
		previousCredential: string | undefined,
		browser?: string,
	) {
		const credential = secret();
		const device: Device = {
			grantId: randomUUID(),
			origin,
			rights,
			expiresAt: Date.now() + 90 * 86400000,
			version: 1,
			verifier: digest(credential),
			browser,
		};
		const previous = previousCredential && digest(previousCredential);
		const devices = state.devices.filter(
			(x) =>
				this.current(x) &&
				!(x.origin === origin && x.verifier === previous) &&
				!(browser && x.browser === browser),
		);
		this.save({ ...state, devices: [...devices, device] });
		return { ...visible(device), credential };
	}
	/** Null when refused, so the trusted app can read the denial. */
	private enroll(state: Stored, trust: EnrollFrom, data: unknown) {
		if (!Schema.is(EnrollmentExchange)(data)) return null;
		const grant = openGrant(trust.key, data.grant);
		if (!grant) return null;
		const { browser, rights, ...bound } = grant;
		if (
			!isDeepStrictEqual(bound, {
				purpose: "conduit.enroll.v1",
				environmentId: state.environmentId,
				worker: this.own,
				app: trust.origin,
				challenge: digest(data.challenge),
			}) ||
			this.revokedBrowsers().some((x) => x.browser === browser) ||
			// Last, because it uses the challenge up.
			!this.challenges.take(data.challenge)
		)
			return null;
		return this.mint(
			state,
			trust.origin,
			commonRights(rights, trust.rights),
			undefined,
			browser,
		);
	}
	private prove(state: Stored, origin: string, data: unknown, path: string) {
		const trust = this.trust?.origin === origin ? this.trust : undefined;
		if (path === "/environment/enroll")
			return trust && { challenge: this.challenges.issue() };
		if (trust && Predicate.hasProperty(data, "grant"))
			return this.enroll(state, trust, data);
		return this.pair(state, origin, data, path);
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

		const descriptor = {
			environmentId: state.environmentId,
			protocolVersion: WS_PROTOCOL_VERSION,
		};
		const admission = this.admission(state, origin, path, method);
		if (admission === "denied") return this.denial(origin, method);
		if (method === "OPTIONS") return {};
		if (method === "GET" && path === "/environment/descriptor")
			return descriptor;
		if (method !== "POST") return;
		const response =
			admission === "proof"
				? this.prove(state, origin, data, path)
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
			grantId: device.grantId,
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
	if (required === "host" || required === "read") return required === "read";
	const resolved = devicePermissions(rights);
	return typeof required === "string"
		? resolved[required]
		: required.some((scope) => resolved[scope]);
}
