// Failure modes: future or cancelled rows fire; a dismissed/answered cut-off,
// newer user turn, busy/retrying/processing session, changed driver or account
// reaches quota; a cancel, Dismiss, new turn or changed schedule during the probe
// loses to resume; one bad row prevents other due rows from being swept;
// A pre-limit available reading resumes early; a sweep drops a later reset or
// counts the initial schedule as a re-arm. Replaying must not dispatch twice.
// Limit-policy failures: auto-resume wins before auto-switch; a refusal/defect
// skips auto-resume; disabled/empty failover switches; an automatic turn bounces
// after service reconstruction or an assistant event; a newer user turn with
// the same timestamp, or a later user/reset continuation, stays blocked;
// re-placing the existing cut-off for run membership permits a second switch;
// the limited account is not excluded or the durable reason is lost.
// A newer turn during failover selection or its gate probe is interrupted by
// stale automation, or a newer reply still permits switching/scheduling.
// Send-at-reset failures: a limited account dispatches an idle/steered input;
// repeated submits replace an existing schedule; missing/expired resets hold;
// a schedule without a cut-off never drains; stale quota re-arms after its reset;
// queued turns overtake the scheduled resume or each other; Edit/Remove bypass
// the hold, a busy session cannot schedule its queued input, a cancellation
// reschedules itself, or releasing the hold overrides a later Stop.
// A pending rewind refuses a future schedule or quota-reset inbox admission;
// permitting either to schedule must never permit an immediate continuation.
// A due continuation reached during a drain starts anyway, or is cancelled as
// refused and never fires once the drain is cancelled.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it as effectIt } from "@effect/vitest";
import {
	Context,
	Effect,
	Fiber,
	Layer,
	Queue,
	Schedule,
	Schema,
	Semaphore,
	Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	accountsStateFromConfig,
	NO_OPENCODE_HEALTH,
} from "../../../../src/lib/account-directory.js";
import { AccountSchema } from "../../../../src/lib/contracts/account.js";
import type { UsageReading } from "../../../../src/lib/contracts/limit-recovery.js";
import { defaultDaemonConfig } from "../../../../src/lib/daemon/config-persistence.js";
import { DaemonSettingsLive } from "../../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { makeWorktreeLive } from "../../../../src/lib/domain/daemon/Layers/worktree-layer.js";
import {
	AccountDirectory,
	makeAccountDirectory,
} from "../../../../src/lib/domain/daemon/Services/account-directory.js";
import {
	Admission,
	AdmissionLive,
} from "../../../../src/lib/domain/daemon/Services/admission.js";
import { DaemonConfigFile } from "../../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import { makeDaemonConfigFromOptions } from "../../../../src/lib/domain/daemon/Services/daemon-settings.js";
import { Usage } from "../../../../src/lib/domain/daemon/Services/usage.js";
import { PersistenceProjectTag } from "../../../../src/lib/domain/persistence/Services/persistence-service.js";
import { SessionWorkspaceLive } from "../../../../src/lib/domain/project-services/Layers/session-workspace-layer.js";
import { AgentServiceTag } from "../../../../src/lib/domain/project-services/Services/agent-service.js";
import { AlertsLive } from "../../../../src/lib/domain/project-services/Services/alerts.js";
import { ContinuationTag } from "../../../../src/lib/domain/project-services/Services/continuation.js";
import { InputDraftsLive } from "../../../../src/lib/domain/project-services/Services/input-drafts.js";
import { ProviderTurnServiceTag } from "../../../../src/lib/domain/project-services/Services/provider-turn-service.js";
import {
	ConfigTag,
	LoggerTag,
	OrchestrationEngineTag,
} from "../../../../src/lib/domain/project-services/Services/services.js";
import { SessionEventBusLive } from "../../../../src/lib/domain/project-services/Services/session-event-bus.js";
import {
	decideInbox,
	type InboxView,
	providerSteers,
	SessionInboxLive,
	SessionInboxTag,
} from "../../../../src/lib/domain/project-services/Services/session-inbox.js";
import { makeOverridesStateLive } from "../../../../src/lib/domain/project-services/Services/session-overrides-state.js";
import { OpenCodeAPITag } from "../../../../src/lib/domain/provider/Services/opencode-api-service.js";
import { makeCommitAndSignal } from "../../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	EventStoreEffectTag,
	makeEventStoreEffect,
} from "../../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../../src/lib/persistence/events.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import { OrchestrationEngine } from "../../../../src/lib/provider/orchestration-engine.js";
import {
	ProviderRegistry,
	ProviderRegistryTag,
} from "../../../../src/lib/provider/provider-registry.js";
import {
	DaemonTurnsOrOwn,
	makeTestContinuation,
} from "../../../helpers/daemon-turns.js";
import { activeRunEvents } from "../../../helpers/ledger-tasks.js";
import {
	makeMockLogger,
	makeMockOpenCodeAPI,
	NoSessionTitles,
} from "../../../helpers/mock-factories.js";
import { usageReading } from "../../../helpers/usage.js";

it.each([
	["claude", true],
	["opencode", false],
	["cursor", true],
] as const)("steering follows the %s driver for a named account without a registry", (driver, expected) => {
	const account = Schema.decodeUnknownSync(AccountSchema)({
		driver,
		id: "named-account",
		name: "Named account",
		folder: configuredClaudeConfigDir("/tmp/claude"),
		usageEligible: false,
	});
	expect(providerSteers(account)).toBe(expected);
});

it("does not steer without a resolved account", () => {
	expect(providerSteers(undefined)).toBe(false);
});

let isolatedRoot: string;
beforeEach(() => {
	isolatedRoot = mkdtempSync(join(tmpdir(), "conduit-continuation-sweep-"));
	config.configDir = isolatedRoot;
	config.projectDir = isolatedRoot;
	vi.stubEnv("HOME", isolatedRoot);
	vi.stubEnv("CLAUDE_CONFIG_DIR", join(isolatedRoot, "inherited-login"));
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(isolatedRoot, { recursive: true, force: true });
});

const seed = (at = 10, resetsAt = 5) =>
	Effect.gen(function* () {
		const commit = yield* makeCommitAndSignal;
		const sql = yield* SqlClient.SqlClient;
		const store = yield* EventStoreEffectTag;
		const read = yield* ReadQueryEffectTag;
		const continuation = yield* makeTestContinuation;
		yield* commit([
			canonicalEvent("session.created", "s1", {
				sessionId: "s1",
				title: "Cut off",
				provider: "claude",
			}),
			canonicalEvent("message.created", "s1", {
				sessionId: "s1",
				messageId: "u1",
				role: "user",
			}),
			canonicalEvent("session.usage_limited", "s1", {
				instanceId: "claude",
				rateLimitType: "seven_day",
				cutOffMessageId: "u1",
				resetsAt,
			}),
			canonicalEvent("session.resume_scheduled", "s1", {
				instanceId: "claude",
				at,
			}),
		]);
		return { commit, sql, store, read, continuation };
	});

