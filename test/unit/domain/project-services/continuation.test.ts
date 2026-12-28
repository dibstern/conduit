// Failure modes: a driver mismatch reaches the quota probe; stale selection
// loses to busy/quota; a busy session probes or appends; a fresh refusal writes
// recovery/events; a session moves or starts a turn while the probe is pending.
// All refusals must leave the event stream untouched and never dispatch a turn.
// Probe-reading failures: Try again refuses from the prior reading while the
// fresh read is still running, where an unanswered probe went ahead; a
// settled limited reading stops refusing.
// Account-routing failures: a legacy binding selects the wrong receipt/login;
// prewarm rereads stale or invalid disk config; an unknown account is ignored;
// revalidation re-resolves an account instead of keeping the admitted snapshot.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	accountsStateFromConfig,
	accountsStateFromInstances,
	NO_OPENCODE_HEALTH,
} from "../../../../src/lib/account-directory.js";
import type { Account } from "../../../../src/lib/contracts/account.js";
import { defaultDaemonConfig } from "../../../../src/lib/daemon/config-persistence.js";
import {
	AccountDirectory,
	makeAccountDirectory,
} from "../../../../src/lib/domain/daemon/Services/account-directory.js";
import { Usage } from "../../../../src/lib/domain/daemon/Services/usage.js";
import { AgentServiceTag } from "../../../../src/lib/domain/project-services/Services/agent-service.js";
import { AlertsLive } from "../../../../src/lib/domain/project-services/Services/alerts.js";
import { ProviderTurnServiceTag } from "../../../../src/lib/domain/project-services/Services/provider-turn-service.js";
import {
	ConfigTag,
	LoggerTag,
	OrchestrationEngineTag,
} from "../../../../src/lib/domain/project-services/Services/services.js";
import { SessionEventBusLive } from "../../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { SessionInboxTag } from "../../../../src/lib/domain/project-services/Services/session-inbox.js";
import { makeOverridesStateLive } from "../../../../src/lib/domain/project-services/Services/session-overrides-state.js";
import { OpenCodeAPITag } from "../../../../src/lib/domain/provider/Services/opencode-api-service.js";
import { preWarmSession } from "../../../../src/lib/handlers/session-prewarm.js";
import { makeCommitAndSignal } from "../../../../src/lib/persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../../src/lib/persistence/effect/live.js";
import {
	nativeThreadKey,
	ProviderStateEffectTag,
} from "../../../../src/lib/persistence/effect/provider-state-effect.js";
import { ReadQueryEffectTag } from "../../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../../src/lib/persistence/events.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import { OrchestrationEngine } from "../../../../src/lib/provider/orchestration-engine.js";
import {
	ProviderRegistry,
	ProviderRegistryTag,
} from "../../../../src/lib/provider/provider-registry.js";
import { SqliteProviderSessionBindingReadModel } from "../../../../src/lib/provider/provider-session-binding-read-model.js";
import type { PreWarmSessionInput } from "../../../../src/lib/provider/types.js";
import { makeTestContinuation } from "../../../helpers/daemon-turns.js";
import { activeRunEvents } from "../../../helpers/ledger-tasks.js";
import {
	makeMockLogger,
	makeMockOpenCodeAPI,
} from "../../../helpers/mock-factories.js";
import { usageReading } from "../../../helpers/usage.js";

let isolatedRoot: string;
beforeEach(() => {
	isolatedRoot = mkdtempSync(join(tmpdir(), "conduit-continuation-"));
	vi.stubEnv("HOME", isolatedRoot);
	vi.stubEnv("CLAUDE_CONFIG_DIR", join(isolatedRoot, "inherited-login"));
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(isolatedRoot, { recursive: true, force: true });
});

// Failure modes and agreed seams are recorded in the account-switch report.
/** Persistence and the tested effect publish on one session event bus. */
const persistenceWithBus = () =>
	Layer.merge(
		makePersistenceEffectLayer(
			":memory:",
			"test-project",
			undefined,
			SessionEventBusLive,
		),
		SessionEventBusLive,
	);

