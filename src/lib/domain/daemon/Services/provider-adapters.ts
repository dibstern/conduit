import { Context, Data, type Effect, type Option, type Scope } from "effect";
import type { SqlClient } from "effect/sql";
import type { BrowserToolCalls } from "../../../page-tool/browser-tool-calls.js";
import type { PageToolCalls } from "../../../page-tool/page-tool-calls.js";
import type { ClaudeEventPersistEffectTag } from "../../../persistence/effect/claude-event-persist-effect.js";
import type { EventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import type { ProjectionRunnerEffectTag } from "../../../persistence/effect/projection-runner-effect.js";
import type { ProviderStateEffectTag } from "../../../persistence/effect/provider-state-effect.js";
import type { ReadQueryEffectTag } from "../../../persistence/effect/read-query-effect.js";
import type { ClaudeSessionForkSdk } from "../../../provider/claude/claude-session-fork.js";
import type {
	ConduitApprovals,
	ConduitToolServices,
} from "../../../provider/conduit-tools.js";
import type { OrchestrationEngine } from "../../../provider/orchestration-engine.js";
import type { ProviderRegistry } from "../../../provider/provider-registry.js";
import type { ProcessTable } from "../../../provider/runner/process-table.js";
import type { GoalResend } from "../../../session/session-goals.js";
import type { PersistenceProjectTag } from "../../persistence/Services/persistence-service.js";
import type { InputDraftsTag } from "../../project-services/Services/input-drafts.js";
import type { PendingInteractionServiceTag } from "../../project-services/Services/pending-interaction-service.js";
import type { ProviderRuntimeIngestionTag } from "../../project-services/Services/provider-runtime-ingestion-service.js";
import type { OrchestrationEngineTag } from "../../project-services/Services/services.js";
import type { OverridesStateTag } from "../../project-services/Services/session-overrides-state.js";
import type { SessionWorkspaceTag } from "../../project-services/Services/session-workspace.js";
import type { SessionOrchestrationService } from "./session-orchestration.js";

/** Project-owned services borrowed only while that project is open. */
export type ProviderAdapterProjectContext =
	| SqlClient.SqlClient
	| InputDraftsTag
	| PersistenceProjectTag
	| ClaudeEventPersistEffectTag
	| EventStoreEffectTag
	| ProjectionRunnerEffectTag
	| ProviderStateEffectTag
	| ReadQueryEffectTag
	| ProviderRuntimeIngestionTag
	| OrchestrationEngineTag
	| PendingInteractionServiceTag
	| OverridesStateTag
	| SessionWorkspaceTag;

export class ProviderAdapterRecoveryError extends Data.TaggedError(
	"ProviderAdapterRecoveryError",
)<{ readonly operation: string; readonly cause: unknown }> {}

/** One adapter per driver; project sinks are scoped borrows. */
export class ProviderAdapters extends Context.Service<
	ProviderAdapters,
	{
		readonly registry: ProviderRegistry;
		readonly processTable: ProcessTable;
		/** Answers page tool calls for every driver that offers them; one ledger of calls in flight. */
		readonly pageTools: PageToolCalls;
		/** Answers browser tool calls on the session's Browser Tabs; absent when the daemon has none. */
		readonly browserTools?: BrowserToolCalls;
		/** Reads a session's history for conduit_thread_read, whichever driver calls it. */
		readonly readThread: NonNullable<ConduitToolServices["readThread"]>;
		/** conduit's own permission prompt for the tools that ask first, whichever driver calls them. */
		readonly approvals: ConduitApprovals;
		/** Answers Session Orchestration's tools as the calling session, whichever driver calls them. */
		readonly sessionTools: NonNullable<ConduitToolServices["sessionTools"]>;
		/** Session Orchestration reads threads through these adapters, so it is built after them and bound here. */
		readonly bindSessionOrchestration: (
			orchestration: SessionOrchestrationService,
		) => Effect.Effect<void>;
		/** A test seam's Claude fork SDK; launches use the real SDK without one. */
		readonly claudeSessionForkSdk?: ClaudeSessionForkSdk;
		/** Shared by early terminal drain and the owner's acquisition finalizer. */
		readonly shutdown: Effect.Effect<void>;
		readonly projectContext: (
			projectId: string,
		) => Option.Option<Context.Context<ProviderAdapterProjectContext>>;
		/** Projects opening at startup that must lend their services before recovery can run. */
		readonly recoveryProjects: readonly string[];
		readonly registerProject: (
			projectId: string,
			context: Context.Context<ProviderAdapterProjectContext>,
			onBackgroundWorkChanged?: (
				sessionId: string,
				resends?: readonly GoalResend[],
			) => void,
			ownsPendingSend?: OrchestrationEngine["ownsPendingSend"],
			/** Launches a session's provider for a native command (1xjj0). */
			preWarm?: (sessionId: string) => Effect.Effect<void, unknown>,
		) => Effect.Effect<void, never, Scope.Scope>;
		readonly projectFailed: (projectId: string) => Effect.Effect<void>;
		readonly recoverDetachedSession: (sessionId: string) => Effect.Effect<void>;
		/** All callers share one daemon-owned recovery fiber and its result. */
		readonly recover: Effect.Effect<void, ProviderAdapterRecoveryError>;
		/** Lets runner upgrades start; Background runs it after recover, once the daemon is serving. */
		readonly upgradeRunners: Effect.Effect<void>;
	}
>()("ProviderAdapters") {}