const config = {
	httpServer: createServer(),
	projectDir: "/tmp",
	slug: "sweep-test",
	configDir: "/tmp/conduit-eon2-no-config",
	persistenceDbPath: ":memory:",
	publishGlobalSetting: () => Effect.void,
};

// Policies can switch; the sweep only resumes the limited account.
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

const withSwitchServices = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
	const registry = new ProviderRegistry([
		{
			providerId: "claude",
			generateTextEffect: () => Effect.die("not used"),
			discoverEffect: () => Effect.die("Continuation never discovers"),
			sendTurnEffect: () => Effect.die("Turns use ProviderTurnService"),
			interruptTurnEffect: () => Effect.void,
			resolvePermissionEffect: () => Effect.void,
			resolveQuestionEffect: () => Effect.void,
			endSessionEffect: () => Effect.void,
			shutdownEffect: () => Effect.void,
		},
	]);
	const accountDirectory = makeAccountDirectory(
		Effect.sync(() =>
			accountsStateFromConfig(
				{
					...defaultDaemonConfig(),
					instances: [
						{
							id: "claude",
							name: "Claude",
							driver: "claude",
							port: 0,
							managed: false,
						},
						{
							id: "target",
							name: "Target",
							driver: "claude",
							port: 0,
							managed: false,
						},
					],
				},
				configuredClaudeConfigDir(join(isolatedRoot, "launch-login")),
			),
		),
		Effect.succeed(NO_OPENCODE_HEALTH),
	);
	return effect.pipe(
		Effect.provideService(AccountDirectory, accountDirectory),
		Effect.provideService(OpenCodeAPITag, makeMockOpenCodeAPI()),
		Effect.provideService(LoggerTag, makeMockLogger()),
		Effect.provideService(
			OrchestrationEngineTag,
			new OrchestrationEngine({
				registry,
				accountDirectory,
			}),
		),
		Effect.provideService(ProviderRegistryTag, registry),
		Effect.provideService(AgentServiceTag, {
			getActiveAgent: () => Effect.succeed(undefined),
			listAgents: () => Effect.die("The sweep never switches agents"),
			switchAgent: () => Effect.die("The sweep never switches agents"),
		}),
		Effect.provide(AlertsLive),
	);
};

const withContinuationAdmission = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
	const permit = Semaphore.makeUnsafe(1);
	return effect.pipe(
		Effect.provideService(SessionInboxTag, {
			steerDeclined: () => Effect.void,
			landHeadMove: () => Effect.void,
			withSession: (_sessionId, admission) => permit.withPermits(1)(admission),
			start: Effect.void,
			submit: () => Effect.die("This fixture only dispatches continuations"),
			admit: () => Effect.die("This fixture only dispatches continuations"),
			returnQueued: () =>
				Effect.die("This fixture only dispatches continuations"),
			cancel: () => Effect.die("This fixture only dispatches continuations"),
			sendNow: () => Effect.die("This fixture only dispatches continuations"),
		}),
	);
};

it("sweeps due continuations only for its own project", async () => {
	const dispatched: string[] = [];
	let probes = 0;
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const { continuation, read } = yield* seed();
				const foreignStore = yield* makeEventStoreEffect.pipe(
					Effect.provideService(PersistenceProjectTag, {
						projectId: "foreign",
					}),
				);
				const runner = yield* ProjectionRunnerEffectTag;
				yield* runner.projectBatch(
					yield* foreignStore.appendBatch([
						canonicalEvent("session.created", "foreign", {
							sessionId: "foreign",
							title: "Foreign due continuation",
							provider: "claude",
						}),
						canonicalEvent("message.created", "foreign", {
							sessionId: "foreign",
							messageId: "foreign-user",
							role: "user",
						}),
						canonicalEvent("session.usage_limited", "foreign", {
							instanceId: "claude",
							rateLimitType: "seven_day",
							cutOffMessageId: "foreign-user",
							resetsAt: 5,
						}),
						canonicalEvent("session.resume_scheduled", "foreign", {
							instanceId: "claude",
							at: 10,
						}),
					]),
				);
				const before = yield* read.getSession("foreign");
				const beforeEvents = yield* foreignStore.readAllBySession("foreign");
				yield* continuation.sweepDueContinuations(10);
				expect(dispatched).toEqual(["s1"]);
				expect(probes).toBe(0);
				expect(yield* read.getSession("foreign")).toEqual(before);
				expect(yield* foreignStore.readAllBySession("foreign")).toEqual(
					beforeEvents,
				);
			}).pipe(
				Effect.provideService(ConfigTag, config),
				Effect.provideService(Usage, {
					readings: Stream.empty,
					latest: () => Effect.succeed(undefined),
					turnEnded: () => Effect.void,
					refresh: (_options) =>
						Effect.sync(() => {
							probes++;
							return [
								usageReading("claude", {
									status: "available",
									readAt: Date.now() + 1,
								}),
							];
						}),
					pickFailover: () => Effect.succeed(undefined),
				}),
				Effect.provideService(ProviderTurnServiceTag, {
					holdUserTurnsForAccountSwitch: () => Effect.void,
					prepareTurnSession: (input) => Effect.succeed(input.sessionId),
					sendTurn: (input) =>
						Effect.sync(() => {
							dispatched.push(input.sessionId);
						}),
					turnFences: () => ({ stopping: false, switching: false }),
					fenceLifts: Effect.succeed(Stream.never),
					beginStop: () => Effect.succeed(Effect.void),
				}),
				withSwitchServices,
				withContinuationAdmission,
				Effect.provide(makeOverridesStateLive()),
				Effect.provide(persistenceWithBus()),
			),
		),
	);
});

