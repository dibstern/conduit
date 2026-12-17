import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Account } from "../contracts/account.js";
import { PROVIDER_DRIVERS } from "../contracts/provider-instance.js";
import { AccountDirectory } from "../domain/daemon/Services/account-directory.js";
import { AgentServiceTag } from "../domain/project-services/Services/agent-service.js";
import { resolveSessionFolders } from "../domain/project-services/Services/provider-turn-dispatch.js";
import { OrchestrationEngineTag } from "../domain/project-services/Services/services.js";
import { sessionPermissionMode } from "../domain/project-services/Services/session-manager-permission-mode.js";
import { sessionModel } from "../domain/project-services/Services/session-overrides-state.js";
import {
	claudeAccountState,
	ProviderStateEffectTag,
} from "../persistence/effect/provider-state-effect.js";
import {
	ReadQueryEffectTag,
	sessionGoalState,
} from "../persistence/effect/read-query-effect.js";
import { makePrepareTurn } from "../provider/claude/prepare-turn.js";
import { isClaudeResumeRefused } from "../provider/event-sink-errors.js";
import { ProviderRegistryTag } from "../provider/provider-registry.js";
import { harnessForModelProvider } from "../provider/turn-settings.js";
import { isPreparing } from "../session/session-workspace.js";

/** The session's row once its folders are ready; a preparing launch starts its runner when ready. */
const readySession = (sessionId: string) =>
	ReadQueryEffectTag.pipe(
		Effect.flatMap((readQuery) => readQuery.getSession(sessionId)),
		Effect.map((session) =>
			session && !isPreparing(session) ? session : undefined,
		),
	);

/**
 * Resolve the same launch inputs as a send without admitting a turn. `forCommand` launches a
 * native command's provider too where nothing else pre-warms it (Codex), since that command
 * starts the provider by itself (CONTRACT.md 8.5, 8.6).
 */
export const preWarmSession = (
	sessionId: string,
	resolvedAccount?: Account,
	options?: { readonly forCommand?: true },
) =>
	OrchestrationEngineTag.pipe(
		Effect.flatMap((engine) =>
			engine.preparePreWarmSessionEffect(
				sessionId,
				Effect.gen(function* () {
					const readQuery = yield* ReadQueryEffectTag;
					const initialSession = yield* readySession(sessionId);
					if (!initialSession) return;
					const registry = yield* ProviderRegistryTag;
					const providerId =
						yield* engine.getProviderForSessionEffect(sessionId);
					if (!providerId) return;
					const account =
						resolvedAccount ??
						(yield* (yield* AccountDirectory).resolve({
							_tag: "Id",
							id: providerId,
						}));
					const traits = PROVIDER_DRIVERS[account.driver];
					// Claude prepares its native resume from its account folder.
					const claudeFolder =
						traits.supportsNativeResume && "folder" in account
							? account.folder
							: undefined;
					if (
						!claudeFolder &&
						!(options?.forCommand && traits.supportsGoalState)
					)
						return;
					const instance = registry.getInstance(account.driver);
					if (!instance?.preWarmSessionEffect) return;

					const model = sessionModel(initialSession);
					if (
						model &&
						harnessForModelProvider(model.providerID) !== account.driver
					)
						return;
					const providerState = yield* ProviderStateEffectTag;
					const agentService = yield* AgentServiceTag;
					const agent = yield* agentService.getActiveAgent(sessionId);
					const variant = initialSession.variant;
					const contextWindow = initialSession.context_window;
					const state = yield* providerState.getState(sessionId);
					const folders = yield* resolveSessionFolders(initialSession);
					const call = yield* engine.resolveCallContextEffect({
						sessionId,
						account,
						workspaceRoot: folders.workspaceRoot,
						extraFolders: folders.extraFolders,
						prepareShellEnv: true,
						requireRoutableAccount: true,
					});
					const prepareTurn = claudeFolder
						? yield* makePrepareTurn({
								configDir: claudeFolder,
								folderSource: "account",
								agent,
								workspaceRoot: folders.workspaceRoot,
							})
						: undefined;
					let prepared = prepareTurn
						? yield* prepareTurn(sessionId, account.id)
						: undefined;
					// A native command adopts this launch with the session's goal and tokens (1xjj0).
					const history = traits.needsPriorHistoryMetadata
						? yield* readQuery.getSessionHistoryMetadata(sessionId)
						: undefined;
					// Skip preparation if the session disappeared or changed provider.
					const session = yield* readQuery.getSession(sessionId);
					if (
						!session ||
						(yield* engine.getProviderForSessionEffect(sessionId)) !==
							providerId
					)
						return;
					const permissionMode = yield* sessionPermissionMode(session);
					for (let attempt = 0; attempt < 2; attempt++) {
						const warmed = yield* Effect.result(
							instance.preWarmSessionEffect({
								sessionId,
								...folders,
								account,
								...call,
								providerState: state,
								instanceId: account.id,
								...(prepared
									? {
											nativeThread: prepared.nativeThread,
											resumeSessionId: prepared.resumeSessionId,
											resumeSessionAt: prepared.resumeSessionAt,
											forkSession: prepared.forkSession,
											clearInheritedGoal: prepared.clearInheritedGoal,
											configDir: prepared.configDir,
											folderSource: "account" as const,
										}
									: {}),
								...(traits.supportsGoalState
									? { goalState: sessionGoalState(session) }
									: {}),
								...(history
									? { cumulativeTokens: history.cumulativeTokens }
									: {}),
								...(model
									? {
											model: {
												providerId: model.providerID,
												modelId: model.modelID,
											},
										}
									: {}),
								permissionMode,
								...(session.side_thread === 1 ? { sideThread: true } : {}),
								...(agent ? { agent } : {}),
								...(variant ? { variant } : {}),
								...(contextWindow ? { contextWindow } : {}),
							}),
						);
						if (warmed._tag === "Success") return;
						if (
							attempt > 0 ||
							!prepareTurn ||
							!prepared?.clearInheritedGoal ||
							!isClaudeResumeRefused(warmed.failure)
						)
							return yield* Effect.fail(warmed.failure);
						// A rejected warm fork must not be retried by the following send.
						yield* claudeAccountState(
							yield* SqlClient.SqlClient,
							sessionId,
							account.id,
						).recordForkRefused();
						prepared = yield* prepareTurn(sessionId, account.id);
					}
				}),
			),
		),
	);
