import { isAbsolute, join } from "node:path";
import {
	Clock,
	Context,
	Deferred,
	Effect,
	Layer,
	Option,
	PubSub,
	Queue,
	Ref,
	Semaphore,
	Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { hashPin } from "../../../auth.js";
import { AccountChangeRejected } from "../../../contracts/account.js";
import {
	getProviderDriver,
	PROVIDER_DRIVERS,
	PROVIDER_SESSION_CAPABILITIES,
} from "../../../contracts/provider-instance.js";
import {
	SCRATCH_FOLDER,
	SCRATCH_PROJECT_SLUG,
} from "../../../contracts/scratch-project.js";
import { WorkspaceMoveError } from "../../../contracts/session-workspace.js";
import { DEFAULT_TERMINAL_KEYS } from "../../../contracts/terminal-keys.js";
import {
	type Alert,
	ProjectSaveRejected,
	SetPinRejected,
	WsRpcError,
} from "../../../contracts/ws-rpc.js";
import {
	loadRecentProjects,
	syncRecentProjects,
} from "../../../daemon/config-persistence.js";
import {
	loadGlobalSettings,
	saveGlobalSettings,
} from "../../../daemon/global-settings.js";
import { getRecent } from "../../../daemon/recent-projects.js";
import { SERVER_BUILD_ID } from "../../../env.js";
import { formatErrorDetail } from "../../../errors.js";
import { getLogLevel } from "../../../logger.js";
import { PersistenceStore } from "../../../persistence/effect/live.js";
import {
	makeReadQueryEffect,
	ReadQueryEffectTag,
} from "../../../persistence/effect/read-query-effect.js";
import { CodexAccountResources } from "../../../provider/codex/codex-account-resources.js";
import { answerConduitTool } from "../../../provider/conduit-tools.js";
import { CursorAccountResources } from "../../../provider/cursor/cursor-account-resources.js";
import {
	getRestartAvailable,
	isServerSupervised,
} from "../../../server/build-update.js";
import { daemonSettingsSetters } from "../../../server/ws-rpc/settings.js";
import {
	BrowserRpcConnectionsTag,
	type DaemonRpcHandlers,
	RpcCaller,
	RpcPinChangeResponse,
	wsRpcHandlers,
} from "../../../server/ws-rpc.js";
import { WS_PROTOCOL_VERSION } from "../../../shared-types.js";
import { getVersion } from "../../../version.js";
import { PortWatcher } from "../../persistence/Services/port-watcher.js";
import {
	AlertsTag,
	subscribeAlerts,
} from "../../project-services/Services/alerts.js";
import { subscribeEveryProjectApprovals } from "../../project-services/Services/approvals-subscription.js";
import { makeCategoryTuning } from "../../project-services/Services/category-tuning.js";
import { findFolders } from "../../project-services/Services/directory-listing-service.js";
import {
	InputDraftsTag,
	makeInputDrafts,
} from "../../project-services/Services/input-drafts.js";
import { syncGlobalSetting } from "../../project-services/Services/project-settings.js";
import { SessionEventBusTag } from "../../project-services/Services/session-event-bus.js";
import { setDefaultAgent } from "../../project-services/Services/session-overrides-state.js";
import { SessionWorkspaceTag } from "../../project-services/Services/session-workspace.js";
import {
	readSessionCategoryCounts,
	readSurfacingFeedback,
} from "../../project-services/Services/surfacing-feedback.js";
import { AuthManagerTag } from "../../server/Layers/auth-middleware.js";
import { AccountDirectory } from "../Services/account-directory.js";
import { Admission, Draining, DrainNotCurrent } from "../Services/admission.js";
import {
	BrowserTabs,
	type BrowserTabsShape,
} from "../Services/browser-tabs.js";
import { CategorySet } from "../Services/category-set.js";
import type { DaemonConfigFile } from "../Services/daemon-config-file.js";
import { DaemonHandleTag } from "../Services/daemon-handle.js";
import { DaemonEvent, DaemonEventBusTag } from "../Services/daemon-pubsub.js";
import {
	findOpenCodeSession,
	listArchivedSessions,
	listDaemonSessions,
	resolveDaemonOpenCodeSession,
	resolveDaemonSession,
} from "../Services/daemon-session-reader.js";
import {
	DaemonSettings,
	publicDaemonSettingsChanges,
} from "../Services/daemon-settings.js";
import { DaemonStateTag } from "../Services/daemon-state.js";
import { FolderTimeline } from "../Services/folder-timeline.js";
import type { InstanceHealthCheckTag } from "../Services/instance-health-service.js";
import {
	addInstance,
	applyAccountChange,
	discoverInstances,
	discoverInstancesFor,
	getInstance,
	getInstances,
	type InstanceConfigWriteLockTag,
	type InstanceManagerStateTag,
	type PollerFibersTag,
	removeInstance,
	startHealthPoller,
	updateInstance,
} from "../Services/instance-manager-service.js";
import { KeeperLink, ShutdownSignalTag } from "../Services/keeper-link.js";
import { McpAccess, type McpAccessError } from "../Services/mcp-access.js";
import {
	isSurfacingLoopback,
	MessageSurfacingSettings,
} from "../Services/message-surfacing-settings.js";
import { OpenCodeInstancesTag } from "../Services/opencode-instances-service.js";
import { PageBrowserInstall } from "../Services/page-browser-install.js";
import { persistenceStoreContext } from "../Services/project-read-database.js";
import {
	allProjects,
	broadcastProjectList,
	type ProjectRegistryTag,
	type ProjectRegistryWriteLockTag,
	ProjectSaveLockTag,
	projectInfos,
	projectOrder,
	removeProjectFromEffectRegistry,
	reorderProjects,
	resolveSessionMode,
} from "../Services/project-registry-service.js";
import { ProjectServices } from "../Services/project-services.js";
import { ProviderAdapters } from "../Services/provider-adapters.js";
import { SessionActivityTag } from "../Services/session-activity.js";
import { SessionDirectory } from "../Services/session-directory.js";
import { subscribeDaemonShell } from "../Services/shell-subscription.js";
import { Usage } from "../Services/usage.js";
import type { UserAvatar } from "../Services/user-avatar.js";
import { WorkerActivity } from "../Services/worker-activity.js";
import { WorkerPoolTag } from "../Services/worker-pool.js";
import { EnvironmentAccessTag } from "./environment-access-layer.js";
import { KeepAwakeTag } from "./keep-awake-layer.js";
import { PortScannerTag } from "./port-scanner-layer.js";
import {
	isTailscaleServeAvailable,
	type TailscaleCliTag,
} from "./tailscale-serve-layer.js";

export class DaemonWsRpcHandlersTag extends Context.Service<
	DaemonWsRpcHandlersTag,
	DaemonRpcHandlers
>()("DaemonWsRpcHandlers") {}

const drainNotCurrent = (error: DrainNotCurrent) =>
	new WsRpcError({ code: "drain-not-current", message: error.message });

export const DaemonWsRpcHandlersLive = Layer.effect(
	DaemonWsRpcHandlersTag,
	Effect.gen(function* () {
		const { configDir } = yield* Ref.get(yield* DaemonStateTag);
		const baseContext = yield* Effect.context<
			| ProjectRegistryTag
			| SessionDirectory
			| PersistenceStore
			| ProjectSaveLockTag
			| ProjectRegistryWriteLockTag
			| InstanceConfigWriteLockTag
			| DaemonConfigFile
			| DaemonSettings
			| DaemonEventBusTag
			| UserAvatar
			| ProjectServices
			| AccountDirectory
			| CursorAccountResources
			| InstanceManagerStateTag
			| PollerFibersTag
			| InstanceHealthCheckTag
			| PortScannerTag
			| DaemonHandleTag
			| DaemonStateTag
			| KeepAwakeTag
			| TailscaleCliTag
		>();
		const activity = yield* SessionActivityTag;
		const sessionEventBus = yield* SessionEventBusTag;
		const context = Context.add(baseContext, SessionActivityTag, activity).pipe(
			Context.add(SessionEventBusTag, sessionEventBus),
			Context.merge(yield* persistenceStoreContext),
		);
		const shellContext = Context.merge(context, yield* PersistenceStore);
		const readQuery = yield* makeReadQueryEffect.pipe(
			Effect.provide(yield* PersistenceStore),
		);
		const projectSlugs = Effect.map(
			allProjects.pipe(Effect.provide(context)),
			(projects) => projects.map((project) => project.slug),
		);
		// The daemon lends its one alert feed; handler-only fixtures get an idle one.
		const timeline = yield* Effect.serviceOption(FolderTimeline);
		const environments = yield* Effect.serviceOption(EnvironmentAccessTag);
		const workerPool = yield* Effect.serviceOption(WorkerPoolTag);
		const sharedAlerts = yield* Effect.serviceOption(AlertsTag);
		const alerts = Option.isSome(sharedAlerts)
			? sharedAlerts.value
			: yield* PubSub.unbounded<Alert>();
		const sharedDrafts = yield* Effect.serviceOption(InputDraftsTag);
		const drafts = Option.isSome(sharedDrafts)
			? sharedDrafts.value
			: yield* makeInputDrafts.pipe(Effect.provide(yield* PersistenceStore));
		const directory = yield* SessionDirectory;
		const bus = yield* DaemonEventBusTag;
		const watcher = yield* PortWatcher;
		const handle = yield* DaemonHandleTag;
		const link = yield* KeeperLink;
		const stepDown = yield* ShutdownSignalTag;
		const openCodeInstances = yield* OpenCodeInstancesTag;
		const projects = yield* ProjectServices;
		const usage = yield* Usage;
		const messageSurfacing = yield* MessageSurfacingSettings;
		const mcpAccess = yield* McpAccess;
		// MCP tokens are managed from the CLI socket only, so a browser that holds
		// the PIN cannot mint one.
		const fromCli = <A>(manage: Effect.Effect<A, McpAccessError>) =>
			Effect.gen(function* () {
				if ((yield* RpcCaller).kind !== "cli")
					return yield* new WsRpcError({
						message: "MCP tokens are managed with `conduit mcp token`",
					});
				return yield* manage.pipe(
					Effect.mapError(({ message }) => new WsRpcError({ message })),
				);
			});
		const categorySet = yield* CategorySet;
		const categoryTuning = yield* makeCategoryTuning({
			configDir,
			cwd: configDir,
		}).pipe(Effect.provide(yield* PersistenceStore));
		const settings = yield* DaemonSettings;
		const keepAwake = yield* KeepAwakeTag;
		const admission = yield* Admission;
		const workerActivity = yield* WorkerActivity;
		const startWork = <A, E, R>(work: Effect.Effect<A, E, R>) =>
			admission.start(work).pipe(
				Effect.ensuring(Effect.sync(workerActivity.touched)),
				Effect.catchIf(
					(error) => error instanceof Draining,
					(error) =>
						new WsRpcError({ code: "draining", message: error.message }),
				),
			);
		const pageBrowser = yield* PageBrowserInstall;
		// Handler-only fixtures run without provider adapters, so without page tool calls.
		const adapters = yield* Effect.serviceOption(ProviderAdapters);
		// ...and without the Page Browser, so without Browser Tabs.
		const browserTabs = yield* Effect.serviceOption(BrowserTabs);
		const withBrowserTabs = <A, E extends { readonly message: string }>(
			use: (tabs: BrowserTabsShape) => Effect.Effect<A, E>,
		) =>
			Option.isSome(browserTabs)
				? use(browserTabs.value).pipe(
						Effect.mapError(
							(error) => new WsRpcError({ message: error.message }),
						),
					)
				: Effect.fail(
						new WsRpcError({ message: "Browser tabs are unavailable" }),
					);
		/**
		 * Runs a managed OpenCode plugin's request in the project of the Conduit session bound to
		 * the OpenCode session its tool context names, rechecking the binding there.
		 */
		const forBoundOpenCodeSession = <A, E, R>(
			request: {
				readonly instanceId: string;
				readonly providerSessionId: string;
			},
			use: (sessionId: string) => Effect.Effect<A, E, R>,
		) =>
			Effect.gen(function* () {
				const instance = yield* getInstance(request.instanceId);
				if (
					getProviderDriver(instance.driver)?.worktreeMoves !==
						"server-declaration" ||
					!instance.managed
				)
					return yield* new WsRpcError({
						message:
							"Conduit's plugin tools require a Conduit-managed OpenCode instance",
					});
				const target = yield* resolveDaemonOpenCodeSession(
					request.instanceId,
					request.providerSessionId,
				);
				if (!target)
					return yield* new WsRpcError({
						message:
							"No Conduit session is bound to this OpenCode session and instance",
					});
				// The daemon's project context (82tn.16).
				const projectContext = yield* projects.forProject(target.projectSlug);
				return yield* Effect.gen(function* () {
					const sessionId = yield* findOpenCodeSession(
						{ projectIds: [target.projectSlug] },
						request.instanceId,
						request.providerSessionId,
					);
					if (sessionId !== target.sessionId)
						return yield* new WsRpcError({
							message: "The OpenCode session binding changed during the call",
						});
					return yield* use(sessionId);
				}).pipe(Effect.provide(projectContext));
			});
		const auth = yield* AuthManagerTag;
		const browserConnections = yield* BrowserRpcConnectionsTag;
		const invalidateBrowsers = () => {
			for (const invalidate of browserConnections) invalidate();
		};
		// Every open SubscribeInstances / SubscribeShell stream, across all
		// connections and projects (conduit-test-ni8.14). A change wakes each
		// one following that list; it re-reads the list itself.
		const listSubscribers = new Set<{
			readonly list: "instances" | "projects" | "serverStatus";
			readonly changed: Queue.Queue<void>;
		}>();
		const wake = (list: "instances" | "projects" | "serverStatus") => {
			for (const subscriber of listSubscribers)
				if (subscriber.list === list)
					Queue.offerUnsafe(subscriber.changed, undefined);
		};
		// Moves when the cross-project session lists went stale; a tab refetches
		// them when it sees a new value (conduit-test-ni8.16.2).
		let sessionsRevision = 0;
		const subscription = yield* PubSub.subscribe(bus);
		yield* Stream.fromSubscription(subscription).pipe(
			Stream.runForEach((event) => {
				if (event._tag === "GlobalSettingChanged")
					return Effect.gen(function* () {
						for (const project of yield* allProjects) {
							if (project.slug === event.originSlug) continue;
							// Only an opened project reloads; a closed one reads disk when it opens.
							const opened = yield* projects.opened(project.slug);
							if (Option.isSome(opened))
								yield* syncGlobalSetting(event.tag).pipe(
									Effect.provideContext(opened.value),
								);
						}
					}).pipe(Effect.provide(context));
				if (event._tag === "DaemonSessionsChanged") sessionsRevision++;
				const list =
					event._tag === "RestartAvailabilityChanged" ||
					event._tag === "DaemonSessionsChanged"
						? "serverStatus"
						: event._tag === "ProjectsChanged"
							? "projects"
							: event._tag === "InstancesChanged" ||
									event._tag === "InstanceStatusChanged"
								? "instances"
								: undefined;
				if (list !== undefined)
					return Effect.gen(function* () {
						wake(list);
						if (event._tag === "InstancesChanged")
							for (const project of yield* allProjects) {
								const opened = yield* projects.opened(project.slug);
								if (Option.isSome(opened))
									yield* Effect.andThen(
										syncGlobalSetting("titleGeneration"),
										syncGlobalSetting("summaryGeneration"),
									).pipe(Effect.provideContext(opened.value));
							}
					}).pipe(Effect.provide(context));
				return Effect.void;
			}),
			Effect.forkScoped,
		);
		// Moves each time a restart this generation asked for failed in Warm-up,
		// so the tab that asked stops waiting on it (conduit-test-sxfe9.14).
		let restartFailures = 0;
		yield* link.replaceFailed.pipe(
			Stream.runForEach(() =>
				Effect.sync(() => {
					restartFailures++;
					wake("serverStatus");
				}),
			),
			Effect.forkScoped,
		);
		const run = <A, E>(
			effect: Effect.Effect<
				A,
				E,
				| ProjectRegistryTag
				| SessionDirectory
				| PersistenceStore
				| ProjectSaveLockTag
				| ProjectRegistryWriteLockTag
				| InstanceConfigWriteLockTag
				| DaemonConfigFile
				| DaemonSettings
				| DaemonEventBusTag
				| SessionActivityTag
				| UserAvatar
				| ProjectServices
				| AccountDirectory
				| CursorAccountResources
				| InstanceManagerStateTag
				| PollerFibersTag
				| InstanceHealthCheckTag
				| PortScannerTag
				| DaemonHandleTag
				| DaemonStateTag
				| KeepAwakeTag
				| TailscaleCliTag
			>,
		) =>
			effect.pipe(
				Effect.provide(context),
				Effect.mapError((error) =>
					error instanceof WsRpcError
						? error
						: new WsRpcError({
								message: formatErrorDetail(error),
							}),
				),
			);

		const mutate = <A, E>(
			id: string,
			effect: Effect.Effect<
				A,
				E,
				| AccountDirectory
				| InstanceConfigWriteLockTag
				| DaemonConfigFile
				| CursorAccountResources
				| InstanceManagerStateTag
				| PollerFibersTag
				| InstanceHealthCheckTag
				| DaemonEventBusTag
				| SessionActivityTag
			>,
		) =>
			effect.pipe(
				Effect.provide(context),
				Effect.mapError((error) =>
					error instanceof AccountChangeRejected
						? error
						: new AccountChangeRejected({
								id,
								reason: formatErrorDetail(error),
							}),
				),
			);

		const projectList = broadcastProjectList.pipe(Effect.provide(shellContext));
		// The project every client's new session prefills: the last one added
		// or given a session. Persisted, and sent out with the project list.
		const rememberNewSessionProject = (slug: string) =>
			Effect.gen(function* () {
				// No project is an explicit pick each time; the default stays a real project.
				if (
					slug === SCRATCH_PROJECT_SLUG ||
					(yield* settings.get).newSessionProject === slug
				)
					return;
				yield* settings.update((current) => ({
					...current,
					newSessionProject: slug,
				}));
			});
		const instanceList = (instanceId: string) =>
			Effect.gen(function* () {
				yield* PubSub.publish(bus, DaemonEvent.InstancesChanged());
				// Mutation replies must not wait on another provider's inventory probe.
				return Array.from(yield* discoverInstancesFor(instanceId));
			});
		const cursorResources = yield* CursorAccountResources;
		const cursorScope = yield* Effect.scope;
		const cursorSelection = yield* Semaphore.make(1);
		const cursorAuth = (
			operation: "read" | "start" | "cancel" | "logout",
			accountId?: string,
		) =>
			run(
				Effect.gen(function* () {
					const accounts = yield* AccountDirectory;
					const selected = yield* cursorSelection.withPermits(1)(
						Effect.gen(function* () {
							let account = yield* accountId !== undefined
								? Effect.map(accounts.snapshot, (state) =>
										Option.fromUndefinedOr(
											state.accounts.find(
												(account) =>
													account.id === accountId &&
													account.driver === "cursor",
											),
										),
									)
								: accounts.defaultFor("cursor");
							if (accountId !== undefined && Option.isNone(account))
								return yield* Effect.fail(
									new WsRpcError({
										message: `Cursor account "${accountId}" is unavailable`,
									}),
								);
							if (
								Option.isNone(account) &&
								operation === "start" &&
								(yield* cursorResources.use(
									{ _tag: "LoginSlot" } as const,
									({ auth }) => auth.read,
								)).source !== "environment"
							) {
								const added = yield* addInstance({
									name: "Cursor",
									driver: "cursor",
								});
								account = Option.some(
									yield* accounts.resolve({ _tag: "Id", id: added.id }),
								);
							}
							return account;
						}),
					);
					const id = Option.isSome(selected)
						? selected.value.id
						: ({ _tag: "LoginSlot" } as const);
					if (operation !== "start")
						return yield* cursorResources.use(
							id,
							({ auth }) => auth[operation],
						);
					const started = yield* Deferred.make<
						import("../../../contracts/ws-rpc.js").CursorAuthState,
						WsRpcError
					>();
					// The RPC returns promptly; demand lasts until the login settles.
					yield* cursorResources
						.use(id, ({ auth }) =>
							auth.start.pipe(
								Effect.tap((state) => Deferred.succeed(started, state)),
								Effect.tap(() => auth.awaitLogin),
							),
						)
						.pipe(
							Effect.onExit((exit) => Deferred.done(started, exit)),
							Effect.forkIn(cursorScope),
						);
					return yield* Deferred.await(started);
				}),
			);
		const codexResources = yield* CodexAccountResources;
		const codexScope = yield* Effect.scope;
		// Join the subscriber set BEFORE the first read, so a change landing
		// between the two still wakes this stream: snapshot, then a fresh list
		// per change.
		const followList = <A, E>(
			list: "instances" | "projects" | "serverStatus",
			read: Effect.Effect<
				A,
				E,
				| AccountDirectory
				| CursorAccountResources
				| InstanceManagerStateTag
				| ProjectRegistryTag
				| SessionDirectory
				| PersistenceStore
				| DaemonSettings
			>,
			// Sent once before the first `read`, while it is still slow to resolve.
			preview?: typeof read,
		) =>
			Stream.unwrap(
				Effect.gen(function* () {
					const subscriber = { list, changed: yield* Queue.sliding<void>(1) };
					yield* Effect.acquireRelease(
						Effect.sync(() => listSubscribers.add(subscriber)),
						() => Effect.sync(() => listSubscribers.delete(subscriber)),
					);
					return Stream.concat(
						preview ? Stream.fromEffect(run(preview)) : Stream.empty,
						Stream.concat(
							Stream.succeed(undefined),
							Stream.fromQueue(subscriber.changed),
						).pipe(Stream.mapEffect(() => run(read))),
					);
				}),
			);

		return {
			SubscribeDrafts: () =>
				drafts.listDrafts().pipe(
					Stream.mapError(
						(error) =>
							new WsRpcError({
								message: `Could not list drafts: ${error.message}`,
							}),
					),
				),
			SubscribeInputDraft: (request) =>
				Stream.unwrap(
					Effect.gen(function* () {
						if ("session" in request.key) {
							const owner = yield* directory
								.projectOf(request.key.session)
								.pipe(
									Effect.mapError(
										(error) => new WsRpcError({ message: error.message }),
									),
								);
							if (Option.isNone(owner))
								return yield* new WsRpcError({
									code: "unknown-session",
									message: `Unknown session: ${request.key.session}`,
								});
						}
						return drafts.subscribe(request.key);
					}),
				),
			SubscribeInstances: () =>
				Stream.unwrap(
					Effect.map(Effect.serviceOption(RpcCaller), (source) => {
						const caller = Option.getOrUndefined(source);
						const paired =
							!caller || (caller.kind === "browser" && caller.paired);
						const toWire = (
							instances: Effect.Success<typeof discoverInstances>,
						) => ({
							instances: paired
								? instances.map(
										({ env: _env, url: _url, configDir: _dir, ...row }) => row,
									)
								: Array.from(instances),
							providerCapabilities: PROVIDER_SESSION_CAPABILITIES,
							providerTraits: PROVIDER_DRIVERS,
						});
						// Accounts show at once; Codex/Cursor availability probes can take seconds.
						return followList(
							"instances",
							Effect.map(discoverInstances, toWire),
							Effect.map(getInstances, toWire),
						);
					}),
				),
			SubscribeUsage: () =>
				usage.readings.pipe(Stream.map((readings) => ({ readings }))),
			// Asks have no resume: a re-issue rebases on the pending set (82tn.13).
			SubscribeApprovals: () =>
				subscribeEveryProjectApprovals(projectSlugs).pipe(
					Stream.provideService(ReadQueryEffectTag, readQuery),
					Stream.provideService(SessionEventBusTag, sessionEventBus),
					Stream.mapError(
						(error) => new WsRpcError({ message: formatErrorDetail(error) }),
					),
				),
			SubscribeAlerts: () =>
				subscribeAlerts().pipe(Stream.provideService(AlertsTag, alerts)),
			SubscribeShell: (request) =>
				subscribeDaemonShell(
					request,
					followList(
						"projects",
						Effect.gen(function* () {
							const projects = yield* projectInfos.pipe(
								Effect.provide(shellContext),
							);
							const order = yield* projectOrder;
							const { newSessionProject } = yield* settings.get;
							return {
								_tag: "projects" as const,
								projects,
								...(newSessionProject !== undefined && { newSessionProject }),
								...(order.length > 0 && { projectOrder: order }),
							};
						}),
					),
					// The frame never lists No project; its sessions still show (ADR-0011).
					[
						{
							slug: SCRATCH_PROJECT_SLUG,
							folders: [join(configDir, SCRATCH_FOLDER)],
						},
					],
				).pipe(
					Stream.provideContext(shellContext),
					Stream.mapError((error) =>
						error instanceof WsRpcError
							? error
							: new WsRpcError({ message: formatErrorDetail(error) }),
					),
				),
			sessionCreated: (projectSlug) =>
				run(rememberNewSessionProject(projectSlug)).pipe(
					Effect.catch((error) =>
						Effect.logWarning(
							`Could not remember the new-session project: ${error.message}`,
						),
					),
				),
			startWork,
			SubscribeServerStatus: () =>
				followList(
					"serverStatus",
					Effect.sync(() => ({
						protocolVersion: WS_PROTOCOL_VERSION,
						buildId: SERVER_BUILD_ID,
						restartAvailable: getRestartAvailable(),
						sessionsRevision,
						restartFailures,
						drain: admission.drain(),
					})),
				),
			SubscribeDaemonSettings: () =>
				publicDaemonSettingsChanges(settings.changes),
			SubscribeBrowserTabs: () =>
				Option.isSome(browserTabs)
					? browserTabs.value.list.pipe(Stream.map((tabs) => ({ tabs })))
					: Stream.never,
			OpenBrowserTab: ({ sessionId, target }) =>
				withBrowserTabs((tabs) =>
					tabs
						.open({ sessionId, target, by: "user" })
						.pipe(Effect.map(({ tabId }) => ({ tabId }))),
				),
			CloseBrowserTab: ({ tabId }) =>
				withBrowserTabs((tabs) =>
					tabs.close(tabId, "user").pipe(Effect.as({ ok: true as const })),
				),
			SetBrowserDriver: ({ tabId, driver, epoch }) =>
				withBrowserTabs((tabs) =>
					tabs
						.setDriver(tabId, driver, epoch)
						.pipe(Effect.as({ ok: true as const })),
				),
			NavigateBrowserTab: ({ tabId, navigation }) =>
				withBrowserTabs((tabs) =>
					tabs
						.navigate(tabId, navigation)
						.pipe(Effect.as({ ok: true as const })),
				),
			SetBrowserViewport: ({ tabId, viewport }) =>
				withBrowserTabs((tabs) =>
					tabs
						.setViewport(tabId, viewport, "user")
						.pipe(Effect.as({ ok: true as const })),
				),
			SetBrowserTabAppearance: ({ tabId, appearance }) =>
				withBrowserTabs((tabs) =>
					tabs
						.setAppearance(tabId, appearance, "user")
						.pipe(Effect.as({ ok: true as const })),
				),
			SubscribePageTools: () =>
				pageBrowser.changes.pipe(
					Stream.map((browser) => ({ bundled: pageBrowser.bundled, browser })),
				),
			ManageEnvironment: ({ action }) =>
				Effect.gen(function* () {
					const caller = yield* RpcCaller;
					const denied = new WsRpcError({
						message:
							"Device management requires a signed-in Serve host or a paired Admin.",
					});
					if (
						caller.kind !== "browser" ||
						!caller.served ||
						Option.isNone(environments)
					)
						return yield* denied;
					const host = (yield* caller.served)?.origin;
					if (!host) return yield* denied;
					const result = yield* environments.value.admit(host, (store) =>
						store.manage(action, host, caller.paired),
					);
					if (!result) return yield* denied;
					return result;
				}),
			ManageWorkerPool: ({ action }) =>
				Effect.gen(function* () {
					const caller = yield* RpcCaller;
					const denied = new WsRpcError({
						message:
							"The worker pool requires a signed-in browser at this machine's Serve address.",
					});
					if (
						caller.kind !== "browser" ||
						caller.paired ||
						!caller.served ||
						Option.isNone(environments) ||
						Option.isNone(workerPool)
					)
						return yield* denied;
					const { origin, login: browser } = (yield* caller.served) ?? {};
					if (!origin || !browser) return yield* denied;
					const environmentId = yield* environments.value.admit(
						origin,
						(store) => store.environmentId,
					);
					if (!environmentId) return yield* denied;
					return yield* workerPool.value
						.manage(action, { origin, environmentId, browser })
						.pipe(
							Effect.mapError(({ message }) => new WsRpcError({ message })),
						);
				}),
			GetServerTime: () =>
				Effect.map(Clock.currentTimeMillis, (now) => ({ now })),
			GetStatus: () =>
				run(
					Effect.gen(function* () {
						const { ok: _ok, ...status } = yield* handle.getStatus();
						const config = yield* (yield* DaemonSettings).get;
						const tailscaleServeAvailable = config.externalServe
							? false
							: yield* isTailscaleServeAvailable;
						return {
							...status,
							tailscaleServeEnabled: config.tailscaleServeEnabled ?? false,
							tailscaleServeAvailable,
							// Each browser follows one status feed, even with no project.
							// Counting feeds excludes CLI IPC and the second browser socket.
							clientCount: Array.from(listSubscribers).filter(
								({ list }) => list === "serverStatus",
							).length,
							version: getVersion(),
							logLevel: getLogLevel(),
							supervised: isServerSupervised(),
							...(Option.isSome(timeline) && {
								snapshotBytes: yield* timeline.value.diskUse,
							}),
						};
					}),
				),
			SetPin: (request) =>
				Effect.gen(function* () {
					// Read at call time, outside the saved daemon service context.
					const caller = yield* RpcCaller;
					const afterResponse =
						yield* Effect.serviceOption(RpcPinChangeResponse);
					const currentPinHash = yield* auth.getPinHash();
					if (caller.kind === "browser" && currentPinHash !== null) {
						const result = yield* auth.authenticate(
							request.currentPin ?? "",
							caller.ip,
						);
						if (result.locked) {
							return yield* new SetPinRejected({
								reason: "locked_out",
								...(result.retryAfter !== undefined && {
									retryAfterSeconds: result.retryAfter,
								}),
							});
						}
						if (!result.ok)
							return yield* new SetPinRejected({ reason: "wrong_pin" });
					}
					return yield* run(
						Effect.gen(function* () {
							const pinHash =
								request.pin === null ? null : hashPin(request.pin);
							yield* settings.update((config) => ({
								...config,
								pinHash,
							}));
							if (pinHash !== currentPinHash) {
								yield* Effect.sync(() => {
									if (caller.kind === "browser" && Option.isSome(afterResponse))
										afterResponse.value(invalidateBrowsers);
									else invalidateBrowsers();
								});
							}
							return { ok: true as const };
						}),
					).pipe(Effect.uninterruptible);
				}),
			SetKeepAwake: (request) => {
				const change = settings
					.update((config) => ({ ...config, keepAwake: request.enabled }))
					.pipe(
						Effect.map((config) => ({
							ok: true as const,
							supported: keepAwake.commandLine(config) !== null,
						})),
						Effect.mapError(
							(error) => new WsRpcError({ message: error.message }),
						),
					);
				// On keeps the machine up, so a drain refuses it. Off always works.
				return request.enabled ? startWork(change) : change;
			},
			SetTailscaleServe: (request) =>
				settings
					.update((config) => ({
						...config,
						tailscaleServeEnabled: request.enabled,
					}))
					.pipe(
						Effect.as({ ok: true as const }),
						Effect.mapError(
							(error) => new WsRpcError({ message: error.message }),
						),
					),
			SetPageTools: (request) =>
				settings
					.update((config) => ({ ...config, pageTools: request.enabled }))
					.pipe(
						Effect.as({ ok: true as const }),
						Effect.mapError(
							(error) => new WsRpcError({ message: error.message }),
						),
					),
			SetBrowserTools: (request) =>
				settings
					.update((config) => ({ ...config, browserTools: request.enabled }))
					.pipe(
						Effect.as({ ok: true as const }),
						Effect.mapError(
							(error) => new WsRpcError({ message: error.message }),
						),
					),
			SetSessionTools: (request) =>
				settings
					.update((config) => ({ ...config, sessionTools: request.enabled }))
					.pipe(
						Effect.as({ ok: true as const }),
						Effect.mapError(
							(error) => new WsRpcError({ message: error.message }),
						),
					),
			SetPageBrowserPath: (request) => {
				const path = request.path.trim();
				if (path !== "" && !isAbsolute(path))
					return Effect.fail(
						new WsRpcError({
							message: `The browser path must be absolute: ${path}`,
						}),
					);
				return settings
					.update(({ pageBrowserPath: _cleared, ...config }) =>
						path === "" ? config : { ...config, pageBrowserPath: path },
					)
					.pipe(
						Effect.as({ ok: true as const }),
						Effect.mapError(
							(error) => new WsRpcError({ message: error.message }),
						),
					);
			},
			RetryPageBrowserInstall: () =>
				pageBrowser.retry.pipe(Effect.as({ ok: true as const })),
			SetKeepAwakeCommand: (request) =>
				settings
					.update((config) => ({
						...config,
						keepAwakeCommand: request.command,
						keepAwakeArgs: [...request.args],
					}))
					.pipe(
						Effect.as({ ok: true as const }),
						Effect.mapError(
							(error) => new WsRpcError({ message: error.message }),
						),
					),
			// Answered once the step-down request is decided: a signal that came
			// first keeps the children, and the server restarts.
			Shutdown: () =>
				link.ask("stop").pipe(
					Effect.andThen(Deferred.await(stepDown)),
					Effect.flatMap(({ keepChildren }) =>
						keepChildren
							? new WsRpcError({
									message: "The server is restarting, not stopping.",
								})
							: Effect.succeed({ ok: true as const }),
					),
				),
			GetActivity: () => workerActivity.snapshot,
			// The gate closes first, so the snapshot counts every start it let through.
			BeginDrain: () =>
				Effect.gen(function* () {
					const { id, since } = yield* admission.begin;
					wake("serverStatus");
					return {
						drainId: id,
						since,
						activity: yield* workerActivity.snapshot,
					};
				}),
			CancelDrain: ({ drainId }) =>
				admission
					.cancel(drainId)
					.pipe(
						Effect.mapError(drainNotCurrent),
						Effect.andThen(Effect.sync(() => wake("serverStatus"))),
						Effect.as({ ok: true as const }),
					),
			CheckDrain: ({ drainId }) =>
				Effect.gen(function* () {
					const activity = yield* workerActivity.snapshot;
					// Read after the snapshot: a cancel during it reopened the gate.
					if (admission.drain()?.id !== drainId)
						return yield* Effect.fail(
							drainNotCurrent(new DrainNotCurrent({ drainId })),
						);
					return { safeToStop: activity.idle, activity };
				}),
			SetAgent: (request) =>
				run(
					Effect.gen(function* () {
						const context = yield* projects.open(request.slug);
						yield* setDefaultAgent(request.agent).pipe(
							Effect.provideContext(context),
						);
						return { ok: true as const };
					}),
				),
			RestartWithConfig: () =>
				link.ask("replace").pipe(Effect.as({ ok: true as const })),
			GetInstances: () =>
				run(
					discoverInstances.pipe(
						Effect.map((instances) => ({
							instances: Array.from(instances),
							providerCapabilities: PROVIDER_SESSION_CAPABILITIES,
							providerTraits: PROVIDER_DRIVERS,
						})),
					),
				),
			GetCursorAuth: (request) => cursorAuth("read", request.accountId),
			StartCursorLogin: (request) => cursorAuth("start", request.accountId),
			CancelCursorLogin: (request) => cursorAuth("cancel", request.accountId),
			LogoutCursor: (request) => cursorAuth("logout", request.accountId),
			GetCodexAuth: (request) =>
				codexResources.use(request.accountId, ({ auth }) =>
					auth.read(request.accountId),
				),
			StartCodexLogin: (request) =>
				Effect.gen(function* () {
					const started = yield* Deferred.make<
						import("../../../contracts/ws-rpc.js").CodexAuthState,
						WsRpcError
					>();
					yield* codexResources
						.use(request.accountId, ({ auth }) =>
							auth.start(request.accountId, request.method).pipe(
								Effect.tap((state) => Deferred.succeed(started, state)),
								Effect.tap(() => auth.awaitLogin(request.accountId)),
							),
						)
						.pipe(
							Effect.onExit((exit) => Deferred.done(started, exit)),
							Effect.forkIn(codexScope),
						);
					return yield* Deferred.await(started);
				}),
			CancelCodexLogin: (request) =>
				codexResources.use(request.accountId, ({ auth }) =>
					auth.cancel(request.accountId),
				),
			LogoutCodex: (request) =>
				codexResources.use(request.accountId, ({ auth }) =>
					auth.logout(request.accountId),
				),
			GetInstanceStatus: (request) =>
				run(
					getInstance(request.instanceId).pipe(
						Effect.map((instance) => ({ instance })),
					),
				),
			GetProjects: (request) =>
				run(
					projectInfos.pipe(
						Effect.provide(shellContext),
						Effect.map((projects) => ({
							projectSlug: request.projectSlug,
							projects,
						})),
					),
				),
			ResolveSessionMode: ({ projectSlug }) =>
				run(resolveSessionMode(projectSlug)),
			SaveProject: (request) =>
				Effect.gen(function* () {
					const { kind, project, warnings } = yield* handle.saveProject({
						folders: request.folders,
						...(request.slug !== undefined && { slug: request.slug }),
						...(request.title !== undefined && { title: request.title }),
						...(request.setupScript !== undefined && {
							setupScript: request.setupScript,
						}),
						...(request.sessionMode !== undefined && {
							sessionMode: request.sessionMode,
						}),
						...(request.color !== undefined && { color: request.color }),
					});
					// Saving without a slug adds a project; its first session goes there.
					if (request.slug === undefined && kind !== "existing")
						yield* rememberNewSessionProject(project.slug);
					const projects = yield* projectList;
					return {
						kind,
						projectSlug: request.projectSlug,
						projects,
						savedSlug: project.slug,
						warnings,
					};
				}).pipe(
					Effect.provide(context),
					Effect.mapError((error) =>
						error instanceof ProjectSaveRejected || error instanceof WsRpcError
							? error
							: new WsRpcError({ message: formatErrorDetail(error) }),
					),
				),
			SetProjectOrder: (request) =>
				run(
					Effect.flatMap(ProjectSaveLockTag, (lock) =>
						lock.withPermits(1)(
							Effect.gen(function* () {
								yield* reorderProjects(request.projectOrder);
								yield* PubSub.publish(bus, DaemonEvent.ProjectsChanged());
							}),
						),
					),
				),
			RemoveProject: (request) =>
				run(
					Effect.gen(function* () {
						const removed = (yield* allProjects).find(
							(project) => project.slug === request.slug,
						);
						yield* removeProjectFromEffectRegistry(request.slug);
						// Removed folders feed the dialog's "recent" suggestions. Reversed
						// so the main folder ends up first; a failed write must not fail
						// the removal.
						if (removed)
							yield* Effect.try(() =>
								syncRecentProjects(
									[...removed.folders].reverse().map((folder) => ({
										path: folder,
										slug: removed.slug,
										...(removed.title ? { title: removed.title } : {}),
									})),
									configDir,
								),
							).pipe(Effect.ignore);
						return {
							projectSlug: request.projectSlug,
							projects: yield* projectList,
						};
					}),
				),
			StartInstance: (request) =>
				run(
					Effect.gen(function* () {
						const instance = yield* getInstance(request.instanceId);
						if (
							getProviderDriver(instance.driver ?? "opencode")
								?.runsOpenCodeServer
						)
							yield* Effect.scoped(
								openCodeInstances.use(request.instanceId, null),
							);
						return {
							projectSlug: request.projectSlug,
							instances: yield* instanceList(request.instanceId),
						};
					}),
				),
			StopInstance: (request) =>
				run(
					Effect.gen(function* () {
						const instance = yield* getInstance(request.instanceId);
						if (
							getProviderDriver(instance.driver ?? "opencode")
								?.runsOpenCodeServer
						)
							yield* openCodeInstances.stop(request.instanceId);
						return {
							projectSlug: request.projectSlug,
							instances: yield* instanceList(request.instanceId),
						};
					}),
				),
			RemoveInstance: (request) =>
				mutate(
					request.instanceId,
					Effect.gen(function* () {
						yield* removeInstance(request.instanceId);
						return {
							projectSlug: request.projectSlug,
							instances: yield* instanceList(request.instanceId),
						};
					}),
				),
			RenameInstance: (request) =>
				mutate(
					request.instanceId,
					Effect.gen(function* () {
						yield* updateInstance(request.instanceId, { name: request.name });
						return {
							projectSlug: request.projectSlug,
							instances: yield* instanceList(request.instanceId),
						};
					}),
				),
			AddInstance: (request) =>
				mutate(
					request.name,
					Effect.gen(function* () {
						const instance = yield* addInstance(request);
						if (!instance.managed) yield* startHealthPoller(instance.id);
						return {
							projectSlug: request.projectSlug,
							instances: yield* instanceList(instance.id),
							addedInstanceId: instance.id,
						};
					}),
				),
			UpdateInstance: (request) =>
				mutate(
					request.instanceId,
					Effect.gen(function* () {
						yield* updateInstance(request.instanceId, request);
						return {
							projectSlug: request.projectSlug,
							instances: yield* instanceList(request.instanceId),
						};
					}),
				),
			SetDefault: (request) =>
				mutate(
					request.instanceId,
					Effect.gen(function* () {
						yield* applyAccountChange({
							_tag: "SetDefault",
							id: request.instanceId,
						});
						return { instances: yield* instanceList(request.instanceId) };
					}),
				),
			GetAutoSettleSetting: (request) =>
				run(wsRpcHandlers.GetAutoSettleSetting(request)),
			GetAvatar: (request) => run(wsRpcHandlers.GetAvatar(request)),
			SetAvatar: (request) => run(wsRpcHandlers.SetAvatar(request)),
			GetMessageSurfacing: () => messageSurfacing.get,
			UpdateMessageSurfacing: (request) =>
				Effect.gen(function* () {
					if (request.apiKey !== undefined) {
						const caller = yield* RpcCaller;
						if (
							caller.kind === "browser" &&
							!caller.secure &&
							(caller.paired || !isSurfacingLoopback(caller.ip))
						) {
							return yield* new WsRpcError({
								message: "Saving a TypeSafe key requires TLS or loopback",
							});
						}
					}
					return yield* messageSurfacing
						.update(request)
						.pipe(
							Effect.mapError(
								(error) => new WsRpcError({ message: error.message }),
							),
						);
				}),
			SetAutoSettleSetting: (request) =>
				run(daemonSettingsSetters.SetAutoSettleSetting(request)),
			GetAutoArchiveSetting: (request) =>
				run(wsRpcHandlers.GetAutoArchiveSetting(request)),
			SetAutoArchiveSetting: (request) =>
				run(daemonSettingsSetters.SetAutoArchiveSetting(request)),
			GetAutoDeleteArchivedSetting: (request) =>
				run(wsRpcHandlers.GetAutoDeleteArchivedSetting(request)),
			SetAutoDeleteArchivedSetting: (request) =>
				run(daemonSettingsSetters.SetAutoDeleteArchivedSetting(request)),
			GetWorktreeCleanupSetting: (request) =>
				run(wsRpcHandlers.GetWorktreeCleanupSetting(request)),
			SetWorktreeCleanupSetting: (request) =>
				run(daemonSettingsSetters.SetWorktreeCleanupSetting(request)),
			CleanUpWorktreesNow: (request) =>
				run(wsRpcHandlers.CleanUpWorktreesNow(request)),
			GetTerminalKeys: (_request) =>
				run(
					Effect.sync(() => ({
						terminalKeys:
							loadGlobalSettings(configDir).terminalKeys ??
							DEFAULT_TERMINAL_KEYS,
					})),
				),
			SetTerminalKeys: ({ terminalKeys }) =>
				run(
					Effect.gen(function* () {
						yield* Effect.try(() =>
							saveGlobalSettings({ terminalKeys }, configDir),
						);
						yield* PubSub.publish(
							bus,
							DaemonEvent.GlobalSettingChanged({
								originSlug: "",
								tag: "terminalKeys",
							}),
						);
						return { terminalKeys };
					}),
				),
			GetCategorySet: () => categorySet.current(),
			CountSessionCategories: ({ sessionId, set }) =>
				run(
					Effect.flatMap(PersistenceStore, (store) =>
						readSessionCategoryCounts(sessionId, set).pipe(
							Effect.provide(store),
						),
					),
				),
			GetSurfacingFeedback: () =>
				run(
					Effect.flatMap(PersistenceStore, (store) =>
						readSurfacingFeedback().pipe(Effect.provide(store)),
					),
				),
			GetSurfacingLedger: () =>
				run(
					Effect.flatMap(PersistenceStore, (store) =>
						readSurfacingFeedback().pipe(Effect.provide(store)),
					),
				),
			ScoreCategorySet: ({ set, estimateOnly }) =>
				categoryTuning.score(set, estimateOnly),
			ProposeCategoryTuning: (request) =>
				categoryTuning.propose({
					...(request.avoid === undefined ? {} : { avoid: request.avoid }),
				}),
			ReplaceCategorySet: ({ expectedVersion, nextSet }) =>
				categorySet.replace(expectedVersion, nextSet),
			GetUsageLimitsSetting: (request) =>
				run(wsRpcHandlers.GetUsageLimitsSetting(request)),
			SetUsageLimitsSetting: (request) =>
				run(daemonSettingsSetters.SetUsageLimitsSetting(request)),
			GetSnapshotBudgetSetting: (request) =>
				run(wsRpcHandlers.GetSnapshotBudgetSetting(request)),
			SetSnapshotBudgetSetting: (request) =>
				run(daemonSettingsSetters.SetSnapshotBudgetSetting(request)),
			SetCursorUsageKeychain: (request) =>
				run(
					wsRpcHandlers
						.SetCursorUsageKeychain(request)
						.pipe(Effect.provideService(Usage, usage)),
				),
			ScanNow: (request) =>
				run(
					Effect.gen(function* () {
						const scanner = yield* PortScannerTag;
						return {
							projectSlug: request.projectSlug,
							...(yield* scanner.scanNow()),
						};
					}),
				),
			ListDaemonSessions: (request) =>
				run(
					listDaemonSessions({
						...(request.limit !== undefined ? { limit: request.limit } : {}),
						...(request.roots !== undefined ? { roots: request.roots } : {}),
						...(request.search !== undefined ? { search: request.search } : {}),
						...(request.includeArchived !== undefined
							? { includeArchived: request.includeArchived }
							: {}),
						...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
						...(request.scope !== undefined ? { scope: request.scope } : {}),
						...(request.exclude !== undefined
							? { exclude: request.exclude }
							: {}),
					}).pipe(
						Effect.map((result) => ({
							projectSlug: request.projectSlug,
							...result,
						})),
					),
				),
			ListArchivedSessions: (request) =>
				run(
					listArchivedSessions({
						...(request.limit !== undefined ? { limit: request.limit } : {}),
						...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
					}),
				),
			ResolveSession: (request) =>
				run(
					resolveDaemonSession(request.sessionId).pipe(
						Effect.mapError(
							(error) =>
								new WsRpcError({
									message: error.message,
								}),
						),
						Effect.flatMap((projectSlug) =>
							projectSlug === null
								? Effect.fail(
										new WsRpcError({
											code: "unknown-session",
											message: `Unknown session: ${request.sessionId}`,
										}),
									)
								: Effect.succeed({ projectSlug }),
						),
					),
				),
			// 8.7 Declared: the daemon's watcher resolves the caller's pid as a scan does and records
			// or refuses the mark.
			MarkServer: (request) =>
				Effect.gen(function* () {
					if ((yield* RpcCaller).kind !== "cli")
						return yield* new WsRpcError({
							message: "Servers are marked from an agent's shell",
						});
					const outcome = yield* watcher.mark(request);
					if (outcome.kind === "marked") return { ok: true as const };
					return yield* new WsRpcError({
						message:
							outcome.kind === "rejected"
								? outcome.reason
								: "This shell is not inside a Conduit session",
					});
				}).pipe(
					Effect.provide(context),
					Effect.mapError((error) =>
						error instanceof WsRpcError
							? error
							: new WsRpcError({ message: formatErrorDetail(error) }),
					),
				),
			CreateMcpToken: ({ name, access, ceiling, webhookUrl }) =>
				fromCli(mcpAccess.create({ name, access, ceiling, webhookUrl })),
			ListMcpTokens: () =>
				fromCli(Effect.map(mcpAccess.list, (tokens) => ({ tokens }))),
			RevokeMcpToken: ({ name }) =>
				fromCli(Effect.as(mcpAccess.revoke(name), { ok: true as const })),
			OpenCodeUseWorktree: (request) =>
				forBoundOpenCodeSession(request, (sessionId) =>
					Effect.gen(function* () {
						const workspace = yield* SessionWorkspaceTag;
						return {
							directory: yield* workspace.move(
								sessionId,
								request.path,
								"agent",
							),
						};
					}),
				).pipe(
					Effect.provide(context),
					Effect.mapError((error) =>
						error instanceof WorkspaceMoveError || error instanceof WsRpcError
							? error
							: new WsRpcError({ message: formatErrorDetail(error) }),
					),
				),
			// The managed OpenCode plugin's conduit tools, over the protected socket only. A page
			// belongs to the session's active Run, as the ledger records it.
			OpenCodePageTool: (request) =>
				Effect.gen(function* () {
					if ((yield* RpcCaller).kind !== "cli")
						return yield* new WsRpcError({
							message:
								"Conduit tools are called from Conduit's OpenCode plugin",
						});
					if (Option.isNone(adapters))
						return yield* new WsRpcError({
							message:
								"This daemon has no provider adapters to answer conduit tools",
						});
					const {
						pageTools,
						browserTools,
						readThread,
						approvals,
						sessionTools,
					} = adapters.value;
					return yield* forBoundOpenCodeSession(request, (sessionId) =>
						Effect.gen(function* () {
							const sql = yield* SqlClient.SqlClient;
							const [ledger] = yield* sql<{ active_run_id: string | null }>`
								SELECT active_run_id FROM run_ledger_sessions WHERE session_id = ${sessionId}`;
							return yield* answerConduitTool(
								{
									pageTools,
									browserTools,
									readThread,
									approvals,
									sessionTools,
								},
								sessionId,
								{
									toolName: request.toolName,
									arguments: request.arguments,
									runId: ledger?.active_run_id ?? undefined,
								},
							);
						}),
					);
				}).pipe(
					Effect.provide(context),
					Effect.mapError((error) =>
						error instanceof WsRpcError
							? error
							: new WsRpcError({ message: formatErrorDetail(error) }),
					),
				),
			FindFolders: (request) =>
				Effect.gen(function* () {
					const projects = yield* allProjects;
					return yield* findFolders(
						request.query,
						{
							recent: getRecent(loadRecentProjects(configDir)).map(
								(project) => project.directory,
							),
							projectFolders: projects.flatMap((project) => project.folders),
						},
						configDir,
					);
				}).pipe(
					Effect.provide(context),
					Effect.mapError((error) =>
						error instanceof ProjectSaveRejected
							? error
							: new WsRpcError({ message: formatErrorDetail(error) }),
					),
				),
			DetectProxy: wsRpcHandlers.DetectProxy,
			SetLogLevel: wsRpcHandlers.SetLogLevel,
		} satisfies DaemonRpcHandlers;
	}),
);