it("holds a due continuation through a drain and fires it after the drain is cancelled", async () => {
	const dispatched: string[] = [];
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const { continuation, read } = yield* seed();
				const admission = yield* Admission;
				const { id } = yield* admission.begin;
				const before = yield* read.getSession("s1");
				yield* continuation.sweepDueContinuations(10);
				expect(dispatched).toEqual([]);
				expect(yield* read.getSession("s1")).toEqual(before);
				yield* admission.cancel(id);
				yield* continuation.sweepDueContinuations(10);
				expect(dispatched).toEqual(["s1"]);
				expect(admission.starting()).toBe(0);
			}).pipe(
				Effect.provideService(ConfigTag, config),
				Effect.provideService(Usage, {
					readings: Stream.empty,
					latest: () => Effect.succeed(undefined),
					turnEnded: () => Effect.void,
					refresh: () => Effect.succeed([usageReading("claude")]),
					pickFailover: () => Effect.succeed(undefined),
				}),
				Effect.provideService(ProviderTurnServiceTag, {
					holdUserTurnsForAccountSwitch: () => Effect.void,
					prepareTurnSession: (input) => Effect.succeed(input.sessionId),
					sendTurn: (input) =>
						Effect.sync(() => {
							dispatched.push(input.sessionId);
						}),
					turnFences: () => ({ stopping: false, switching: false }),
					fenceLifts: Effect.succeed(Stream.never),
					beginStop: () => Effect.succeed(Effect.void),
				}),
				withSwitchServices,
				withContinuationAdmission,
				Effect.provide(AdmissionLive),
				Effect.provide(makeOverridesStateLive()),
				Effect.provide(persistenceWithBus()),
			),
		),
	);
});

it("holds a new input behind an unanswered prompt even without an open run", () => {
	const request = { text: "after OpenCode replacement" };
	const view: InboxView = {
		provider: "opencode",
		queued: [],
		steering: false,
		busy: false,
		stoppedSinceHandoff: false,
		limited: false,
		usageResetsAt: undefined,
		scheduled: false,
		known: false,
		providerSteers: true,
		promptOpen: true,
		running: undefined,
	};
	expect(
		decideInbox("s1", view, {
			_tag: "Submit",
			inputId: "q1",
			delivery: "queue",
			request,
		}),
	).toEqual({
		_tag: "Accepted",
		events: [
			{
				type: "input.admitted",
				data: { sessionId: "s1", inputId: "q1", delivery: "queue", request },
			},
		],
	});
	const queued = { ...view, queued: [{ inputId: "q1", request }] };
	expect(decideInbox("s1", queued, { _tag: "Drain" })).toEqual({
		_tag: "Accepted",
		events: [],
	});
	expect(decideInbox("s1", queued, { _tag: "SendNow", inputId: "q1" })).toEqual(
		{ _tag: "Rejected", reason: "prompt_open" },
	);
	expect(
		decideInbox("s1", { ...queued, promptOpen: false }, { _tag: "Drain" }),
	).toMatchObject({ handoff: { inputId: "q1" } });
});

for (const delivery of ["queue", "steer"] as const) {
	it(`the usage hold admits ${delivery} inputs and blocks Drain but not SendNow`, () => {
		const request = { text: "wait" };
		const view: InboxView = {
			provider: "claude",
			queued: [],
			steering: false,
			busy: false,
			stoppedSinceHandoff: false,
			limited: false,
			usageResetsAt: 10,
			scheduled: false,
			known: false,
			providerSteers: true,
			promptOpen: false,
			running: undefined,
		};
		const submitted = decideInbox("s1", view, {
			_tag: "Submit",
			inputId: "q1",
			delivery,
			request,
		});
		expect(submitted).toEqual({
			_tag: "Accepted",
			events: [
				{
					type: "input.admitted",
					data: { sessionId: "s1", inputId: "q1", delivery, request },
				},
			],
		});
		const queued = { ...view, queued: [{ inputId: "q1", request }] };
		expect(decideInbox("s1", queued, { _tag: "Drain" })).toEqual({
			_tag: "Accepted",
			events: [],
		});
		// Send now / Resume is the user's explicit call, so the hold yields to it.
		expect(
			decideInbox("s1", queued, { _tag: "SendNow", inputId: "q1" }),
		).toMatchObject({ handoff: { inputId: "q1" } });
		expect(
			decideInbox("s1", queued, { _tag: "Cancel", inputId: "q1" }),
		).toEqual({
			_tag: "Accepted",
			events: [
				{ type: "input.cancelled", data: { sessionId: "s1", inputId: "q1" } },
			],
		});
	});
}

const acceptRun = (sessionId: string, inputId: string, runId: string) => [
	canonicalEvent("run.requested", sessionId, { inputId, runId }),
	canonicalEvent(
		"run.started",
		sessionId,
		{ inputId, requestedRunId: runId },
		{ metadata: { runId } },
	),
];

const resetInboxFixture = Effect.gen(function* () {
	const commit = yield* makeCommitAndSignal;
	const store = yield* EventStoreEffectTag;
	const read = yield* ReadQueryEffectTag;
	const sql = yield* SqlClient.SqlClient;
	const continuation = yield* makeTestContinuation;
	const sent = yield* Queue.unbounded<string>();
	const dispatches: string[] = [];
	const runs = new Map<string, string>();
	const turns: ProviderTurnServiceTag["Service"] = {
		holdUserTurnsForAccountSwitch: () => Effect.void,
		prepareTurnSession: (input) => Effect.succeed(input.sessionId),
		turnFences: () => ({ stopping: false, switching: false }),
		fenceLifts: Effect.succeed(Stream.never),
		beginStop: () => Effect.succeed(Effect.void),
		sendTurn: (input) =>
			Effect.gen(function* () {
				dispatches.push(input.continuation ? "resume" : input.text);
				const userMessageId =
					input.continuation?.cutOffMessageId ?? input.commandId;
				const runId = `run-${input.commandId}`;
				runs.set(userMessageId, runId);
				yield* commit([
					...(input.events ?? []),
					...(input.continuation
						? []
						: [
								canonicalEvent("message.created", input.sessionId, {
									sessionId: input.sessionId,
									messageId: input.commandId,
									inputId: input.commandId,
									role: "user",
								}),
							]),
					...acceptRun(input.sessionId, userMessageId, runId),
					canonicalEvent("session.status", input.sessionId, {
						sessionId: input.sessionId,
						status: "busy",
					}),
				]);
				yield* Queue.offer(sent, input.continuation ? "resume" : input.text);
			}).pipe(Effect.orDie),
	};
	const inboxContext = yield* Layer.build(
		SessionInboxLive.pipe(
			Layer.provide(DaemonTurnsOrOwn),
			Layer.provide(NoSessionTitles),
			Layer.provide(
				Layer.merge(SessionWorkspaceLive, makeWorktreeLive(tmpdir())),
			),
		),
	).pipe(
		Effect.provide(InputDraftsLive),
		Effect.provideService(ContinuationTag, continuation),
		Effect.provideService(ProviderTurnServiceTag, turns),
	);
	const inbox = Context.get(inboxContext, SessionInboxTag);
	yield* commit([
		canonicalEvent("session.created", "s1", {
			sessionId: "s1",
			title: "Send at reset",
			provider: "claude",
		}),
	]);
	return {
		inbox,
		continuation,
		commit,
		store,
		read,
		sql,
		turns,
		dispatches,
		next: Queue.take(sent),
		sweep: continuation
			.sweepDueContinuations(10)
			.pipe(Effect.provideService(ProviderTurnServiceTag, turns)),
		submit: (inputId: string) =>
			inbox.submit({
				clientId: "c1",
				sessionId: "s1",
				inputId,
				delivery: "queue",
				request: { text: inputId },
			}),
		finish: (inputId: string) =>
			Effect.gen(function* () {
				const runId = runs.get(inputId);
				if (!runId)
					return yield* Effect.die(new Error(`No accepted run for ${inputId}`));
				yield* commit([
					canonicalEvent("message.created", "s1", {
						sessionId: "s1",
						messageId: `a-${inputId}`,
						parentID: inputId,
						role: "assistant",
					}),
					canonicalEvent(
						"turn.completed",
						"s1",
						{ messageId: `a-${inputId}` },
						{ provider: "claude", metadata: { runId } },
					),
					canonicalEvent("session.status", "s1", {
						sessionId: "s1",
						status: "idle",
					}),
				]);
			}),
	};
});

