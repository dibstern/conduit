import { type Cause, Context, Effect, Layer, Option } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Account, AccountRef } from "../../../contracts/account.js";
import type { AccountUnroutable } from "../../../contracts/limit-recovery.js";
import {
	type AccountId,
	PROVIDER_DRIVERS,
} from "../../../contracts/provider-instance.js";
import type { Agent } from "../../../instance/sdk-types.js";
import type { EventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import type { ProjectionRunnerEffectTag } from "../../../persistence/effect/projection-runner-effect.js";
import {
	type ReadQueryEffectError,
	ReadQueryEffectTag,
} from "../../../persistence/effect/read-query-effect.js";
import { harnessForModelProvider } from "../../../provider/turn-settings.js";
import type { ProviderAgentInfo } from "../../../provider/types.js";
import { AccountDirectory } from "../../daemon/Services/account-directory.js";
import { OpenCodeInstancesTag } from "../../daemon/Services/opencode-instances-service.js";
import { ConfigTag, LoggerTag, OrchestrationEngineTag } from "./services.js";
import type { SessionManagerError } from "./session-manager-error.js";
import { selectSessionSetting } from "./session-model-settings.js";
import {
	getDefaultModel,
	type OverridesStateTag,
	sessionAgent,
} from "./session-overrides-state.js";
import { SessionWorkspaceTag } from "./session-workspace.js";

export interface WireAgent {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly model?: string;
}

export interface AgentProviderScope {
	readonly id: "opencode" | "claude";
	readonly name: "OpenCode" | "Claude";
}

export interface AgentList {
	readonly instanceId?: AccountId;
	readonly providerScope: AgentProviderScope;
	readonly agents: readonly WireAgent[];
	readonly activeAgentId?: string;
}

export interface SwitchAgentInput {
	readonly clientId: string;
	readonly sessionId: string | undefined;
	readonly agentId: string;
}

/**
 * Filter agents for the mode switcher UI.
 *
 * Matches OpenCode's own TUI behavior: show only non-subagent, non-hidden
 * agents (i.e. `mode !== "subagent" && !hidden`). This shows "build", "plan",
 * and any custom agents with mode "primary" or "all".
 *
 * Falls back to a hardcoded blocklist when mode/hidden fields are absent
 * (older OpenCode versions).
 */
const HIDDEN_AGENT_NAMES = new Set([
	"title",
	"compaction",
	"summary",
	"summarize",
	"compact",
]);

export function filterAgents(rawAgents: Agent[]): WireAgent[] {
	return rawAgents
		.map((a) => ({
			id: a.name || a.id || "",
			name: a.name || a.id || "",
			...(a.description != null && { description: a.description }),
			mode: a.mode,
			hidden: a.hidden,
		}))
		.filter((a) => {
			if (!a.id) return false;
			if (a.mode !== undefined || a.hidden !== undefined) {
				return a.mode !== "subagent" && !a.hidden;
			}
			return !HIDDEN_AGENT_NAMES.has(a.id.toLowerCase());
		})
		.map(({ id, name, description }) => ({
			id,
			name,
			...(description != null && { description }),
		}));
}

export function toWireAgents(
	agents: readonly ProviderAgentInfo[],
): WireAgent[] {
	return agents.map((agent) => ({
		id: agent.id,
		name: agent.name,
		...(agent.description ? { description: agent.description } : {}),
		...(agent.model ? { model: agent.model } : {}),
	}));
}

export interface AgentService {
	listAgents(
		activeSessionId: string | undefined,
		accountRef?: AccountRef,
	): Effect.Effect<
		AgentList,
		| Cause.UnknownError
		| AccountUnroutable
		| ReadQueryEffectError
		| SqlError
		| SessionManagerError
	>;
	getActiveAgent(
		sessionId: string,
	): Effect.Effect<string | undefined, ReadQueryEffectError | SqlError>;
	switchAgent(
		input: SwitchAgentInput,
	): Effect.Effect<void, SessionManagerError>;
}

/** The session row and the global defaults the agent service reads and commits to. */
type SessionAgentState =
	| OverridesStateTag
	| ReadQueryEffectTag
	| EventStoreEffectTag
	| ProjectionRunnerEffectTag
	| SqlClient.SqlClient;

export class AgentServiceTag extends Context.Service<
	AgentServiceTag,
	AgentService
>()("AgentService") {}

const describeError = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const OPENCODE_PROVIDER_SCOPE: AgentProviderScope = {
	id: "opencode",
	name: "OpenCode",
};

const CLAUDE_PROVIDER_SCOPE: AgentProviderScope = {
	id: "claude",
	name: "Claude",
};

const withActiveAgent = (
	agents: readonly WireAgent[],
	sessionId: string | undefined,
	clearMissing: boolean,
) =>
	Effect.gen(function* () {
		if (!sessionId) return { agents };
		const row = yield* (yield* ReadQueryEffectTag).getSession(sessionId);
		const activeAgentId = yield* sessionAgent(row);
		if (!activeAgentId) return { agents };
		if (agents.some((agent) => agent.id === activeAgentId)) {
			return { agents, activeAgentId };
		}
		// Only the session's own pick is cleared; the default agent is a global setting.
		if (clearMissing && row?.agent) {
			yield* selectSessionSetting("session.agent_changed", {
				sessionId,
				agent: "",
			});
		}
		return { agents };
	});

const scopedAgentList = (
	providerScope: AgentProviderScope,
	agents: readonly WireAgent[],
	sessionId: string | undefined,
	instanceId?: AccountId,
	clearMissing = instanceId === undefined,
) =>
	Effect.map(withActiveAgent(agents, sessionId, clearMissing), (result) => ({
		...(instanceId === undefined ? {} : { instanceId }),
		providerScope,
		...result,
	}));

export const AgentServiceLive: Layer.Layer<
	AgentServiceTag,
	never,
	| ConfigTag
	| OpenCodeInstancesTag
	| LoggerTag
	| OrchestrationEngineTag
	| AccountDirectory
	| SessionWorkspaceTag
	| SessionAgentState
> = Layer.effect(
	AgentServiceTag,
	Effect.gen(function* () {
		const config = yield* ConfigTag;
		const instances = yield* OpenCodeInstancesTag;
		const log = yield* LoggerTag;
		const engine = yield* OrchestrationEngineTag;
		const directory = yield* AccountDirectory;
		const workspace = yield* SessionWorkspaceTag;
		const sessionState = yield* Effect.context<SessionAgentState>();
		const provideSessionState = <A, E>(
			effect: Effect.Effect<A, E, SessionAgentState>,
		) => Effect.provide(effect, sessionState);

		return {
			listAgents: (activeSessionId, accountRef) =>
				Effect.gen(function* () {
					const boundId =
						accountRef === undefined && activeSessionId
							? yield* engine.getProviderForSessionEffect(activeSessionId)
							: undefined;
					const defaultModel =
						accountRef === undefined && boundId === undefined
							? yield* provideSessionState(getDefaultModel())
							: undefined;
					const account = yield* directory.resolve(
						accountRef ??
							(boundId === undefined
								? {
										_tag: "DriverDefault",
										driver: defaultModel
											? harnessForModelProvider(defaultModel.providerID)
											: "opencode",
									}
								: { _tag: "Id", id: boundId }),
					);
					const instanceId =
						accountRef === undefined && boundId === undefined
							? undefined
							: account.id;
					const clearMissing = accountRef === undefined;
					const listClaudeAgents = (claude: Account) =>
						Effect.gen(function* () {
							const result = yield* Effect.result(
								engine.dispatchEffect({
									type: "discover",
									providerId: "claude",
									account: claude,
									...(activeSessionId ? { sessionId: activeSessionId } : {}),
								}),
							);
							if (result._tag === "Failure")
								log.warn(
									`Failed to discover Claude agents: ${describeError(result.failure)}`,
								);
							return yield* provideSessionState(
								scopedAgentList(
									CLAUDE_PROVIDER_SCOPE,
									result._tag === "Success"
										? toWireAgents(result.success.agents ?? [])
										: [],
									activeSessionId,
									instanceId,
									clearMissing,
								),
							);
						});
					if (PROVIDER_DRIVERS[account.driver].catalogSource === "discovery")
						return yield* listClaudeAgents(account);

					// A session in a worktree or another folder reads that folder's agents.
					const running = yield* instances.ifRunning(
						account.id,
						activeSessionId
							? yield* workspace
									.get(activeSessionId)
									.pipe(Effect.orElseSucceed(() => config.projectDir))
							: config.projectDir,
					);
					if (Option.isNone(running)) {
						// A stopped instance has no catalog to validate the saved selection against.
						return yield* provideSessionState(
							scopedAgentList(
								OPENCODE_PROVIDER_SCOPE,
								[],
								activeSessionId,
								instanceId,
								false,
							),
						);
					}
					const result = yield* Effect.result(
						Effect.tryPromise(() => running.value.app.agents()),
					);
					if (result._tag === "Success")
						return yield* provideSessionState(
							scopedAgentList(
								OPENCODE_PROVIDER_SCOPE,
								filterAgents(result.success),
								activeSessionId,
								instanceId,
								clearMissing,
							),
						);
					log.warn(
						`Failed to discover OpenCode agents: ${describeError(result.failure)}`,
					);
					if (accountRef !== undefined)
						return yield* provideSessionState(
							scopedAgentList(
								OPENCODE_PROVIDER_SCOPE,
								[],
								activeSessionId,
								instanceId,
								clearMissing,
							),
						);
					if (boundId === undefined) {
						log.warn(
							`Failed to discover OpenCode agents; falling back to Claude agents: ${describeError(result.failure)}`,
						);
						return yield* listClaudeAgents(
							yield* directory.resolve({
								_tag: "DriverDefault",
								driver: "claude",
							}),
						);
					}
					return yield* Effect.fail(result.failure);
				}).pipe(Effect.scoped),
			getActiveAgent: (sessionId) =>
				provideSessionState(
					Effect.flatMap(
						Effect.flatMap(ReadQueryEffectTag, (read) =>
							read.getSession(sessionId),
						),
						sessionAgent,
					),
				),
			switchAgent: ({ clientId, sessionId, agentId }) =>
				Effect.gen(function* () {
					if (!agentId) return;
					if (sessionId) {
						yield* provideSessionState(
							selectSessionSetting("session.agent_changed", {
								sessionId,
								agent: agentId,
							}),
						);
					} else {
						log.warn(
							`client=${clientId} agent switch with no session - ignoring`,
						);
					}
					log.info(
						`client=${clientId} session=${sessionId ?? "?"} Switched to: ${agentId}`,
					);
				}),
		};
	}),
);