it("records one limit per user turn, closes only the cut-off on Dismiss, and clears recovery on a reply", async () => {
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				const store = yield* EventStoreEffectTag;
				const read = yield* ReadQueryEffectTag;
				const continuation = yield* makeTestContinuation;
				yield* commit([
					canonicalEvent("session.created", "s1", {
						sessionId: "s1",
						title: "Limited",
						provider: "account-1",
					}),
					canonicalEvent("message.created", "s1", {
						sessionId: "s1",
						messageId: "u1",
						role: "user",
					}),
				]);
				const signal = {
					instanceId: "account-1",
					rateLimitType: "seven_day",
					resetsAt: 1791234000,
					cutOffMessageId: "u1",
				};
				yield* Effect.all(
					[
						continuation.intakeLimit(
							canonicalEvent("session.usage_limited", "s1", signal, {
								provider: "claude",
							}),
						),
						continuation.intakeLimit(
							canonicalEvent("session.usage_limited", "s1", signal, {
								provider: "claude",
							}),
						),
					],
					{ concurrency: 2 },
				);
				const limits = () =>
					store
						.readAllBySession("s1")
						.pipe(
							Effect.map((events) =>
								events.filter(
									(event) => event.type === "session.usage_limited",
								),
							),
						);
				const limitEvents = yield* limits();
				expect(limitEvents).toHaveLength(1);
				expect(
					(yield* read.listSessionInfos({ projectIds: ["test-project"] }))[0]
						?.limitRecovery,
				).toEqual({
					...signal,
					limitedAt: limitEvents[0]?.createdAt,
					rearms: 0,
					continued: false,
				});
				yield* continuation.dismissCutOff("s1");
				yield* continuation.dismissCutOff("s1");
				yield* continuation.dismissCutOff("missing");
				expect(
					(yield* read.listSessionInfos({ projectIds: ["test-project"] }))[0]
						?.limitRecovery,
				).toEqual({
					instanceId: "account-1",
					rateLimitType: "seven_day",
					resetsAt: 1791234000,
					limitedAt: limitEvents[0]?.createdAt,
					rearms: 0,
					continued: false,
				});
				expect(
					(yield* store.readAllBySession("s1")).filter(
						(event) => event.type === "session.cut_off_dismissed",
					),
				).toHaveLength(1);
				// A stale repeat after Dismiss must not re-open the cut-off.
				yield* continuation.intakeLimit(
					canonicalEvent("session.usage_limited", "s1", signal, {
						provider: "claude",
					}),
				);
				expect(yield* limits()).toHaveLength(1);
				// The same limit tuple is a new limit once a newer user turn exists.
				yield* commit([
					canonicalEvent("message.created", "s1", {
						sessionId: "s1",
						messageId: "u2",
						role: "user",
					}),
				]);
				yield* continuation.intakeLimit(
					canonicalEvent("session.usage_limited", "s1", signal, {
						provider: "claude",
					}),
				);
				yield* continuation.intakeLimit(
					canonicalEvent("session.usage_limited", "s1", signal, {
						provider: "claude",
					}),
				);
				expect(yield* limits()).toHaveLength(2);
				expect(
					(yield* read.listSessionInfos({ projectIds: ["test-project"] }))[0]
						?.limitRecovery?.cutOffMessageId,
				).toBe("u1");
				yield* commit([
					canonicalEvent("message.created", "s1", {
						sessionId: "s1",
						messageId: "a2",
						role: "assistant",
					}),
				]);
				expect(
					(yield* read.listSessionInfos({ projectIds: ["test-project"] }))[0]
						?.limitRecovery,
				).toBeNull();
				// A dismissed cut-off still leaves the strip until the session replies.
				yield* commit([
					canonicalEvent("message.created", "s1", {
						sessionId: "s1",
						messageId: "u3",
						role: "user",
					}),
				]);
				yield* continuation.intakeLimit(
					canonicalEvent(
						"session.usage_limited",
						"s1",
						{ ...signal, cutOffMessageId: "u3" },
						{ provider: "claude" },
					),
				);
				yield* continuation.dismissCutOff("s1");
				yield* commit([
					canonicalEvent("message.created", "s1", {
						sessionId: "s1",
						messageId: "a3",
						role: "assistant",
					}),
				]);
				expect(
					(yield* read.listSessionInfos({ projectIds: ["test-project"] }))[0]
						?.limitRecovery,
				).toBeNull();
			}).pipe(
				Effect.provide(makePersistenceEffectLayer(":memory:", "test-project")),
			),
		),
	);
});