const withResetInbox = <A, E, R>(
	reading: () => UsageReading,
	use: (
		fixture: Effect.Success<typeof resetInboxFixture>,
	) => Effect.Effect<A, E, R>,
) =>
	Effect.flatMap(resetInboxFixture, (fixture) =>
		use(fixture).pipe(Effect.provideService(SessionInboxTag, fixture.inbox)),
	).pipe(
		Effect.provideService(ConfigTag, config),
		Effect.provideService(Usage, {
			readings: Stream.empty,
			latest: () => Effect.sync(reading),
			refresh: (_options) => Effect.sync(() => [reading()]),
			turnEnded: () => Effect.void,
			pickFailover: () => Effect.succeed(undefined),
		}),
		withSwitchServices,
		Effect.provide(makeOverridesStateLive()),
		Effect.provide(
			Layer.merge(
				makePersistenceEffectLayer(
					":memory:",
					"test-project",
					undefined,
					SessionEventBusLive,
				),
				SessionEventBusLive,
			),
		),
	);

// Resume provenance must survive the producing service, stored-event decoding,
// and projection without scheduler tags in metadata.
it("records Resume schedulers in the payload and projects policy, sweep, and user schedules", async () => {
	const currentTime = Math.floor(Date.now() / 1000);
	let resetsAt = currentTime + 10;
	await Effect.runPromise(
		withResetInbox(
			() =>
				usageReading("claude", {
					status: "limited",
					readAt: Date.now() + 1,
					windows: [
						{
							kind: "five_hour",
							utilization: 100,
							resetsAt: new Date(resetsAt * 1000).toISOString(),
						},
					],
				}),
			(fixture) =>
				Effect.gen(function* () {
					yield* fixture.commit([
						canonicalEvent("message.created", "s1", {
							sessionId: "s1",
							messageId: "cut",
							role: "user",
						}),
						canonicalEvent("session.usage_limited", "s1", {
							instanceId: "claude",
							rateLimitType: "five_hour",
							resetsAt,
							cutOffMessageId: "cut",
						}),
					]);
					yield* Effect.forkScoped(
						fixture.continuation.runLimitPolicies.pipe(
							Effect.provideService(ProviderTurnServiceTag, fixture.turns),
						),
					);
					yield* fixture.continuation.queueLimitPolicy("s1");
					const rows = yield* fixture.read
						.listSessionInfos({ projectIds: ["test-project"] })
						.pipe(
							Effect.repeat({
								schedule: Schedule.spaced("5 millis"),
								until: (sessions) =>
									sessions[0]?.limitRecovery?.scheduledAt === currentTime + 10,
							}),
							Effect.timeout("2 seconds"),
						);
					expect(rows[0]?.limitRecovery).toMatchObject({
						auto: true,
						rearms: 0,
						scheduledAt: currentTime + 10,
					});
					resetsAt = currentTime + 20;
					yield* fixture.continuation
						.sweepDueContinuations(currentTime + 10)
						.pipe(Effect.provideService(ProviderTurnServiceTag, fixture.turns));
					expect(
						(yield* fixture.read.listSessionInfos({
							projectIds: ["test-project"],
						}))[0]?.limitRecovery,
					).toMatchObject({
						auto: true,
						rearms: 1,
						scheduledAt: currentTime + 20,
					});
					yield* fixture.continuation
						.requestContinuation("s1", {
							instanceId: "claude",
							expectedInstanceId: "claude",
							reason: "user",
							at: currentTime + 30,
						})
						.pipe(Effect.provideService(ProviderTurnServiceTag, fixture.turns));
					const recovery = (yield* fixture.read.listSessionInfos({
						projectIds: ["test-project"],
					}))[0]?.limitRecovery;
					expect(recovery).toMatchObject({
						rearms: 1,
						scheduledAt: currentTime + 30,
					});
					expect(recovery?.auto).toBeUndefined();
					const schedules = (yield* fixture.store.readAllBySession("s1"))
						.filter((event) => event.type === "session.resume_scheduled")
						.map((event) => ({ data: event.data, metadata: event.metadata }));
					expect(schedules).toEqual([
						{
							data: {
								instanceId: "claude",
								at: currentTime + 10,
								by: "policy",
							},
							metadata: {},
						},
						{
							data: { instanceId: "claude", at: currentTime + 20, by: "sweep" },
							metadata: {},
						},
						{
							data: { instanceId: "claude", at: currentTime + 30, by: "user" },
							metadata: {},
						},
					]);
				}),
		).pipe(
			Effect.scoped,
			// Daemon config is read from memory at runtime (82tn.18).
			Effect.provide(
				DaemonSettingsLive(
					makeDaemonConfigFromOptions({
						usageLimits: {
							autoSwitch: false,
							autoResume: true,
							warnAt: 80,
							order: [],
						},
					}),
				).pipe(
					Layer.provide(
						Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
					),
				),
			),
		),
	);
});

