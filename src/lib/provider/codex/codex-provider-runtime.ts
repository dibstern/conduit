import { Effect, Option, Schema, type Scope } from "effect";
import type { SqlClient } from "effect/sql";
import {
	CanonicalEvents,
	SessionUsageLimitedPayloadSchema,
} from "../../contracts/stored-event.js";
import { Usage } from "../../domain/daemon/Services/usage.js";
import type { PageToolCalls } from "../../page-tool/page-tool-calls.js";
import type { ProviderStateEffect } from "../../persistence/effect/provider-state-effect.js";
import type { ReadQueryEffect } from "../../persistence/effect/read-query-effect.js";
import {
	type ConduitApprovals,
	type ConduitToolServices,
	cancelConduitToolCalls,
} from "../conduit-tools.js";
import { makeProcessSessionRunner } from "../runner/process-session-runner.js";
import { connectRunner } from "../runner/runner-connection.js";
import type {
	ServerMarkInput,
	ServerMarkResult,
} from "../runner/runner-protocol.js";
import {
	makeRunnerProviderInstance,
	type RunnerProviderInstance,
	type RunnerProviderInstanceDeps,
} from "../runner/runner-provider-instance.js";
import { invalidateCodexAuth } from "./codex-discovery.js";
import { codexAccountHome } from "./codex-home.js";
import { makeCodexRunnerDriver } from "./codex-runner-driver.js";

const isUsageLimit = Schema.is(SessionUsageLimitedPayloadSchema);
const isTurnError = Schema.is(CanonicalEvents["turn.error"].payload);

export const makeCodexProviderRuntime = (
	deps: RunnerProviderInstanceDeps,
	persistence: {
		readonly read: ReadQueryEffect;
		readonly state: Omit<ProviderStateEffect, "projectId">;
		readonly sql: SqlClient.SqlClient;
	},
	/** 8.7 Declared: the mark tool's call, answered for the runner's session. */
	markServer: (
		sessionId: string,
		input: ServerMarkInput,
	) => Effect.Effect<ServerMarkResult, unknown>,
	/** What answers conduit tool calls; without page tool calls, no runner declares page tools. */
	conduitTools: {
		readonly pageTools?: PageToolCalls;
		readonly browserTools?: ConduitToolServices["browserTools"];
		readonly readThread?: ConduitToolServices["readThread"];
		readonly approvals?: ConduitApprovals;
		readonly sessionTools?: ConduitToolServices["sessionTools"];
	} = {},
): Effect.Effect<RunnerProviderInstance, never, Scope.Scope> =>
	Effect.gen(function* () {
		const { read } = persistence;
		const driver = makeCodexRunnerDriver(persistence, deps.daemonConfigDir);
		const usage = Option.getOrUndefined(yield* Effect.serviceOption(Usage));
		return yield* makeRunnerProviderInstance(
			{
				...deps,
				cancelToolCalls: cancelConduitToolCalls(conduitTools),
			},
			driver,
			(emit) =>
				makeProcessSessionRunner(
					{
						...deps,
						projectRootForSession:
							deps.projectRootForSession ?? (() => Effect.succeed(undefined)),
					},
					(output, sessionId) =>
						Effect.gen(function* () {
							if (
								output.type === "event" &&
								output.event.type === "turn.error" &&
								isTurnError(output.event.data) &&
								output.event.data.code === "auth_required"
							) {
								const failedSessionId = output.event.sessionId;
								yield* Effect.gen(function* () {
									const session = yield* read.getSession(failedSessionId);
									const accounts = yield* deps.accounts;
									const account = accounts.accounts.find(
										(candidate) =>
											candidate.driver === "codex" &&
											candidate.id === session?.provider,
									);
									if (account)
										invalidateCodexAuth(
											codexAccountHome(account, deps.daemonConfigDir),
										);
								}).pipe(
									Effect.catch((failure) =>
										Effect.logWarning(
											"Codex authentication cache could not be invalidated",
											failure,
										),
									),
								);
							}
							if (
								output.type === "event" &&
								output.event.type === "session.usage_limited" &&
								isUsageLimit(output.event.data) &&
								output.event.data.resetsAt === undefined
							) {
								const data = output.event.data;
								// A footer probe may have observed the reset while this turn was
								// running. Read it at failure, not from the turn's intake snapshot.
								const reading = yield* usage?.latest(data.instanceId) ??
									Effect.succeed(undefined);
								const modelId = output.event.metadata?.["modelId"];
								const limitId =
									reading?.windows.find(
										(window) => modelId && window.modelId === modelId,
									)?.limitId ?? data.rateLimitType;
								const resets =
									reading?.windows.flatMap((window) =>
										window.limitId === limitId &&
										window.utilization >= 100 &&
										window.resetsAt
											? [Date.parse(window.resetsAt) / 1000]
											: [],
									) ?? [];
								if (resets.length)
									return yield* emit(
										{
											...output,
											event: {
												...output.event,
												data: {
													...data,
													rateLimitType: limitId,
													resetsAt: Math.max(...resets),
												},
											},
										},
										sessionId,
									);
							}
							return yield* emit(output, sessionId);
						}),
					{
						driverKind: "codex",
						prepareStoredTurnEffect: driver.prepareTurnEffect,
						coldUpgrade: true,
						connect: (options) =>
							connectRunner({
								...options,
								markServer,
								...conduitTools,
							}),
						settingsDeferredCode: "codex_settings_deferred",
						snapshotCommandSettings: () => ({}),
						// No upgrade warm: a pre-warm launches Codex, beside the old runner's app-server.
						loginChange: () => "None",
					},
				),
		);
	});