for (const scenario of [
	{
		name: "unknown target before quota",
		instanceId: "unknown-account",
		result: "AccountUnroutable",
		probes: 0,
	},
	{
		name: "keeps the selected account snapshot through quota revalidation",
		duringProbe: "account",
		result: "Right",
		probes: 1,
	},
	{
		name: "driver before stale/busy/quota",
		provider: "opencode",
		expected: "wrong",
		busy: true,
		result: "DriverMismatch",
		probes: 0,
	},
	{
		name: "stale before busy/quota",
		expected: "wrong",
		busy: true,
		result: "StaleSwitch",
		probes: 0,
	},
	{ name: "busy before quota", busy: true, result: "SessionBusy", probes: 0 },
	{
		name: "unavailable account",
		quota: "Unavailable",
		result: "AccountUnavailable",
		probes: 1,
	},
	{
		name: "limited account",
		quota: "Limited",
		result: "AccountStillLimited",
		probes: 1,
	},
	{
		name: "probe still reading a limited account goes ahead",
		quota: "CheckingLimited",
		result: "Right",
		probes: 1,
	},
	{
		name: "driver changed during probe",
		duringProbe: "provider",
		result: "StaleSwitch",
		probes: 1,
	},
	{
		name: "turn started during probe",
		duringProbe: "busy",
		result: "SessionBusy",
		probes: 1,
	},
] as const) {
	it(`continuation gate: ${scenario.name}`, async () => {
		let probes = 0;
		let dispatches = 0;
		const dispatchedAccounts: Account[] = [];
		const admittedSessions: string[] = [];
		const admission = Semaphore.makeUnsafe(1);
		const launchLogin = configuredClaudeConfigDir(
			join(isolatedRoot, "launch-login"),
		);
		let accountState = accountsStateFromConfig(
			defaultDaemonConfig(),
			launchLogin,
		);
		const registry = new ProviderRegistry();
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const commit = yield* makeCommitAndSignal;
					const store = yield* EventStoreEffectTag;
					const continuation = yield* makeTestContinuation;
					yield* commit([
						canonicalEvent("session.created", "s1", {
							sessionId: "s1",
							title: "Cut off",
							provider: "provider" in scenario ? scenario.provider : "claude",
						}),
						canonicalEvent("session.usage_limited", "s1", {
							instanceId: "claude",
							rateLimitType: "seven_day",
							cutOffMessageId: "u1",
						}),
					]);
					if ("busy" in scenario && scenario.busy)
						yield* commit(activeRunEvents("s1"));
					const before = yield* store.readAllBySession("s1");
					const result = yield* continuation
						.requestContinuation("s1", {
							instanceId:
								"instanceId" in scenario ? scenario.instanceId : "claude",
							reason: "user",
							expectedInstanceId:
								"expected" in scenario ? scenario.expected : "claude",
						})
						.pipe(
							Effect.provideService(Usage, {
								readings: Stream.empty,
								latest: () => Effect.succeed(undefined),
								turnEnded: () => Effect.void,
								refresh: (_options) =>
									Effect.gen(function* () {
										probes++;
										if ("duringProbe" in scenario) {
											if (scenario.duringProbe === "provider")
												yield* sql`UPDATE sessions SET provider = 'other' WHERE id = 's1'`;
											else if (scenario.duringProbe === "busy")
												yield* commit(activeRunEvents("s1"));
											else
												accountState = accountsStateFromInstances(
													[
														{
															id: "claude",
															name: "Claude",
															driver: "claude",
															configDir: join(isolatedRoot, "changed-login"),
														},
													],
													launchLogin,
												);
										}
										const limited = usageReading("claude", {
											status: "limited",
											windows: [
												{
													kind: "seven_day",
													utilization: 100,
													resetsAt: new Date(
														Date.now() + 3_600_000,
													).toISOString(),
												},
											],
											readAt: Date.now() + 60_000,
										});
										return [
											"quota" in scenario
												? {
														Unavailable: usageReading("claude", {
															status: "unavailable",
															reason: "Not logged in",
														}),
														Limited: limited,
														CheckingLimited: { ...limited, checking: true },
													}[scenario.quota]
												: usageReading("claude"),
										];
									}).pipe(Effect.orDie),
								pickFailover: () => Effect.succeed(undefined),
							}),
							Effect.result,
						);
					expect(result._tag).toBe(
						scenario.result === "Right" ? "Success" : "Failure",
					);
					if (result._tag === "Failure")
						expect(result.failure._tag).toBe(scenario.result);
					expect(probes).toBe(scenario.probes);
					expect(dispatches).toBe(scenario.result === "Right" ? 1 : 0);
					if (scenario.result === "Right") {
						expect(admittedSessions).toEqual(["s1"]);
						expect(dispatchedAccounts).toHaveLength(1);
						expect(dispatchedAccounts[0]).toMatchObject({
							id: "claude",
							folder: launchLogin,
						});
					} else {
						expect(admittedSessions).toEqual([]);
						const after = yield* store.readAllBySession("s1");
						expect(after.slice(0, before.length)).toEqual(before);
						expect(
							after.slice(before.length).map((event) => event.type),
						).toEqual(
							"duringProbe" in scenario && scenario.duringProbe === "busy"
								? ["input.admitted", "input.sent", "run.requested"]
								: [],
						);
					}
				}).pipe(
					Effect.provideService(OpenCodeAPITag, makeMockOpenCodeAPI()),
					Effect.provideService(LoggerTag, makeMockLogger()),
					Effect.provideService(
						OrchestrationEngineTag,
						new OrchestrationEngine({ registry }),
					),
					Effect.provideService(ProviderRegistryTag, registry),
					Effect.provideService(
						AccountDirectory,
						makeAccountDirectory(
							Effect.sync(() => accountState),
							Effect.succeed(NO_OPENCODE_HEALTH),
						),
					),
					Effect.provideService(AgentServiceTag, {
						getActiveAgent: () => Effect.succeed(undefined),
						listAgents: () => Effect.die("A refusal must not discover agents"),
						switchAgent: () => Effect.die("A refusal must not change agents"),
					}),
					Effect.provide(AlertsLive),
					Effect.provideService(ConfigTag, {
						projectDir: isolatedRoot,
						slug: "gate-test",
						configDir: isolatedRoot,
						persistenceDbPath: ":memory:",
						publishGlobalSetting: () => Effect.void,
					}),
					Effect.provideService(ProviderTurnServiceTag, {
						holdUserTurnsForAccountSwitch: () => Effect.void,
						prepareTurnSession: (input) => Effect.succeed(input.sessionId),
						sendTurn: (input) =>
							Effect.sync(() => {
								dispatches++;
								if (input.account) dispatchedAccounts.push(input.account);
							}),
						turnFences: () => ({ stopping: false, switching: false }),
						fenceLifts: Effect.succeed(Stream.never),
						beginStop: () => Effect.succeed(Effect.void),
					}),
					Effect.provideService(SessionInboxTag, {
						steerDeclined: () => Effect.void,
						landHeadMove: () => Effect.void,
						withSession: (sessionId, effect) =>
							admission.withPermits(1)(
								Effect.sync(() => admittedSessions.push(sessionId)).pipe(
									Effect.andThen(effect),
								),
							),
						start: Effect.void,
						submit: () => Effect.die("This fixture only admits continuations"),
						admit: () => Effect.die("This fixture only admits continuations"),
						returnQueued: () =>
							Effect.die("This fixture only admits continuations"),
						cancel: () => Effect.die("This fixture only admits continuations"),
						sendNow: () => Effect.die("This fixture only admits continuations"),
					}),
					Effect.provide(makeOverridesStateLive()),
					Effect.provide(persistenceWithBus()),
				),
			),
		);
	});
}