// A continuation must wait for cleanup/admission's inbox permit before it
// resolves a launch directory, then retain that permit until handoff commits.
it("a due continuation waits for the session admission lock before dispatch", async () => {
	await Effect.runPromise(
		withResetInbox(
			() =>
				usageReading("claude", { status: "available", readAt: Date.now() + 1 }),
			(fixture) =>
				Effect.gen(function* () {
					yield* fixture.commit([
						canonicalEvent("message.created", "s1", {
							sessionId: "s1",
							messageId: "u1",
							role: "user",
						}),
						canonicalEvent("session.usage_limited", "s1", {
							instanceId: "claude",
							rateLimitType: "seven_day",
							cutOffMessageId: "u1",
							resetsAt: 5,
						}),
						canonicalEvent("session.resume_scheduled", "s1", {
							instanceId: "claude",
							at: 10,
						}),
					]);
					const dispatch = yield* fixture.inbox.withSession(
						"s1",
						Effect.gen(function* () {
							const fiber = yield* Effect.forkScoped(fixture.sweep);
							yield* fixture.read
								.listSessionInfos({ projectIds: ["test-project"] })
								.pipe(
									Effect.repeat({
										until: (sessions) =>
											sessions[0]?.limitRecovery?.continued === true,
										schedule: Schedule.spaced("5 millis"),
									}),
									Effect.timeout("3 seconds"),
								);
							expect(fixture.dispatches).toEqual([]);
							return fiber;
						}),
					);
					yield* Fiber.join(dispatch);
					expect(fixture.dispatches).toEqual(["resume"]);
				}),
		).pipe(Effect.scoped),
	);
});

for (const schedule of [
	"none",
	"existing",
	"cut-off",
	"cut-off-stale",
	"busy",
	"stopped",
	"model-window",
	"cancelled",
	"later-stopped",
] as const) {
	effectIt.effect(
		`send at reset: ${schedule} schedules once and releases in turn order`,
		() => {
			let reading = usageReading("claude", {
				status: "limited",
				windows: [
					{
						kind: "five_hour",
						utilization: 100,
						resetsAt: new Date(10_000).toISOString(),
					},
				],
			});
			if (schedule === "model-window")
				reading = {
					...reading,
					windows: [
						...reading.windows,
						{
							kind: "seven_day_model",
							model: "opus",
							utilization: 100,
							resetsAt: new Date(20_000).toISOString(),
						},
					],
				};
			return withResetInbox(
				() => reading,
				(fixture) =>
					Effect.gen(function* () {
						const cutOff =
							schedule === "cut-off" || schedule === "cut-off-stale";
						yield* TestClock.setTime(1_000);
						if (cutOff)
							yield* fixture.commit([
								canonicalEvent("message.created", "s1", {
									sessionId: "s1",
									messageId: "u1",
									role: "user",
								}),
								canonicalEvent("session.usage_limited", "s1", {
									instanceId: "claude",
									rateLimitType: "five_hour",
									cutOffMessageId: "u1",
									resetsAt: 10,
								}),
							]);
						if (schedule === "existing" || cutOff)
							yield* fixture.commit([
								canonicalEvent("session.resume_scheduled", "s1", {
									instanceId: "claude",
									at: 10,
								}),
							]);
						if (schedule === "busy")
							yield* fixture.commit([
								canonicalEvent("message.created", "s1", {
									sessionId: "s1",
									messageId: "busy-input",
									role: "user",
								}),
								...activeRunEvents("s1", "busy-input"),
							]);
						if (schedule === "stopped")
							yield* fixture.commit([
								canonicalEvent("message.created", "s1", {
									sessionId: "s1",
									messageId: "u0",
									role: "user",
								}),
								...acceptRun("s1", "u0", "stopped-run"),
								canonicalEvent("message.created", "s1", {
									sessionId: "s1",
									messageId: "a0",
									parentID: "u0",
									role: "assistant",
								}),
								canonicalEvent(
									"turn.interrupted",
									"s1",
									{ messageId: "a0" },
									{ metadata: { runId: "stopped-run" } },
								),
							]);
						yield* fixture.inbox.start;
						expect(yield* fixture.submit("q1")).toEqual({ handedOff: false });
						expect(yield* fixture.submit("q2")).toEqual({ handedOff: false });
						expect(yield* fixture.submit("q1")).toEqual({ handedOff: false });
						expect(fixture.dispatches).toEqual([]);
						expect(
							(yield* fixture.store.readAllBySession("s1")).filter(
								(event) => event.type === "session.resume_scheduled",
							),
						).toHaveLength(1);
						expect(
							(yield* fixture.read.listSessionInfos({
								projectIds: ["test-project"],
							}))[0]?.limitRecovery?.scheduledAt,
						).toBe(10);
						expect(
							yield* fixture.sql<{
								input_id: string;
							}>`SELECT input_id FROM pending_inputs WHERE state = 'queued' ORDER BY admitted_at, rowid`,
						).toEqual([{ input_id: "q1" }, { input_id: "q2" }]);
						if (schedule === "cancelled") {
							yield* fixture.continuation.cancelContinuation("s1");
							yield* Effect.yieldNow.pipe(Effect.repeat(Schedule.recurs(10)));
							expect(
								(yield* fixture.store.readAllBySession("s1")).filter(
									(event) => event.type === "session.resume_scheduled",
								),
							).toHaveLength(1);
							expect(fixture.dispatches).toEqual([]);
							return;
						}
						if (schedule === "later-stopped")
							yield* fixture.commit([
								canonicalEvent("message.created", "s1", {
									sessionId: "s1",
									messageId: "u0",
									role: "user",
								}),
								...acceptRun("s1", "u0", "later-stopped-run"),
								canonicalEvent("message.created", "s1", {
									sessionId: "s1",
									messageId: "a0",
									parentID: "u0",
									role: "assistant",
								}),
								canonicalEvent(
									"turn.interrupted",
									"s1",
									{ messageId: "a0" },
									{ metadata: { runId: "later-stopped-run" } },
								),
							]);
						yield* TestClock.setTime(10_000);
						if (schedule === "cut-off")
							reading = usageReading("claude", {
								status: "available",
								readAt: Date.now() + 1,
							});
						if (schedule === "busy") {
							yield* fixture.sweep;
							expect(fixture.dispatches).toEqual([]);
							expect(
								(yield* fixture.read.listSessionInfos({
									projectIds: ["test-project"],
								}))[0]?.limitRecovery?.scheduledAt,
							).toBe(10);
							yield* fixture.commit([
								canonicalEvent(
									"turn.completed",
									"s1",
									{ messageId: "" },
									{ provider: "claude", metadata: { runId: "busy-input-run" } },
								),
								canonicalEvent("session.status", "s1", {
									sessionId: "s1",
									status: "idle",
								}),
							]);
						}
						yield* fixture.sweep;
						if (schedule === "later-stopped") {
							yield* Effect.yieldNow.pipe(Effect.repeat(Schedule.recurs(10)));
							expect(fixture.dispatches).toEqual([]);
							return;
						}
						const resumes = (yield* fixture.store.readAllBySession(
							"s1",
						)).filter((event) => event.type === "session.resumed");
						expect(resumes).toMatchObject([
							{ data: { reason: "reset", instanceId: "claude" } },
						]);
						expect(
							(yield* fixture.store.readAllBySession("s1")).filter(
								(event) => event.metadata.source === "inbox-reset",
							),
						).toEqual([]);
						expect(
							(yield* fixture.read.listSessionInfos({
								projectIds: ["test-project"],
							}))[0]?.resumes,
						).toMatchObject([{ reason: "reset", instanceId: "claude" }]);
						if (cutOff) {
							expect(fixture.dispatches).toEqual(["resume"]);
							expect(yield* fixture.next).toBe("resume");
							yield* fixture.finish("u1");
						} else
							expect(
								(yield* fixture.read.listSessionInfos({
									projectIds: ["test-project"],
								}))[0]?.limitRecovery,
							).toBeNull();
						expect(yield* fixture.next).toBe("q1");
						expect(fixture.dispatches).toEqual(
							cutOff ? ["resume", "q1"] : ["q1"],
						);
						yield* fixture.finish("q1");
						expect(yield* fixture.next).toBe("q2");
						expect(fixture.dispatches).toEqual(
							cutOff ? ["resume", "q1", "q2"] : ["q1", "q2"],
						);
					}),
			);
		},
	);
}

