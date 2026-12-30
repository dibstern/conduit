import { existsSync } from "node:fs";
import {
	Context,
	Deferred,
	Effect,
	Exit,
	Fiber,
	FiberSet,
	HashMap,
	Layer,
	Option,
	Ref,
	Schema,
	Semaphore,
} from "effect";
import { SqlClient } from "effect/sql";
import { MANAGED_OPENCODE_ACCOUNT_ID } from "../../../contracts/account.js";
import { PROVIDER_DRIVERS } from "../../../contracts/provider-instance.js";
import { GoalActionSchema } from "../../../contracts/stored-event.js";
import { loadGlobalSettings } from "../../../daemon/global-settings.js";
import * as Failure from "../../../effect/failure-classification.js";
import { createLogger } from "../../../logger.js";
import {
	type BrowserToolCalls,
	makeBrowserToolCalls,
} from "../../../page-tool/browser-tool-calls.js";
import { makePageToolCalls } from "../../../page-tool/page-tool-calls.js";
import {
	type ClaudeEventPersistEffect,
	ClaudeEventPersistEffectError,
	ClaudeEventPersistEffectTag,
} from "../../../persistence/effect/claude-event-persist-effect.js";
import { makeUnboundCommitAndSignal } from "../../../persistence/effect/commit-and-signal.js";
import {
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../persistence/effect/event-store-effect.js";
import { PersistenceStore } from "../../../persistence/effect/live.js";
import {
	type ProviderStateEffect,
	ProviderStateEffectError,
	ProviderStateEffectTag,
} from "../../../persistence/effect/provider-state-effect.js";
import { makeReadQueryEffect } from "../../../persistence/effect/read-query-effect.js";
import { makeRetireReplacedProcessPrompts } from "../../../persistence/effect/retire-pending-prompts.js";
import {
	ledgerNativeCommandsWakes,
	ledgerTasksWakes,
} from "../../../persistence/effect/run-ledger-arm.js";
import { loadLedgerView } from "../../../persistence/effect/run-ledger-store.js";
import { ClaudeDriver } from "../../../provider/claude/claude-provider-instance.js";
import type { ClaudeProviderInstanceDeps } from "../../../provider/claude/claude-provider-runtime.js";
import { makeClaudeThreadRead } from "../../../provider/claude/claude-thread-read.js";
import type { ClaudeThreadReadResult } from "../../../provider/claude/types.js";
import { makeCodexProviderRuntime } from "../../../provider/codex/codex-provider-runtime.js";
import { makeConduitApprovals } from "../../../provider/conduit-approvals.js";
import { cancelConduitToolCalls } from "../../../provider/conduit-tools.js";
import { makeCursorProviderRuntime } from "../../../provider/cursor/cursor-provider-runtime.js";
import { OpenCodeDriver } from "../../../provider/opencode-provider-instance.js";
import type { ProviderCallRequest } from "../../../provider/orchestration-engine.js";
import { ProviderRegistry } from "../../../provider/provider-registry.js";
import { SqliteProviderSessionBindingReadModel } from "../../../provider/provider-session-binding-read-model.js";
import { makeProductionProcessTable } from "../../../provider/runner/process-table.js";
import {
	RunnerProviderInstance,
	type RunnerRecoveryDependencies,
} from "../../../provider/runner/runner-provider-instance.js";
import { discoverRunners } from "../../../provider/runner/runner-registry.js";
import type { GoalResend } from "../../../session/session-goals.js";
import type { ProjectServicesConfig } from "../../../types.js";
import { PortWatcher } from "../../persistence/Services/port-watcher.js";
import { InputDraftsTag } from "../../project-services/Services/input-drafts.js";
import { PendingInteractionServiceTag } from "../../project-services/Services/pending-interaction-service.js";
import { ProviderRuntimeIngestionTag } from "../../project-services/Services/provider-runtime-ingestion-service.js";
import { OrchestrationEngineTag } from "../../project-services/Services/services.js";
import { SessionWorkspaceTag } from "../../project-services/Services/session-workspace.js";
import { AccountDirectory } from "../Services/account-directory.js";
import { BrowserTabs } from "../Services/browser-tabs.js";
import { hasProviderRecoveryCandidate } from "../Services/daemon-session-reader.js";
import { DaemonSettings } from "../Services/daemon-settings.js";
import {
	DaemonStoreAvailability,
	markProjectUnavailable,
} from "../Services/daemon-store-availability.js";
import { OpenCodeInstancesTag } from "../Services/opencode-instances-service.js";
import { OpenCodeSessionIds } from "../Services/opencode-session-ids.js";
import { PageTool } from "../Services/page-tool.js";
import { ProjectRegistryTag } from "../Services/project-registry-service.js";
import {
	type ProviderAdapterProjectContext,
	ProviderAdapterRecoveryError,
	ProviderAdapters,
} from "../Services/provider-adapters.js";
import { SessionActivityTag } from "../Services/session-activity.js";
import type { SessionOrchestrationService } from "../Services/session-orchestration.js";
import { requestWorktreeCleanup } from "../Services/worktree-cleanup-service.js";

/** Adapter lifetime belongs to the daemon; project services are scoped borrows. */
// Daemons built without Browser Tabs (some tests) offer no browser tools.
const browserToolsOf = (
	tabs: Option.Option<BrowserTabs["Service"]>,
	enabled: Effect.Effect<boolean>,
): { readonly browserTools?: BrowserToolCalls } =>
	Option.match(tabs, {
		onNone: () => ({}),
		onSome: (tabs) => ({
			browserTools: makeBrowserToolCalls({ tabs, enabled }),
		}),
	});

/**
 * Announces that a session's row changed. An open project redraws it and sends the goal tracker's
 * resends to the Run Ledger (8.6). With none open the daemon redraws it, since the sidebar lists
 * every project, and the tracker drops the resends, which nothing would answer.
 */
const announceRow = <A, E>(
	project:
		| {
				readonly onBackgroundWorkChanged?: (
					sessionId: string,
					resends?: readonly GoalResend[],
				) => void;
		  }
		| undefined,
	sessionId: string,
	resends: readonly GoalResend[],
	unopened: {
		readonly drop: (sessionId: string, id: string) => unknown;
		readonly redraw: Effect.Effect<A, E>;
	},
) =>
	Effect.gen(function* () {
		if (project?.onBackgroundWorkChanged)
			return project.onBackgroundWorkChanged(sessionId, resends);
		for (const { id } of resends) unopened.drop(sessionId, id);
		yield* unopened.redraw;
	});

type Background = Context.Service.Shape<
	typeof SessionActivityTag
>["background"];

/**
 * `background.publish`, asking for a worktree cleanup as a settled session's last work ends: its
 * tasks move no row, so nothing else would.
 */
const publishTasks = (sql: SqlClient.SqlClient, background: Background) =>
	Effect.map(
		FiberSet.makeRuntime<never>(),
		(run): Background["publish"] =>
			(sessionId, tasks, ledger) => {
				const live = background.hasLiveWork(sessionId);
				const moved = background.publish(sessionId, tasks, ledger);
				if ((moved || live) && !background.hasLiveWork(sessionId))
					run(
						sql<{ project_id: string }>`
							SELECT project_id FROM sessions
							WHERE id = ${sessionId} AND settled_at IS NOT NULL`.pipe(
							Effect.flatMap((rows) =>
								Effect.forEach(rows, ({ project_id }) =>
									requestWorktreeCleanup(project_id),
								),
							),
							Effect.catch((cause) =>
								Effect.logWarning("Could not ask for worktree cleanup", cause),
							),
						),
					);
				return moved;
			},
	);

export const makeProviderAdaptersLive = (
	configDir: string,
	options: {
		readonly claudeSdk?: Partial<
			NonNullable<ProjectServicesConfig["claudeSdk"]>
		>;
		readonly claudeRunnerFactory?: ClaudeProviderInstanceDeps["runnerFactory"];
	} = {},
) =>
	Layer.effect(
		ProviderAdapters,
		Effect.gen(function* () {
			const scope = yield* Effect.scope;
			const store = yield* PersistenceStore;
			const sql = Context.get(store, SqlClient.SqlClient);
			const projects = yield* ProjectRegistryTag;
			const commit = yield* makeUnboundCommitAndSignal.pipe(
				Effect.provideServiceEffect(
					UnboundEventStoreEffectTag,
					makeUnboundEventStoreEffect,
				),
				Effect.provide(store),
			);
			const unavailable = yield* DaemonStoreAvailability;
			const accounts = yield* AccountDirectory;
			const settings = yield* DaemonSettings;
			const instances = yield* OpenCodeInstancesTag;
			const activity = yield* SessionActivityTag;
			const watcher = yield* PortWatcher;
			const pageTool = yield* PageTool;
			const pageTools = makePageToolCalls({
				publish: pageTool.publish,
				preview: pageTool.preview,
				enabled: settings.get.pipe(
					Effect.map((config) => config.pageTools !== false),
				),
				scope,
			});
			const browserToolsEnabled = settings.get.pipe(
				Effect.map((config) => config.browserTools !== false),
			);
			const browserTools = browserToolsOf(
				yield* Effect.serviceOption(BrowserTabs),
				browserToolsEnabled,
			);
			const registry = new ProviderRegistry();
			const processTable = makeProductionProcessTable((message) =>
				createLogger("provider-adapters").warn(message),
			);
			const shutdown = yield* Effect.cached(
				Effect.suspend(() => registry.shutdownAllEffect()),
			);
			yield* Effect.addFinalizer(() => shutdown);
			// Registering a replacement must wait for the old borrow's detach.
			const projectBorrows = yield* Semaphore.make(1);
			let recovered = false;
			const bindings = new SqliteProviderSessionBindingReadModel(sql);
			const borrowed = new Map<
				string,
				{
					readonly context: Context.Context<ProviderAdapterProjectContext>;
					ready: boolean;
					readonly onBackgroundWorkChanged?: (
						sessionId: string,
						resends?: readonly GoalResend[],
					) => void;
					readonly preWarm?: (
						sessionId: string,
					) => Effect.Effect<void, unknown>;
				}
			>();
			const sessionProject = (sessionId: string) =>
				sql<{
					readonly project_id: string;
				}>`SELECT project_id FROM sessions WHERE id = ${sessionId} LIMIT 1`.pipe(
					Effect.map((rows) => rows[0]?.project_id),
				);
			const projectContext = (sessionId: string) =>
				Effect.gen(function* () {
					const projectId = yield* sessionProject(sessionId);
					if (projectId === undefined || unavailable.has(projectId))
						return undefined;
					const current = yield* Ref.get(projects);
					if (!HashMap.has(current, projectId)) return undefined;
					const project = borrowed.get(projectId);
					return project ? { ...project, projectId } : undefined;
				});
			const recoveryForSession = (
				sessionId: string,
			): Effect.Effect<RunnerRecoveryDependencies | undefined> =>
				projectContext(sessionId).pipe(
					Effect.flatMap((project) =>
						Effect.gen(function* () {
							if (!project) return undefined;
							const retire = yield* makeRetireReplacedProcessPrompts.pipe(
								Effect.provide(project.context),
							);
							const engine = Context.get(
								project.context,
								OrchestrationEngineTag,
							);
							const pending = Context.get(
								project.context,
								PendingInteractionServiceTag,
							);
							return {
								projectId: project.projectId,
								wakeReactor: Effect.suspend(() =>
									recovered ? engine.drainSideEffects() : Effect.void,
								).pipe(
									Effect.catchCause((cause) =>
										Effect.logError(
											"Recovered command outbox drain failed",
											cause,
										),
									),
								),
								ingestion: Context.get(
									project.context,
									ProviderRuntimeIngestionTag,
								),
								pending,
								persist: Context.get(
									project.context,
									ClaudeEventPersistEffectTag,
								),
								inputDrafts: Context.get(project.context, InputDraftsTag),
								retirePrompts: (
									currentProcessId: string | null,
									options?: Parameters<
										RunnerRecoveryDependencies["retirePrompts"]
									>[1],
								) =>
									retire(currentProcessId, { sessionId, ...options }).pipe(
										Effect.provideService(
											PendingInteractionServiceTag,
											pending,
										),
									),
								resolveCallContext: (request: ProviderCallRequest) =>
									engine.resolveCallContextEffect(request),
								...(project.preWarm
									? { preWarm: project.preWarm(sessionId) }
									: {}),
							};
						}),
					),
					Effect.catch((cause) =>
						Effect.logError(
							"Could not resolve runner's project services",
							cause,
						).pipe(Effect.as(undefined)),
					),
				);
			const projectRootForSession = (sessionId: string, projectId?: string) =>
				Effect.gen(function* () {
					const owner = projectId ?? (yield* sessionProject(sessionId));
					if (owner === undefined || unavailable.has(owner)) return undefined;
					const current = yield* Ref.get(projects);
					const project = HashMap.get(current, owner);
					return Option.isSome(project)
						? project.value.project.folders[0]
						: undefined;
				}).pipe(
					Effect.catch((cause) =>
						Effect.logError(
							"Could not resolve runner's project root",
							cause,
						).pipe(Effect.as(undefined)),
					),
				);
			const persistForSession = (sessionId: string, operation: string) =>
				projectContext(sessionId).pipe(
					Effect.flatMap((project) =>
						project
							? Effect.succeed(
									Context.get(project.context, ClaudeEventPersistEffectTag),
								)
							: Effect.fail(
									new ClaudeEventPersistEffectError({
										operation,
										cause: `Project services unavailable for session ${sessionId}`,
									}),
								),
					),
					Effect.mapError((cause) =>
						cause instanceof ClaudeEventPersistEffectError
							? cause
							: new ClaudeEventPersistEffectError({ operation, cause }),
					),
				);
			const persistUserMessage: ClaudeEventPersistEffect["persistUserMessage"] =
				(sessionId, text, options) =>
					Effect.flatMap(
						persistForSession(sessionId, "persistUserMessage"),
						(persist) => persist.persistUserMessage(sessionId, text, options),
					);
			const stateForSession = (sessionId: string, operation: string) =>
				projectContext(sessionId).pipe(
					Effect.flatMap((project) =>
						project
							? Effect.succeed(
									Context.get(project.context, ProviderStateEffectTag),
								)
							: Effect.fail(
									new ProviderStateEffectError({
										operation,
										cause: `Project services unavailable for session ${sessionId}`,
									}),
								),
					),
					Effect.mapError((cause) =>
						cause instanceof ProviderStateEffectError
							? cause
							: new ProviderStateEffectError({ operation, cause }),
					),
				);
			const state: Omit<ProviderStateEffect, "projectId"> = {
				nativeThread: (sessionId, accountId) =>
					Effect.flatMap(stateForSession(sessionId, "nativeThread"), (owner) =>
						owner.nativeThread(sessionId, accountId),
					),
				getState: (sessionId) =>
					Effect.flatMap(stateForSession(sessionId, "getState"), (owner) =>
						owner.getState(sessionId),
					),
				saveUpdates: (sessionId, updates) =>
					Effect.flatMap(stateForSession(sessionId, "saveUpdates"), (owner) =>
						owner.saveUpdates(sessionId, updates),
					),
			};
			const read = yield* makeReadQueryEffect.pipe(Effect.provide(store));
			const readThread: NonNullable<
				Parameters<typeof ClaudeDriver.create>[0]["readThread"]
			> = (sessionId, input) =>
				projectContext(sessionId).pipe(
					Effect.flatMap((project) =>
						project
							? makeClaudeThreadRead.pipe(
									Effect.provide(project.context),
									Effect.provide(store),
									Effect.flatMap((read) => read(sessionId, input)),
								)
							: Effect.succeed<ClaudeThreadReadResult>({
									code: "ServerUnavailable",
									message: "This Conduit session's project is unavailable.",
								}),
					),
					Effect.catch(() =>
						Effect.succeed<ClaudeThreadReadResult>({
							code: "ServerUnavailable",
							message: "Conduit could not find this session's project.",
						}),
					),
				);
			const approvals = makeConduitApprovals({ projectOf: projectContext });
			const orchestration = yield* Ref.make(
				Option.none<SessionOrchestrationService>(),
			);
			const sessionTools = {
				enabled: settings.get.pipe(
					Effect.map((config) => config.sessionTools === true),
				),
				orchestration: Ref.get(orchestration),
			};
			const runBackground = Effect.runForkWith(Context.empty());
			const publish = yield* publishTasks(sql, activity.background);
			// 8.1, 8.3: SessionActivity reads the Run Ledger's tasks view, active Run and Servers, which
			// the arm hands over after each commit that moves them.
			const onLedgerTasks: Parameters<
				NonNullable<ReturnType<typeof ledgerTasksWakes.get>>["add"]
			>[0] = (sessionId, tasks, ledger) => {
				if (publish(sessionId, tasks, ledger)) announce(sessionId);
			};
			// 8.5: the goal tracker reads each goal action's send from the same hand-over.
			const onLedgerNativeCommands: Parameters<
				NonNullable<ReturnType<typeof ledgerNativeCommandsWakes.get>>["add"]
			>[0] = (sessionId, commands) => {
				const { moved, resends } = activity.goals.sends(sessionId, commands);
				if (moved) announce(sessionId, resends);
			};
			const announce = (
				sessionId: string,
				resends: readonly GoalResend[] = [],
			) =>
				runBackground(
					projectContext(sessionId).pipe(
						Effect.flatMap((project) =>
							announceRow(project, sessionId, resends, {
								drop: activity.goals.drop,
								redraw: commit.write((_project, _stamp, overlay) =>
									overlay([sessionId]),
								),
							}),
						),
						Effect.catch((cause) =>
							Effect.logWarning("Could not announce background work", cause),
						),
						Effect.provideService(SqlClient.SqlClient, sql),
					),
				);
			// Gap, CONTRACT.md 184 names the tracker the owner of the pending action id but not how it
			// outlives a restart. Nearest reading: rebuild each session's pending action from its latest
			// goal command the Run Ledger has not finished, and that command's send (8.5, 8.6).
			const rebuildGoals = (store: SqlClient.SqlClient) =>
				Effect.gen(function* () {
					const latest = yield* store<{
						readonly session_id: string;
						readonly command_id: string;
						readonly goal: string;
						readonly provider: string;
					}>`SELECT latest.session_id, latest.command_id, latest.goal, sessions.provider
						FROM (
							SELECT session_id, json_extract(metadata, '$.commandId') AS command_id,
								json_extract(data, '$.goal') AS goal, MAX(sequence)
							FROM events WHERE type = 'native_command.requested'
								AND json_extract(data, '$.goal') IS NOT NULL
							GROUP BY session_id
						) latest JOIN sessions ON sessions.id = latest.session_id`;
					for (const { session_id, command_id, goal, provider } of latest) {
						const commands = (yield* loadLedgerView(session_id).pipe(
							Effect.provideService(SqlClient.SqlClient, store),
						))?.nativeCommands;
						const tag = commands?.find(
							({ commandId }) => commandId === command_id,
						)?.tag;
						if (
							commands === undefined ||
							tag === undefined ||
							tag === "Completed" ||
							tag === "Cancelled" ||
							tag === "Failed" ||
							activity.goals.phaseOf(session_id) !== undefined
						)
							continue;
						const { driver } = yield* accounts.resolve({
							_tag: "Id",
							id: provider,
						});
						activity.goals.request(
							session_id,
							command_id,
							Schema.decodeUnknownSync(Schema.fromJsonString(GoalActionSchema))(
								goal,
							),
							PROVIDER_DRIVERS[driver].nativeGoalPause,
						);
						announce(
							session_id,
							activity.goals.sends(session_id, commands).resends,
						);
					}
				}).pipe(
					Effect.catch((cause) =>
						Effect.logWarning("Could not rebuild pending goal actions", cause),
					),
				);
			// The arm wakes per store: the daemon's, and each project's when it brings its own.
			const listenedStores = new Set<SqlClient.SqlClient>();
			const listenForTasks = (store: SqlClient.SqlClient) => {
				if (!listenedStores.has(store)) runBackground(rebuildGoals(store));
				listenedStores.add(store);
				const wakes = ledgerTasksWakes.get(store) ?? new Set();
				ledgerTasksWakes.set(store, wakes.add(onLedgerTasks));
				const commandWakes = ledgerNativeCommandsWakes.get(store) ?? new Set();
				ledgerNativeCommandsWakes.set(
					store,
					commandWakes.add(onLedgerNativeCommands),
				);
			};
			listenForTasks(sql);
			// 8.7: a server outlives a restart and stays listed before any event touches its session;
			// the arm's own first hand-over waits for the next event.
			for (const { session_id } of yield* sql<{
				session_id: string;
			}>`SELECT session_id FROM run_ledger_sessions WHERE state = 'Open'`) {
				const view = yield* loadLedgerView(session_id).pipe(
					Effect.provideService(SqlClient.SqlClient, sql),
				);
				// Published without an announcement: a restart alone moves no row.
				if (view?.servers?.size)
					activity.background.publish(session_id, view.tasks, view);
			}
			// A server's gate link moves its session's row too.
			activity.onServersMoved.add(announce);
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					activity.onServersMoved.delete(announce);
					for (const store of listenedStores) {
						ledgerTasksWakes.get(store)?.delete(onLedgerTasks);
						ledgerNativeCommandsWakes
							.get(store)
							?.delete(onLedgerNativeCommands);
					}
				}),
			);
			let testSdk = options.claudeSdk;
			const testModule = process.env["CONDUIT_TEST_CLAUDE_QUERY_MODULE"];
			if (process.env["NODE_ENV"] === "test" && process.send && testModule) {
				const imported: {
					readonly claudeSdk?: ProjectServicesConfig["claudeSdk"];
				} = yield* Effect.tryPromise({
					try: () => import(testModule),
					catch: (cause) =>
						new ProviderAdapterRecoveryError({
							operation: "loadTestSdk",
							cause,
						}),
				});
				testSdk = imported.claudeSdk;
				if (
					typeof testSdk?.query !== "function" ||
					typeof testSdk.titleQuery !== "function" ||
					typeof testSdk.fork?.readTranscript !== "function" ||
					typeof testSdk.fork?.forkSession !== "function"
				)
					return yield* new ProviderAdapterRecoveryError({
						operation: "loadTestSdk",
						cause:
							"Process test module must export Claude query, title and fork SDK functions",
					});
			}
			registry.registerInstance(
				yield* ClaudeDriver.create({
					accounts: accounts.snapshot,
					autoSettleAfterDays: settings.get.pipe(
						Effect.map((config) => config.autoSettleAfterDays),
					),
					daemonConfigDir: configDir,
					processTable,
					projectRootForSession,
					recoveryForSession,
					persistUserMessage,
					readThread,
					pageTools,
					...browserTools,
					approvals,
					sessionTools,
					claudeSettingsOverrides: () =>
						loadGlobalSettings(configDir).claudeSettings,
					...(options.claudeRunnerFactory
						? { runnerFactory: options.claudeRunnerFactory }
						: {}),
					...(testSdk?.query ? { queryFactory: testSdk.query } : {}),
					...(testSdk?.titleQuery
						? { generateTextQueryFactory: testSdk.titleQuery }
						: {}),
					...(testSdk?.fork ? { sessionForkSdk: testSdk.fork } : {}),
					...(testSdk?.subagentSdk ? { subagentSdk: testSdk.subagentSdk } : {}),
				}),
			);
			const openCodeInstanceIdFor = (
				sessionId: string,
				account?: { readonly id: string },
			) =>
				Effect.gen(function* () {
					return (
						account?.id ??
						(yield* bindings.getProviderForSession(sessionId)) ??
						Option.getOrUndefined(yield* accounts.defaultFor("opencode"))?.id
					);
				});
			registry.registerInstance(
				yield* OpenCodeDriver.create({
					configDir,
					clientForAccount: (account, directory) =>
						instances.use(account.id, directory ?? null),
					instanceIdForSession: (sessionId) =>
						bindings.getProviderForSession(sessionId),
					clientForSession: (sessionId) =>
						Effect.gen(function* () {
							const instanceId =
								yield* bindings.getProviderForSession(sessionId);
							const account = yield* accounts.resolve(
								instanceId === undefined
									? { _tag: "DriverDefault", driver: "opencode" }
									: { _tag: "Id", id: instanceId },
							);
							if (!PROVIDER_DRIVERS[account.driver].runsOpenCodeServer)
								return yield* Effect.fail(
									new Error("OpenCode session requires an OpenCode account"),
								);
							const project = yield* projectContext(sessionId);
							if (!project)
								return yield* Effect.fail(
									new Error(
										`Project services unavailable for session ${sessionId}`,
									),
								);
							const directory = yield* Context.get(
								project.context,
								SessionWorkspaceTag,
							).get(sessionId);
							return yield* instances.use(account.id, directory);
						}).pipe(
							Effect.mapError((cause) =>
								cause instanceof Error ? cause : new Error(String(cause)),
							),
						),
					hasWorktreeToolForSession: (sessionId, account) =>
						Effect.gen(function* () {
							const instanceId = yield* openCodeInstanceIdFor(
								sessionId,
								account,
							);
							const snapshot = yield* accounts.snapshot;
							return snapshot.accounts.some(
								(configured) =>
									configured.id === instanceId &&
									configured.driver === "opencode" &&
									configured.managed === true,
							);
						}),
					isManagedStoppedForSession: (sessionId, account) =>
						openCodeInstanceIdFor(sessionId, account).pipe(
							Effect.flatMap((instanceId) =>
								instanceId === undefined
									? Effect.succeed(false)
									: instances.isManagedStopped(instanceId),
							),
						),
					pageToolsEnabled: pageTools.enabled,
					browserToolsEnabled,
					cancelToolCalls: cancelConduitToolCalls({
						pageTools,
						...browserTools,
						approvals,
					}),
					...Option.match(yield* Effect.serviceOption(OpenCodeSessionIds), {
						onNone: () => ({}),
						onSome: (nativeSessions) => ({ nativeSessions }),
					}),
				}),
			);
			registry.registerInstance(
				yield* makeCursorProviderRuntime(
					{
						daemonConfigDir: configDir,
						processTable,
						accounts: accounts.snapshot,
						autoSettleAfterDays: settings.get.pipe(
							Effect.map((config) => config.autoSettleAfterDays),
						),
						projectRootForSession,
						recoveryForSession,
						persistUserMessage,
					},
					{ read, state },
					{
						pageTools,
						...browserTools,
						readThread,
						approvals,
						sessionTools,
					},
				),
			);
			registry.registerInstance(
				yield* makeCodexProviderRuntime(
					{
						daemonConfigDir: configDir,
						processTable,
						accounts: accounts.snapshot,
						autoSettleAfterDays: settings.get.pipe(
							Effect.map((config) => config.autoSettleAfterDays),
						),
						projectRootForSession,
						recoveryForSession,
						persistUserMessage,
					},
					{ read, state, sql },
					// 8.7 Declared from Codex's mark tool, the runner's session the caller: the daemon's
					// watcher records or refuses it, as MarkServer does.
					(sessionId, { port, role }) =>
						Effect.map(watcher.mark({ sessionId, port, role }), (outcome) =>
							outcome.kind === "marked"
								? ({ ok: true } as const)
								: ({
										ok: false,
										reason:
											outcome.kind === "rejected"
												? outcome.reason
												: "This session is not in an open project",
									} as const),
						),
					{
						pageTools,
						...browserTools,
						readThread,
						approvals,
						sessionTools,
					},
				),
			);
			const configuredAccounts = yield* accounts.snapshot;
			// A crash can leave admitted work without a runner registration, even
			// after its account was removed. Those projects also lend recovery state.
			const recoveryProviderIds = [
				...new Set([
					"claude",
					"cursor",
					"codex",
					MANAGED_OPENCODE_ACCOUNT_ID,
					...configuredAccounts.accounts.map((account) => account.id),
					...configuredAccounts.deleted.map((account) => account.id),
				]),
			];
			const recoveryProjects: string[] = [];
			for (const [projectId, entry] of HashMap.entries(
				yield* Ref.get(projects),
			)) {
				if (unavailable.has(projectId) || !existsSync(entry.project.folders[0]))
					continue;
				const needsRecovery = yield* Effect.gen(function* () {
					const runners = yield* Effect.try(() =>
						discoverRunners(entry.project.folders[0], configDir, processTable),
					);
					// Controls can outlive both their runner and session projection.
					// Lend their registered project's services before the first drain.
					const pendingCommands =
						yield* sql`SELECT 1 FROM provider_command_outbox
						WHERE project_key = ${projectId} AND status IN ('pending', 'running', 'retryable_failed') LIMIT 1`;
					return (
						runners.length > 0 ||
						pendingCommands.length > 0 ||
						(yield* hasProviderRecoveryCandidate(
							entry.project,
							recoveryProviderIds,
						).pipe(Effect.provideService(PersistenceStore, store)))
					);
				}).pipe(
					Effect.mapError(
						(cause) =>
							new ProviderAdapterRecoveryError({
								operation: "discoverProjects",
								cause,
							}),
					),
				);
				if (needsRecovery) recoveryProjects.push(projectId);
			}
			const waiting = new Set(recoveryProjects);
			const ready = yield* Deferred.make<void>();
			const projectFailed = (projectId: string) =>
				Effect.gen(function* () {
					waiting.delete(projectId);
					if (waiting.size === 0) yield* Deferred.succeed(ready, undefined);
				});
			if (waiting.size === 0) yield* Deferred.succeed(ready, undefined);
			const recovery = yield* Effect.gen(function* () {
				yield* Deferred.await(ready);
				for (const providerId of registry.listProviders()) {
					const adapter = registry.getInstance(providerId);
					if (adapter instanceof RunnerProviderInstance)
						yield* adapter
							.recoverProjectContextsEffect(recoveryForSession)
							.pipe(Effect.provideService(SqlClient.SqlClient, sql));
				}
				recovered = true;
			}).pipe(
				Effect.mapError(
					(cause) =>
						new ProviderAdapterRecoveryError({ operation: "recover", cause }),
				),
				Effect.forkIn(scope),
			);
			return {
				registry,
				processTable,
				pageTools,
				...browserTools,
				readThread,
				approvals,
				sessionTools,
				bindSessionOrchestration: (service) =>
					Ref.set(orchestration, Option.some(service)),
				...(testSdk?.fork && { claudeSessionForkSdk: testSdk.fork }),
				shutdown,
				projectContext: (projectId) =>
					Option.fromUndefinedOr(
						borrowed.get(projectId)?.ready
							? borrowed.get(projectId)?.context
							: undefined,
					),
				recoveryProjects,
				recover: Fiber.join(recovery),
				upgradeRunners: Effect.forEach(
					registry
						.listProviders()
						.map((providerId) => registry.getInstance(providerId))
						.filter((adapter) => adapter instanceof RunnerProviderInstance),
					(adapter) => adapter.startUpgradesEffect,
					{ discard: true },
				),
				projectFailed,
				recoverDetachedSession: (sessionId) =>
					projectBorrows.withPermits(1)(
						Effect.gen(function* () {
							const project = yield* projectContext(sessionId);
							if (!project?.ready) return;
							const engine = Context.get(
								project.context,
								OrchestrationEngineTag,
							);
							for (const providerId of registry.listProviders()) {
								const adapter = registry.getInstance(providerId);
								if (adapter instanceof RunnerProviderInstance) {
									const attached = yield* adapter
										.attachSessionsEffect(
											[sessionId],
											recoveryForSession,
											(...args) => engine.ownsPendingSend(...args),
										)
										.pipe(
											Effect.provideService(SqlClient.SqlClient, sql),
											Effect.exit,
										);
									if (Exit.isFailure(attached)) {
										if (Failure.isInterruptedOnly(attached.cause))
											return yield* Effect.interrupt;
										yield* markProjectUnavailable(
											unavailable,
											project.projectId,
											"Provider attachment recovery failed",
										);
										yield* projectFailed(project.projectId);
										return yield* Effect.logError(
											"Detached provider attachment recovery failed",
											attached.cause,
										);
									}
								}
							}
						}).pipe(
							Effect.catch((cause) =>
								Effect.logError(
									"Could not resolve detached session's project",
									cause,
								),
							),
						),
					),
				registerProject: (
					projectId,
					context,
					onBackgroundWorkChanged,
					ownsPendingSend,
					preWarm,
				) =>
					projectBorrows.withPermits(1)(
						Effect.gen(function* () {
							const project = {
								context,
								ready: false,
								...(onBackgroundWorkChanged ? { onBackgroundWorkChanged } : {}),
								...(preWarm ? { preWarm } : {}),
							};
							borrowed.set(projectId, project);
							listenForTasks(Context.get(context, SqlClient.SqlClient));
							yield* Effect.addFinalizer(() =>
								projectBorrows.withPermits(1)(
									Effect.gen(function* () {
										if (borrowed.get(projectId) !== project) return;
										const sessions = yield* sql<{
											readonly id: string;
										}>`SELECT id FROM sessions WHERE project_id = ${projectId}`.pipe(
											Effect.catch((cause) =>
												Effect.logError(
													"Could not release project provider sessions",
													cause,
												).pipe(Effect.as([])),
											),
										);
										for (const providerId of registry.listProviders()) {
											const adapter = registry.getInstance(providerId);
											if (adapter instanceof RunnerProviderInstance)
												yield* adapter.releaseSessionsEffect(
													sessions.map((session) => session.id),
												);
										}
										if (borrowed.get(projectId) === project)
											borrowed.delete(projectId);
									}),
								),
							);
							if (recovered) {
								const sessions = yield* sql<{
									readonly id: string;
									readonly awaiting_intake: string | null;
									readonly request_sequence: number | null;
									readonly attempt_count: number | null;
								}>`SELECT sessions.id, command.command_id AS awaiting_intake, command.request_sequence, command.attempt_count
								FROM sessions LEFT JOIN provider_command_outbox command ON command.request_sequence = (
									SELECT command.request_sequence FROM provider_command_outbox command JOIN provider_runs run ON run.id = command.run_id
									WHERE command.session_id = sessions.id AND command.effect_type = 'send_turn'
										AND command.status = 'running' AND run.status = 'pending' AND run.started_at IS NULL
										AND NOT EXISTS (
									SELECT 1 FROM provider_runs started WHERE started.session_id = sessions.id
										AND started.status IN ('pending', 'running') AND started.started_at IS NOT NULL
										)
									ORDER BY command.request_sequence LIMIT 1
								) WHERE sessions.project_id = ${projectId}`.pipe(Effect.orDie);
								for (const providerId of registry.listProviders()) {
									const adapter = registry.getInstance(providerId);
									if (adapter instanceof RunnerProviderInstance)
										yield* adapter
											.attachSessionsEffect(
												// The daemon drain still owns unstarted sends across a
												// reopen gap; replacement must not settle them as orphans.
												sessions
													.filter(
														({
															id,
															awaiting_intake,
															request_sequence,
															attempt_count,
														}) =>
															!(
																awaiting_intake &&
																request_sequence !== null &&
																attempt_count !== null &&
																ownsPendingSend?.(
																	id,
																	awaiting_intake,
																	request_sequence,
																	attempt_count,
																)
															),
													)
													.map(({ id }) => id),
												recoveryForSession,
												ownsPendingSend,
											)
											.pipe(
												Effect.provideService(SqlClient.SqlClient, sql),
												Effect.orDie,
											);
								}
							}
							// Recovery may use the context above, but the drain can borrow
							// it only after attachment has finished classifying old commands.
							project.ready = true;
						}).pipe(
							Effect.onExit((exit) =>
								Effect.gen(function* () {
									if (
										Exit.isFailure(exit) &&
										!Failure.isInterruptedOnly(exit.cause)
									)
										yield* markProjectUnavailable(
											unavailable,
											projectId,
											"Provider attachment recovery failed",
										);
									yield* projectFailed(projectId);
								}),
							),
						),
					),
			} satisfies ProviderAdapters["Service"];
		}),
	);