for (const boundId of ["claude-sdk", "unknown-account", "opencode"] as const) {
	it(`prewarm routes the stored ${boundId} binding through the account directory`, async () => {
		writeFileSync(join(isolatedRoot, "daemon.json"), "not valid JSON");
		const folder = configuredClaudeConfigDir(
			join(isolatedRoot, "personal-login"),
		);
		const accounts = makeAccountDirectory(
			Effect.succeed(
				accountsStateFromInstances(
					[
						{
							id: "personal",
							name: "Personal",
							driver: "claude",
							configDir: folder.path,
						},
						{ id: "opencode", name: "OpenCode", driver: "opencode" },
					],
					configuredClaudeConfigDir(join(isolatedRoot, "launch-login")),
				),
			),
			Effect.succeed(NO_OPENCODE_HEALTH),
		);
		const warmed: PreWarmSessionInput[] = [];
		const registry = new ProviderRegistry([
			{
				providerId: "claude",
				discoverEffect: () => Effect.die("Prewarm must not discover"),
				generateTextEffect: () => Effect.die("not used"),
				sendTurnEffect: () => Effect.die("Prewarm must not send a turn"),
				preWarmSessionEffect: (input) =>
					Effect.sync(() => {
						warmed.push(input);
					}),
				interruptTurnEffect: () => Effect.void,
				resolvePermissionEffect: () => Effect.void,
				resolveQuestionEffect: () => Effect.void,
				endSessionEffect: () => Effect.void,
				shutdownEffect: () => Effect.void,
			},
		]);
		await Effect.runPromise(
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				const read = yield* ReadQueryEffectTag;
				const state = yield* ProviderStateEffectTag;
				yield* commit([
					canonicalEvent("session.created", "s1", {
						sessionId: "s1",
						title: "Warm",
						provider: boundId,
					}),
				]);
				yield* state.saveUpdates("s1", [
					{
						key: nativeThreadKey("personal"),
						value: JSON.stringify({
							configDir: folder,
							resumeSessionId: "personal-native",
							firstSequence: 1,
							deliveredThrough: 1,
						}),
					},
				]);
				// session.created projected the binding; the engine reads that row.
				const engine = new OrchestrationEngine({
					registry,
					sessionBindingReadModel: new SqliteProviderSessionBindingReadModel(
						yield* SqlClient.SqlClient,
					),
				});
				const result = yield* preWarmSession("s1").pipe(
					Effect.provideService(OrchestrationEngineTag, engine),
					Effect.result,
				);
				if (boundId === "unknown-account") {
					expect(result._tag).toBe("Failure");
					if (result._tag === "Failure") {
						expect(result.failure._tag).toBe("AccountUnroutable");
						expect(result.failure.message).toContain(boundId);
					}
					expect(warmed).toEqual([]);
				} else if (boundId === "opencode") {
					expect(result._tag).toBe("Success");
					expect(warmed).toEqual([]);
				} else {
					expect(result._tag).toBe("Success");
					expect(warmed).toHaveLength(1);
					expect(warmed[0]).toMatchObject({
						instanceId: "personal",
						configDir: folder,
						resumeSessionId: "personal-native",
					});
				}
				expect((yield* read.getSession("s1"))?.provider).toBe(boundId);
			}).pipe(
				Effect.provideService(AccountDirectory, accounts),
				Effect.provideService(LoggerTag, makeMockLogger()),
				Effect.provide(AlertsLive),
				Effect.provideService(ProviderRegistryTag, registry),
				Effect.provideService(AgentServiceTag, {
					getActiveAgent: () => Effect.succeed(undefined),
					listAgents: () => Effect.die("Prewarm must not discover agents"),
					switchAgent: () => Effect.die("Prewarm must not change agents"),
				}),
				Effect.provideService(ConfigTag, {
					projectDir: isolatedRoot,
					slug: "prewarm-test",
					configDir: isolatedRoot,
					persistenceDbPath: ":memory:",
					publishGlobalSetting: () => Effect.void,
				}),
				Effect.provide(makeOverridesStateLive()),
				Effect.provide(persistenceWithBus()),
			),
		);
	});
}