for (const reset of ["expired", "missing", "invalid"] as const) {
	effectIt.effect(`send at reset: a ${reset} reset holds nothing`, () =>
		withResetInbox(
			() =>
				usageReading("claude", {
					status: "limited",
					windows: [
						{
							kind: "five_hour",
							utilization: 100,
							...(reset === "missing"
								? {}
								: {
										resetsAt:
											reset === "expired"
												? new Date(1_000).toISOString()
												: "bad-time",
									}),
						},
					],
				}),
			(fixture) =>
				Effect.gen(function* () {
					yield* TestClock.setTime(1_000);
					expect(yield* fixture.submit("q1")).toEqual({ handedOff: true });
					expect(fixture.dispatches).toEqual(["q1"]);
					expect(
						(yield* fixture.store.readAllBySession("s1")).filter(
							(event) => event.type === "session.resume_scheduled",
						),
					).toHaveLength(0);
				}),
		),
	);
}

for (const scenario of [
	"future",
	"cancelled",
	"dismissed",
	"answered",
	"continued",
	"newer-turn",
	"busy",
	"retry",
	"driver",
	"account",
	"limit-account",
	"unavailable",
	"cancel-during-probe",
	"dismiss-during-probe",
	"turn-during-probe",
	"busy-during-probe",
	"account-during-probe",
	"rescheduled-during-probe",
	"available",
	"unknown",
] as const) {
	it(`due-row gate: ${scenario}`, async () => {
		const autoResume =
			scenario === "unavailable" ||
			scenario.endsWith("during-probe") ||
			scenario === "available" ||
			scenario === "unknown";
		let probes = 0;
		let dispatches = 0;
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { commit, sql, store, read, continuation } = yield* seed(
						scenario === "future" ? 11 : 10,
					);
					const newerTurn = commit([
						canonicalEvent("message.created", "s1", {
							sessionId: "s1",
							messageId: "u2",
							role: "user",
						}),
					]);
					switch (scenario) {
						case "cancelled":
							yield* continuation.cancelContinuation("s1");
							break;
						case "dismissed":
							yield* continuation.dismissCutOff("s1");
							break;
						case "answered":
							yield* commit([
								canonicalEvent("message.created", "s1", {
									sessionId: "s1",
									messageId: "a1",
									role: "assistant",
								}),
							]);
							break;
						case "continued":
							yield* sql`UPDATE sessions SET limit_recovery = json_set(limit_recovery, '$.continued', json('true')) WHERE id = 's1'`;
							break;
						case "newer-turn":
							yield* newerTurn;
							break;
						case "busy":
						case "retry":
							yield* commit(activeRunEvents("s1"));
							break;
						case "driver":
							yield* sql`UPDATE sessions SET provider = 'opencode' WHERE id = 's1'`;
							break;
						case "account":
							yield* sql`UPDATE sessions SET provider = 'other' WHERE id = 's1'`;
							break;
						case "limit-account":
							yield* sql`UPDATE sessions SET limit_recovery = json_set(limit_recovery, '$.instanceId', 'other') WHERE id = 's1'`;
							break;
					}
					const before = yield* store.readAllBySession("s1");
					yield* continuation.sweepDueContinuations(10).pipe(
						Effect.provideService(Usage, {
							readings: Stream.empty,
							latest: () => Effect.succeed(undefined),
							turnEnded: () => Effect.void,
							refresh: (_options) =>
								Effect.gen(function* () {
									probes++;
									switch (scenario) {
										case "cancel-during-probe":
											yield* continuation.cancelContinuation("s1");
											break;
										case "dismiss-during-probe":
											yield* continuation.dismissCutOff("s1");
											break;
										case "turn-during-probe":
											yield* newerTurn;
											break;
										case "busy-during-probe":
											yield* commit(activeRunEvents("s1"));
											break;
										case "account-during-probe":
											yield* sql`UPDATE sessions SET provider = 'other' WHERE id = 's1'`;
											break;
										case "rescheduled-during-probe":
											yield* commit([
												canonicalEvent("session.resume_scheduled", "s1", {
													instanceId: "claude",
													at: 20,
												}),
											]);
											break;
									}
									return scenario === "unavailable"
										? [
												usageReading("claude", {
													status: "unavailable",
													reason: "Not logged in",
												}),
											]
										: scenario === "available"
											? [
													usageReading("claude", {
														status: "available",
														readAt: Date.now() + 1,
													}),
												]
											: [usageReading("claude")];
								}).pipe(Effect.orDie),
							pickFailover: () => Effect.succeed(undefined),
						}),
					);
					const resumes = scenario === "available" || scenario === "unknown";
					const probed =
						resumes ||
						scenario === "unavailable" ||
						scenario.endsWith("during-probe");
					expect(probes).toBe(probed ? 1 : 0);
					expect(dispatches).toBe(resumes ? 1 : 0);
					const recovery = (yield* read.listSessionInfos({
						projectIds: ["test-project"],
					}))[0]?.limitRecovery;
					if (
						scenario === "future" ||
						scenario === "rescheduled-during-probe" ||
						scenario === "continued" ||
						scenario === "unavailable"
					)
						expect(recovery?.scheduledAt).toBe(
							scenario === "future"
								? 11
								: scenario === "rescheduled-during-probe"
									? 20
									: 10,
						);
					else expect(recovery?.scheduledAt).toBeUndefined();
					const events = (yield* store.readAllBySession("s1")).slice(
						before.length,
					);
					if (
						scenario === "future" ||
						scenario === "cancelled" ||
						scenario === "dismissed" ||
						scenario === "answered" ||
						scenario === "continued" ||
						scenario === "unavailable"
					)
						expect(events).toEqual([]);
					else if (resumes)
						expect(events.map((event) => [event.type, event.data])).toEqual([
							["session.resumed", { reason: "reset", instanceId: "claude" }],
						]);
					else if (scenario !== "rescheduled-during-probe")
						expect(
							events.filter(
								(event) => event.type === "session.resume_cancelled",
							),
						).toHaveLength(1);
					if (resumes) {
						yield* continuation.sweepDueContinuations(10);
						expect(dispatches).toBe(1);
					}
				}).pipe(
					Effect.provideService(ConfigTag, config),
					// Daemon config is read from memory at runtime (82tn.18).
					Effect.provide(
						DaemonSettingsLive(
							makeDaemonConfigFromOptions(
								autoResume
									? {
											usageLimits: {
												autoSwitch: false,
												autoResume: true,
												warnAt: 80,
												order: [],
											},
										}
									: {},
							),
						).pipe(
							Layer.provide(
								Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
							),
						),
					),
					Effect.provideService(Usage, {
						readings: Stream.empty,
						latest: () => Effect.succeed(undefined),
						turnEnded: () => Effect.void,
						refresh: (_options) => Effect.succeed([usageReading("claude")]),
						pickFailover: () => Effect.succeed(undefined),
					}),
					Effect.provideService(ProviderTurnServiceTag, {
						holdUserTurnsForAccountSwitch: () => Effect.void,
						prepareTurnSession: (input) => Effect.succeed(input.sessionId),
						sendTurn: () =>
							Effect.sync(() => {
								dispatches++;
							}),
						turnFences: () => ({ stopping: false, switching: false }),
						fenceLifts: Effect.succeed(Stream.never),
						beginStop: () => Effect.succeed(Effect.void),
					}),
					withSwitchServices,
					withContinuationAdmission,
					Effect.provide(makeOverridesStateLive()),
					Effect.provide(persistenceWithBus()),
				),
			),
		);
	});
}

