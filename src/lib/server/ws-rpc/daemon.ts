import { Effect, Stream } from "effect";
import { type SetPinRejected, WsRpcError } from "../../contracts/ws-rpc.js";
import type { WsRpcHandlerMap } from "./shared.js";

const daemonRequired = (operation: string) =>
	Effect.fail(new WsRpcError({ message: `${operation} requires daemon mode` }));

export const subscribeDaemonSettings = () =>
	Stream.fromEffect(daemonRequired("SubscribeDaemonSettings"));

export const daemonOnlyHandlers = {
	SetAutoSettleSetting: (_request) => daemonRequired("SetAutoSettleSetting"),
	SetAutoArchiveSetting: (_request) => daemonRequired("SetAutoArchiveSetting"),
	SetAutoDeleteArchivedSetting: (_request) =>
		daemonRequired("SetAutoDeleteArchivedSetting"),
	SetUsageLimitsSetting: (_request) => daemonRequired("SetUsageLimitsSetting"),
	SetSnapshotBudgetSetting: (_request) =>
		daemonRequired("SetSnapshotBudgetSetting"),
	SetWorktreeCleanupSetting: (_request) =>
		daemonRequired("SetWorktreeCleanupSetting"),
	GetMessageSurfacing: (_request) => daemonRequired("GetMessageSurfacing"),
	UpdateMessageSurfacing: (_request) =>
		daemonRequired("UpdateMessageSurfacing"),
	SetProjectOrder: (_request) => daemonRequired("SetProjectOrder"),
	GetStatus: (_request) => daemonRequired("GetStatus"),
	GetServerTime: (_request) => daemonRequired("GetServerTime"),
	ManageEnvironment: (_request) => daemonRequired("ManageEnvironment"),
	ManageWorkerPool: (_request) => daemonRequired("ManageWorkerPool"),
	SetPin: (_request): Effect.Effect<never, WsRpcError | SetPinRejected> =>
		daemonRequired("SetPin"),
	SetKeepAwake: (_request) => daemonRequired("SetKeepAwake"),
	SetKeepAwakeCommand: (_request) => daemonRequired("SetKeepAwakeCommand"),
	SetTailscaleServe: (_request) => daemonRequired("SetTailscaleServe"),
	SetPageTools: (_request) => daemonRequired("SetPageTools"),
	SetBrowserTools: (_request) => daemonRequired("SetBrowserTools"),
	SetSessionTools: (_request) => daemonRequired("SetSessionTools"),
	SetPageBrowserPath: (_request) => daemonRequired("SetPageBrowserPath"),
	RetryPageBrowserInstall: (_request) =>
		daemonRequired("RetryPageBrowserInstall"),
	Shutdown: (_request) => daemonRequired("Shutdown"),
	GetActivity: (_request) => daemonRequired("GetActivity"),
	BeginDrain: (_request) => daemonRequired("BeginDrain"),
	CancelDrain: (_request) => daemonRequired("CancelDrain"),
	CheckDrain: (_request) => daemonRequired("CheckDrain"),
	SetAgent: (_request) => daemonRequired("SetAgent"),
	RestartWithConfig: (_request) => daemonRequired("RestartWithConfig"),
	GetInstances: (_request) => daemonRequired("GetInstances"),
	GetCursorAuth: (_request) => daemonRequired("GetCursorAuth"),
	StartCursorLogin: (_request) => daemonRequired("StartCursorLogin"),
	CancelCursorLogin: (_request) => daemonRequired("CancelCursorLogin"),
	LogoutCursor: (_request) => daemonRequired("LogoutCursor"),
	GetCodexAuth: (_request) => daemonRequired("GetCodexAuth"),
	StartCodexLogin: (_request) => daemonRequired("StartCodexLogin"),
	CancelCodexLogin: (_request) => daemonRequired("CancelCodexLogin"),
	LogoutCodex: (_request) => daemonRequired("LogoutCodex"),
	GetInstanceStatus: (_request) => daemonRequired("GetInstanceStatus"),
	OpenCodeUseWorktree: (_request) => daemonRequired("OpenCodeUseWorktree"),
	OpenCodePageTool: (_request) => daemonRequired("OpenCodePageTool"),
	MarkServer: (_request) => daemonRequired("MarkServer"),
	CreateMcpToken: (_request) => daemonRequired("CreateMcpToken"),
	ListMcpTokens: (_request) => daemonRequired("ListMcpTokens"),
	RevokeMcpToken: (_request) => daemonRequired("RevokeMcpToken"),
	ResolveSessionMode: (_request) => daemonRequired("ResolveSessionMode"),
	SetTerminalKeys: (_request) => daemonRequired("SetTerminalKeys"),
	GetTerminalKeys: (_request) => daemonRequired("GetTerminalKeys"),
	GetCategorySet: (_request) => daemonRequired("GetCategorySet"),
	CountSessionCategories: (_request) =>
		daemonRequired("CountSessionCategories"),
	GetSurfacingFeedback: (_request) => daemonRequired("GetSurfacingFeedback"),
	GetSurfacingLedger: (_request) => daemonRequired("GetSurfacingLedger"),
	ScoreCategorySet: (_request) => daemonRequired("ScoreCategorySet"),
	ProposeCategoryTuning: (_request) => daemonRequired("ProposeCategoryTuning"),
	ReplaceCategorySet: (_request) => daemonRequired("ReplaceCategorySet"),
	OpenBrowserTab: (_request) => daemonRequired("OpenBrowserTab"),
	CloseBrowserTab: (_request) => daemonRequired("CloseBrowserTab"),
	SetBrowserDriver: (_request) => daemonRequired("SetBrowserDriver"),
	NavigateBrowserTab: (_request) => daemonRequired("NavigateBrowserTab"),
	SetBrowserTabAppearance: (_request) =>
		daemonRequired("SetBrowserTabAppearance"),
	SetBrowserViewport: (_request) => daemonRequired("SetBrowserViewport"),
} satisfies Pick<
	WsRpcHandlerMap,
	| "SetAutoSettleSetting"
	| "SetAutoArchiveSetting"
	| "SetAutoDeleteArchivedSetting"
	| "SetUsageLimitsSetting"
	| "SetSnapshotBudgetSetting"
	| "SetWorktreeCleanupSetting"
	| "GetMessageSurfacing"
	| "UpdateMessageSurfacing"
	| "SetProjectOrder"
	| "GetStatus"
	| "GetServerTime"
	| "ManageEnvironment"
	| "ManageWorkerPool"
	| "SetPin"
	| "SetKeepAwake"
	| "SetKeepAwakeCommand"
	| "SetTailscaleServe"
	| "SetPageTools"
	| "SetBrowserTools"
	| "SetSessionTools"
	| "SetPageBrowserPath"
	| "RetryPageBrowserInstall"
	| "Shutdown"
	| "GetActivity"
	| "BeginDrain"
	| "CancelDrain"
	| "CheckDrain"
	| "SetAgent"
	| "RestartWithConfig"
	| "GetInstances"
	| "GetCursorAuth"
	| "StartCursorLogin"
	| "CancelCursorLogin"
	| "LogoutCursor"
	| "GetCodexAuth"
	| "StartCodexLogin"
	| "CancelCodexLogin"
	| "LogoutCodex"
	| "GetInstanceStatus"
	| "OpenCodeUseWorktree"
	| "OpenCodePageTool"
	| "MarkServer"
	| "CreateMcpToken"
	| "ListMcpTokens"
	| "RevokeMcpToken"
	| "ResolveSessionMode"
	| "SetTerminalKeys"
	| "GetTerminalKeys"
	| "GetCategorySet"
	| "CountSessionCategories"
	| "GetSurfacingFeedback"
	| "GetSurfacingLedger"
	| "ScoreCategorySet"
	| "ProposeCategoryTuning"
	| "ReplaceCategorySet"
	| "OpenBrowserTab"
	| "CloseBrowserTab"
	| "SetBrowserDriver"
	| "NavigateBrowserTab"
	| "SetBrowserTabAppearance"
	| "SetBrowserViewport"
>;