for (const scenario of [
	"switch-first",
	"off",
	"no-target",
	"unavailable",
	"defect",
	"stale-during-probe",
	"turn-during-pick",
	"turn-during-probe",
	"reply-during-probe",
	"auto-turn",
	"assistant-after-auto",
	"same-user-after-auto",
	"new-user",
	"user-after-auto",
	"reset-after-auto",
] as const) {
	it(`limit policy: ${scenario}`, async () => {
		const resetsAt = Math.floor(Date.now() / 1000) + 3600;
		const configDir = mkdtempSync(join(tmpdir(), "conduit-limit-policy-"));
		const picked: string[] = [];
		const probed: string[] = [];
		const dispatched: string[] = [];
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const {
						commit,
						store,
						read,
						continuation: initial,
					} = yield* seed(10, resetsAt);
					yield* initial.cancelContinuation("s1");
					const newerTurn = commit([
						canonicalEvent("message.created", "s1", {
							sessionId: "s1",
							messageId: "u2",
							role: "user",
						}),
					]).pipe(Effect.andThen(commit(activeRunEvents("s1"))));
					if (
						[
							"auto-turn",
							"assistant-after-auto",
							"same-user-after-auto",
							"new-user",
							"user-after-auto",
							"reset-after-auto",
						].includes(scenario)
					) {
						yield* commit([
							canonicalEvent(
								"session.resumed",
								"s1",
								{
									instanceId: "claude",
									reason: "auto-switch",
								},
								{ createdAt: 1000 },
							),
						]);
						if (scenario === "same-user-after-auto")
							yield* commit([
								canonicalEvent("run.requested", "s1", {
									runId: "continuation-run",
									inputId: "continuation-input",
								}),
								canonicalEvent(
									"message.created",
									"s1",
									{
										sessionId: "s1",
										messageId: "u1",
										role: "user",
									},
									{ metadata: { runId: "continuation-run" } },
								),
								canonicalEvent(
									"run.started",
									"s1",
									{
										inputId: "continuation-input",
										requestedRunId: "continuation-run",
										userMessageId: "u1",
									},
									{ metadata: { runId: "continuation-run" } },
								),
								canonicalEvent(
									"turn.completed",
									"s1",
									{ messageId: "", userMessageId: "u1" },
									{
										metadata: { runId: "continuation-run" },
									},
								),
							]);
						if (scenario === "new-user" || scenario === "assistant-after-auto")
							yield* commit([
								canonicalEvent(
									"message.created",
									"s1",
									{
										sessionId: "s1",
										messageId: "u2",
										role: scenario === "new-user" ? "user" : "assistant",
									},
									{ createdAt: 1000 },
								),
							]);
						if (
							scenario === "user-after-auto" ||
							scenario === "reset-after-auto"
						)
							yield* commit([
								canonicalEvent(
									"session.resumed",
									"s1",
									{
										instanceId: "claude",
										reason: scenario === "user-after-auto" ? "user" : "reset",
									},
									{ createdAt: 1000 },
								),
							]);
						yield* commit([
							canonicalEvent("session.usage_limited", "s1", {
								instanceId: "claude",
								rateLimitType: "seven_day",
								resetsAt,
								cutOffMessageId: scenario === "new-user" ? "u2" : "u1",
							}),
						]);
					}
					// A fresh owner must derive the once-per-turn rule from persisted events.
					const continuation = yield* makeTestContinuation;
					yield* commit([
						canonicalEvent("session.created", "barrier", {
							sessionId: "barrier",
							title: "Barrier",
							provider: "target",
						}),
						canonicalEvent("message.created", "barrier", {
							sessionId: "barrier",
							messageId: "b1",
							role: "user",
						}),
						canonicalEvent("session.usage_limited", "barrier", {
							instanceId: "target",
							rateLimitType: "seven_day",
							resetsAt: resetsAt + 900,
							cutOffMessageId: "b1",
						}),
					]);
					const before = (yield* store.readAllBySession("s1")).length;
					yield* Effect.forkScoped(
						continuation.runLimitPolicies.pipe(
							Effect.provideService(Usage, {
								pickFailover: (excluding) =>
									Effect.gen(function* () {
										picked.push(excluding);
										if (
											excluding === "claude" &&
											scenario === "turn-during-pick"
										)
											yield* newerTurn;
										return excluding === "claude" && scenario !== "no-target"
											? "target"
											: undefined;
									}).pipe(Effect.orDie),
								readings: Stream.empty,
								latest: () => Effect.succeed(undefined),
								turnEnded: () => Effect.void,
								refresh: ({ accountIds }) =>
									Effect.gen(function* () {
										const instanceId = accountIds?.[0] ?? "claude";
										probed.push(instanceId);
										if (scenario === "defect")
											return yield* Effect.die("Probe defect");
										if (
											scenario === "turn-during-probe" ||
											scenario === "reply-during-probe"
										)
											yield* newerTurn;
										if (scenario === "reply-during-probe")
											yield* commit([
												canonicalEvent("message.created", "s1", {
													sessionId: "s1",
													messageId: "a2",
													role: "assistant",
												}),
											]);
										if (scenario === "stale-during-probe")
											yield* commit([
												canonicalEvent("session.provider_changed", "s1", {
													sessionId: "s1",
													oldProvider: "claude",
													newProvider: "target",
													reason: "user",
												}),
												canonicalEvent("session.usage_limited", "s1", {
													instanceId: "target",
													rateLimitType: "seven_day",
													resetsAt,
													cutOffMessageId: "u1",
												}),
											]);
										return scenario === "unavailable"
											? [
													usageReading(instanceId, {
														status: "unavailable",
														reason: "Not logged in",
													}),
												]
											: [usageReading(instanceId)];
									}).pipe(Effect.orDie),
							}),
						),
					);
					yield* continuation.queueLimitPolicy("s1");
					yield* continuation.queueLimitPolicy("barrier");
					// The later row's schedule proves the earlier policy has finished,
					// including paths that intentionally make no switch or dispatch.
					yield* read.listSessionInfos({ projectIds: ["test-project"] }).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							until: (rows) =>
								rows.find((row) => row.id === "barrier")?.limitRecovery
									?.scheduledAt ===
								resetsAt + 900,
						}),
						Effect.timeout("2 seconds"),
					);
					const switched = [
						"switch-first",
						"new-user",
						"user-after-auto",
						"reset-after-auto",
					].includes(scenario);
					const skipped = [
						"off",
						"auto-turn",
						"assistant-after-auto",
						"same-user-after-auto",
					].includes(scenario);
					expect(picked).toEqual(
						scenario === "off"
							? []
							: skipped
								? ["target"]
								: ["claude", "target"],
					);
					expect(probed).toEqual(
						skipped ||
							scenario === "no-target" ||
							scenario === "turn-during-pick"
							? []
							: ["target"],
					);
					expect(dispatched).toEqual(switched ? ["s1"] : []);
					const session = (yield* read.listSessionInfos({
						projectIds: ["test-project"],
					})).find((row) => row.id === "s1");
					expect((yield* read.getSession("s1"))?.provider).toBe(
						switched || scenario === "stale-during-probe" ? "target" : "claude",
					);
					expect(session?.limitRecovery?.scheduledAt).toBe(
						switched ||
							scenario === "turn-during-pick" ||
							scenario === "turn-during-probe" ||
							scenario === "reply-during-probe"
							? undefined
							: resetsAt,
					);
					expect(session?.limitRecovery?.continued).toBe(
						scenario === "reply-during-probe" ? undefined : switched,
					);
					const events = (yield* store.readAllBySession("s1")).slice(before);
					expect(
						events
							.filter((event) => event.type === "session.resumed")
							.map((event) => event.data),
					).toEqual(
						switched
							? [
									{
										instanceId: "target",
										reason: "auto-switch",
										from: "claude",
									},
								]
							: [],
					);
					if (switched) {
						expect(events.map((event) => event.type)).toEqual([
							"session.provider_changed",
							"session.resumed",
						]);
						expect(session?.resumes?.at(-1)).toMatchObject({
							instanceId: "target",
							reason: "auto-switch",
						});
					}
				}).pipe(
					Effect.scoped,
					Effect.provideService(ConfigTag, { ...config, configDir }),
					Effect.provide(
						DaemonSettingsLive(
							makeDaemonConfigFromOptions({
								usageLimits: {
									autoSwitch: scenario !== "off",
									autoResume: true,
									warnAt: 80,
									order: ["target"],
								},
							}),
						).pipe(
							Layer.provide(
								Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
							),
						),
					),
					Effect.provideService(ProviderTurnServiceTag, {
						holdUserTurnsForAccountSwitch: () => Effect.void,
						prepareTurnSession: (input) => Effect.succeed(input.sessionId),
						sendTurn: (input) =>
							Effect.sync(() => {
								dispatched.push(input.sessionId);
							}),
						turnFences: () => ({ stopping: false, switching: false }),
						fenceLifts: Effect.succeed(Stream.never),
						beginStop: () => Effect.succeed(Effect.void),
					}),
					withSwitchServices,
					withContinuationAdmission,
					Effect.provide(makeOverridesStateLive()),
					Effect.provide(persistenceWithBus()),
				),
			);
		} finally {
			rmSync(configDir, { recursive: true, force: true });
		}
	});
}

it("a cancelled invalid due row does not prevent another due row from resuming", async () => {
	const dispatched: string[] = [];
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const { commit, read, continuation } = yield* seed();
				yield* commit(activeRunEvents("s1"));
				yield* commit([
					canonicalEvent("session.created", "s2", {
						sessionId: "s2",
						title: "Another cut-off",
						provider: "claude",
					}),
					canonicalEvent("message.created", "s2", {
						sessionId: "s2",
						messageId: "u2",
						role: "user",
					}),
					canonicalEvent("session.usage_limited", "s2", {
						instanceId: "claude",
						rateLimitType: "seven_day",
						cutOffMessageId: "u2",
					}),
					canonicalEvent("session.resume_scheduled", "s2", {
						instanceId: "claude",
						at: 10,
					}),
				]);
				yield* continuation.sweepDueContinuations(10);
				expect(dispatched).toEqual(["s2"]);
				expect(
					(yield* read.listSessionInfos({
						projectIds: ["test-project"],
					})).every(
						(session) => session.limitRecovery?.scheduledAt === undefined,
					),
				).toBe(true);
			}).pipe(
				Effect.provideService(ConfigTag, config),
				Effect.provideService(Usage, {
					readings: Stream.empty,
					latest: () => Effect.succeed(undefined),
					turnEnded: () => Effect.void,
					refresh: (_options) => Effect.succeed([usageReading("claude")]),
					pickFailover: () => Effect.succeed(undefined),
				}),
				Effect.provideService(ProviderTurnServiceTag, {
					holdUserTurnsForAccountSwitch: () => Effect.void,
					prepareTurnSession: (input) => Effect.succeed(input.sessionId),
					sendTurn: (input) =>
						Effect.sync(() => {
							dispatched.push(input.sessionId);
						}),
					turnFences: () => ({ stopping: false, switching: false }),
					fenceLifts: Effect.succeed(Stream.never),
					beginStop: () => Effect.succeed(Effect.void),
				}),
				withSwitchServices,
				withContinuationAdmission,
				Effect.provide(makeOverridesStateLive()),
				Effect.provide(persistenceWithBus()),
			),
		),
	);
});
