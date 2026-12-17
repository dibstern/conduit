import { mkdirSync, writeFileSync } from "node:fs";
import { describe, it } from "@effect/vitest";
import {
	Clock,
	Deferred,
	Duration,
	Effect,
	Fiber,
	Layer,
	Option,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";
import {
	accountsStateFromInstances,
	NO_OPENCODE_HEALTH,
} from "../../../src/lib/account-directory.js";
import { AccountIdSchema } from "../../../src/lib/contracts/provider-instance.js";
import {
	decodeProviderRuntimeEvent,
	type ProviderRuntimeEvent,
} from "../../../src/lib/contracts/providers/provider-runtime-event.js";
import type { DaemonConfig } from "../../../src/lib/daemon/config-persistence.js";
import { makeAccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import {
	type ProviderRuntimeIngestion,
	ProviderRuntimeIngestionTag,
} from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { makeAttachmentStore } from "../../../src/lib/persistence/attachment-store.js";
import { ClaudeEventPersistEffectTag } from "../../../src/lib/persistence/effect/claude-event-persist-effect.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { configuredClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import { ProviderInstanceFailure } from "../../../src/lib/provider/errors.js";
import {
	ProviderSideEffectReactor,
	type ProviderSideEffectReactorOptions,
} from "../../../src/lib/provider/orchestration-side-effect-reactor.js";
import { ProviderRegistry } from "../../../src/lib/provider/provider-registry.js";
import type {
	EventSink,
	PermissionResponse,
	ProviderCapabilities,
	ProviderInstance,
	ResolvedSendTurnInput,
	TurnResult,
} from "../../../src/lib/provider/types.js";
import { makeTestProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";

const retryCases: Array<{ case: string; outcome: string }> = [];

const completedTurn: TurnResult = {
	status: "completed",
	cost: 0,
	tokens: { input: 0, output: 0 },
	durationMs: 1,
	providerStateUpdates: [],
};

const emptyCapabilities: ProviderCapabilities = {
	models: [],
	supportsTools: false,
	supportsThinking: false,
	supportsPermissions: false,
	supportsQuestions: false,
	supportsAttachments: false,
	supportsFork: false,
	supportsRevert: false,
	commands: [],
};

function makeProvider(
	sendTurnEffect: ProviderInstance["sendTurnEffect"],
	providerId = "claude",
): ProviderInstance {
	return {
		providerId,
		generateTextEffect: () => Effect.die("not used"),
		discoverEffect: () => Effect.succeed(emptyCapabilities),
		// The fake provider emits its own completion frame. Its return value alone
		// cannot settle the command or release the next session request.
		sendTurnEffect: (input) =>
			sendTurnEffect(input).pipe(
				Effect.tap((result) =>
					result.status === "completed" && input.runId
						? Clock.currentTimeMillis.pipe(
								Effect.flatMap((createdAt) =>
									input.eventSink.push({
										eventId: `provider-end:${input.runId}:${input.commandAttempt}`,
										type: "turn.completed",
										providerId,
										sessionId: input.sessionId,
										runId: input.runId,
										providerRefs: {},
										rawSource: { kind: "test.provider" },
										createdAt,
										data: { messageId: "", duration: result.durationMs },
									}),
								),
								Effect.mapError(
									(cause) =>
										new ProviderInstanceFailure({
											providerId: "claude",
											operation: "sendTurn",
											cause,
										}),
								),
							)
						: Effect.void,
				),
			),
		interruptTurnEffect: () => Effect.void,
		resolvePermissionEffect: () => Effect.void,
		resolveQuestionEffect: () => Effect.void,
		shutdownEffect: () => Effect.void,
		endSessionEffect: () => Effect.void,
	};
}

describe("ProviderSideEffectReactor", () => {
	for (const providerId of ["claude", "cursor"])
		it.effect(`retains a detached ${providerId} send for runner recovery`, () =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql, { providerId });
				const detached = yield* Deferred.make<void>();
				let reactor: ProviderSideEffectReactor;
				const recoverDetachedSession = vi.fn((sessionId: string) =>
					Effect.sync(() => {
						expect(sessionId).toBe("session-1");
						expect(reactor.ownsPendingSend(sessionId, "cmd-1", 10, 1)).toBe(
							false,
						);
					}),
				);
				reactor = yield* makeReactor({
					recoverDetachedSession,
					registry: new ProviderRegistry([
						makeProvider(
							() =>
								Deferred.succeed(detached, undefined).pipe(
									Effect.andThen(
										Effect.fail(
											new ProviderInstanceFailure({
												providerId,
												operation: "detach runner",
												code: "runner_detached",
												cause: "Project released its runner attachment",
											}),
										),
									),
								),
							providerId,
						),
					]),
				});
				const worker = yield* Effect.forkChild(reactor.runCommand("cmd-1"));
				yield* Deferred.await(detached);
				yield* TestClock.adjust("1 second");
				expect(recoverDetachedSession).toHaveBeenCalledExactlyOnceWith(
					"session-1",
				);
				expect(
					yield* sql`SELECT status, error_code, attempt_count FROM provider_command_outbox`,
				).toEqual([{ status: "running", error_code: null, attempt_count: 1 }]);
				expect(yield* sql`SELECT status FROM command_receipts`).toEqual([
					{ status: "side_effect_requested" },
				]);
				expect(
					yield* sql`SELECT status, started_at FROM provider_runs`,
				).toEqual([{ status: "pending", started_at: null }]);
				expect(
					yield* sql`SELECT type FROM events WHERE type = 'turn.error'`,
				).toEqual([]);
				expect(reactor.ownsPendingSend("session-1", "cmd-1", 10, 1)).toBe(
					false,
				);
				const ingestion = yield* ProviderRuntimeIngestionTag;
				for (const type of ["run.started", "turn.completed"] as const)
					yield* ingestion.ingest({
						eventId: `recovered:${type}`,
						type,
						providerId,
						sessionId: "session-1",
						runId: "run:cmd-1",
						providerRefs: {},
						rawSource: { kind: "test.runner-recovery" },
						createdAt: 2000,
						data:
							type === "run.started"
								? { inputId: "legacy-user-1", requestedRunId: "run:cmd-1" }
								: { messageId: "", duration: 1 },
					});
				yield* TestClock.adjust("1 second");
				expect(yield* Fiber.join(worker)).toMatchObject({
					status: "completed",
				});
				expect(
					yield* sql`SELECT status, attempt_count FROM provider_command_outbox`,
				).toEqual([{ status: "completed", attempt_count: 1 }]);
			}).pipe(Effect.provide(reactorTestLayer)),
		);

	for (const joined of [false, true])
		for (const released of [false, true])
			it.effect(
				`runner-held uncertainty waits for its ledger outcome (joined=${joined}, released=${released})`,
				() =>
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						yield* seedSendTurnOutbox(sql);
						const owner = joined ? "owner-run" : "run:cmd-1";
						if (joined) {
							yield* sql`INSERT INTO provider_runs (id, session_id, status, requested_at)
						VALUES (${owner}, 'session-1', 'running', 1)`;
						}
						const commit = yield* makeCommitAndSignal;
						const commandId = joined ? "owner-command" : "cmd-1";
						yield* commit([
							canonicalEvent("run.dispatched", "session-1", {
								runId: owner,
								runnerId: "held-runner",
								commandId,
								transmission: 1,
							}),
							...(released
								? [
										canonicalEvent("run.released", "session-1", {
											runId: owner,
											runnerId: "held-runner",
											commandId,
											transmission: 1,
											reason: "ResumeRejected",
										}),
									]
								: []),
						]);
						const sent = yield* Deferred.make<void>();
						const reply = yield* Deferred.make<void>();
						const reactor = yield* makeReactor({
							registry: new ProviderRegistry([
								makeProvider(() =>
									Deferred.succeed(sent, undefined).pipe(
										Effect.andThen(Deferred.await(reply)),
										Effect.as({
											...completedTurn,
											status: "indeterminate" as const,
										}),
									),
								),
							]),
							outcomePollInterval: "10 millis",
						});
						const caller = yield* Effect.forkChild(reactor.runCommand("cmd-1"));
						yield* Deferred.await(sent);
						if (joined)
							yield* sql`UPDATE provider_runs SET status = 'joined', joined_into = ${owner}
						WHERE id = 'run:cmd-1'`;
						yield* Deferred.succeed(reply, undefined);
						yield* TestClock.adjust("100 millis");
						expect(caller.pollUnsafe()).toBeUndefined();
						expect(
							yield* sql`SELECT error_code FROM provider_command_outbox`,
						).toEqual([{ error_code: null }]);
						expect(yield* sql`SELECT error_code FROM command_receipts`).toEqual(
							[{ error_code: null }],
						);
						yield* (yield* ProviderRuntimeIngestionTag).ingest({
							eventId: "held-run-completed",
							type: "turn.completed",
							providerId: "claude",
							sessionId: "session-1",
							runId: owner,
							providerRefs: {},
							rawSource: { kind: "test.runner" },
							createdAt: 3,
							data: { messageId: "", duration: 1 },
						});
						yield* TestClock.adjust("10 millis");
						expect((yield* Fiber.join(caller)).status).toBe("completed");
					}).pipe(Effect.provide(reactorTestLayer)),
			);

	it.effect(
		"places a claimed input and its failure before intake atomically",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql, { providerId: "opencode" });
				yield* (yield* makeCommitAndSignal)([
					canonicalEvent("session.created", "session-1", {
						sessionId: "session-1",
						provider: "opencode",
						title: "Named failure",
					}),
				]);
				const attachmentStore = yield* makeAttachmentStore;
				const ref = yield* attachmentStore.put(
					"data:image/png;base64,aW1hZ2U=",
				);
				yield* sql`UPDATE provider_command_outbox SET payload_json = json_set(payload_json,
				'$.images', json(${JSON.stringify([ref])}))`;
				const reactor = yield* makeReactor({
					attachmentStore,
					persistUserMessage: (yield* ClaudeEventPersistEffectTag)
						.persistUserMessage,
					registry: new ProviderRegistry([
						makeProvider(
							() =>
								Effect.fail(
									new ProviderInstanceFailure({
										providerId: "opencode",
										operation: "sendTurn",
										cause: {
											code: "SEND_FAILED",
											message: "OpenCode unreachable",
										},
									}),
								),
							"opencode",
						),
					]),
				});
				expect(yield* reactor.runCommand("cmd-1")).toMatchObject({
					status: "error",
				});
				expect(yield* sql`SELECT run_id, state, started_at FROM turns`).toEqual(
					[{ run_id: "run:cmd-1", state: "error", started_at: null }],
				);
				expect(
					yield* sql`SELECT status, started_at FROM provider_runs`,
				).toEqual([{ status: "error", started_at: null }]);
				expect(
					yield* sql`SELECT status, attempt_count FROM provider_command_outbox`,
				).toEqual([{ status: "failed", attempt_count: 1 }]);
				expect(yield* sql`SELECT status FROM command_receipts`).toEqual([
					{ status: "side_effect_failed" },
				]);
				expect(
					yield* sql`SELECT type FROM message_parts ORDER BY type`,
				).toEqual([{ type: "error" }, { type: "file" }, { type: "text" }]);
				expect(
					yield* sql`SELECT events.type, json_extract(events.metadata, '$.runId') AS run_id
					FROM sessions JOIN events ON events.session_id = sessions.id
					AND events.stream_version = sessions.last_turn_end_version`,
				).toEqual([{ type: "turn.error", run_id: "run:cmd-1" }]);
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	for (const retry of [false, true])
		it.effect(
			`places continuation membership at claim before provider intake (retry: ${retry})`,
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* seedSendTurnOutbox(sql, { runId: "reserved-run" });
					const commit = yield* makeCommitAndSignal;
					yield* commit([
						canonicalEvent(
							"run.requested",
							"session-1",
							{ runId: "old-run", inputId: "cut-off" },
							{ createdAt: 10 },
						),
						canonicalEvent(
							"message.created",
							"session-1",
							{ sessionId: "session-1", messageId: "cut-off", role: "user" },
							{ metadata: { runId: "old-run" }, createdAt: 10 },
						),
						canonicalEvent(
							"turn.completed",
							"session-1",
							{ messageId: "" },
							{
								provider: "claude",
								metadata: { runId: "old-run" },
								createdAt: 20,
							},
						),
					]);
					yield* sql`UPDATE provider_command_outbox SET payload_json = json_set(payload_json, '$.continuation', json_object('cutOffMessageId', 'cut-off'))`;
					if (retry) {
						yield* sql`UPDATE provider_runs SET status = 'error', completed_at = 1000 WHERE id = 'reserved-run'`;
						yield* sql`UPDATE provider_command_outbox SET recorded_status = 'retryable_failed', attempt_count = 1, settled_transmission = 1, next_attempt_at = 0`;
					}
					expect(
						yield* sql`SELECT run_id, state FROM turns WHERE id = 'cut-off'`,
					).toEqual([{ run_id: "old-run", state: "completed" }]);
					const send = vi.fn((input: ResolvedSendTurnInput) =>
						Effect.gen(function* () {
							expect(
								yield* sql`SELECT run_id, state, started_at FROM turns WHERE id = 'cut-off'`,
							).toEqual([
								{ run_id: input.runId, state: "pending", started_at: null },
							]);
							expect(
								yield* sql`SELECT event_id FROM events WHERE event_id = ${`continuation-placement:${input.runId}`}`,
							).toHaveLength(1);
							expect(input.runId === "reserved-run").toBe(!retry);
							return completedTurn;
						}).pipe(Effect.orDie),
					);
					const reactor = yield* makeReactor({
						registry: new ProviderRegistry([makeProvider(send)]),
					});
					expect((yield* reactor.runCommand("cmd-1")).status).toBe("completed");
					expect(send).toHaveBeenCalledOnce();
				}).pipe(Effect.provide(reactorTestLayer)),
		);
	it.effect(
		"foreground sends wait behind an open indeterminate reservation without holding admission",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				yield* sql`UPDATE provider_command_outbox SET recorded_status = 'running', attempt_count = 1, error_code = 'delivery_indeterminate'`;
				yield* sql`UPDATE command_receipts SET error_code = 'delivery_indeterminate'`;
				yield* seedSendTurnOutbox(sql, {
					commandId: "cmd-c",
					requestSequence: 11,
				});
				const sendTurn = vi.fn(() =>
					Effect.succeed({ ...completedTurn, status: "accepted" as const }),
				);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
				});
				const waiting = yield* Effect.forkChild(reactor.runCommand("cmd-c"));
				yield* TestClock.adjust("1 second");
				expect(sendTurn).not.toHaveBeenCalled();
				expect(
					yield* sql`SELECT status, attempt_count FROM provider_command_outbox WHERE command_id = 'cmd-c'`,
				).toEqual([{ status: "pending", attempt_count: 0 }]);
				expect(waiting.pollUnsafe()).toBeUndefined();
				expect(yield* reactor.runOnce()).toBe(0);
			}).pipe(Effect.provide(reactorTestLayer)),
	);
	for (const providerId of ["claude", "codex", "opencode", "cursor"])
		for (const placed of [false, true])
			it.effect(
				`interrupts a ${providerId} local recall before intake (placed=${placed})`,
				() =>
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						yield* seedSendTurnOutbox(sql, { providerId });
						const { persistUserMessage } = yield* ClaudeEventPersistEffectTag;
						if (placed) {
							yield* (yield* makeCommitAndSignal)([
								canonicalEvent("session.created", "session-1", {
									sessionId: "session-1",
									provider: providerId,
									title: "Recall",
								}),
							]);
							yield* persistUserMessage("session-1", "hello", {
								messageId: "legacy-user-1",
								inputId: "cmd-1",
								runId: "run:cmd-1",
								provider: providerId,
							});
						}
						const reactor = yield* makeReactor({
							persistUserMessage,
							registry: new ProviderRegistry([
								makeProvider(
									() =>
										Effect.succeed({ ...completedTurn, status: "cancelled" }),
									providerId,
								),
							]),
						});
						const caller = yield* Effect.forkChild(reactor.runCommand("cmd-1"));
						yield* TestClock.adjust("1 second");
						expect(caller.pollUnsafe()).toBeDefined();
						expect(yield* Fiber.join(caller)).toMatchObject({
							status: "interrupted",
							error: { code: "interrupted" },
						});
						expect(
							yield* sql`SELECT status, started_at FROM provider_runs`,
						).toEqual([{ status: "interrupted", started_at: null }]);
						expect(
							yield* sql`SELECT run_id, state, started_at FROM turns`,
						).toEqual(
							placed
								? [
										{
											run_id: "run:cmd-1",
											state: "interrupted",
											started_at: null,
										},
									]
								: [],
						);
						expect(
							yield* sql`SELECT type, json_extract(metadata, '$.runId') AS run_id FROM events
								WHERE type IN ('turn.error', 'turn.interrupted')`,
						).toEqual([{ type: "turn.interrupted", run_id: "run:cmd-1" }]);
						expect(
							yield* sql`SELECT status, error_code FROM provider_command_outbox`,
						).toEqual([{ status: "failed", error_code: "interrupted" }]);
						expect(
							yield* sql`SELECT status, error_code FROM command_receipts`,
						).toEqual([
							{ status: "side_effect_failed", error_code: "interrupted" },
						]);
					}).pipe(Effect.provide(reactorTestLayer)),
			);
	it.effect(
		"a start in intake has no clock: no deadline recalls it (2.1 row 202)",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				const sent = yield* Deferred.make<ResolvedSendTurnInput>();
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([
						makeProvider((input: ResolvedSendTurnInput) =>
							Deferred.succeed(sent, input).pipe(
								Effect.andThen(Effect.never),
								Effect.as(completedTurn),
							),
						),
					]),
				});
				const caller = yield* Effect.forkChild(reactor.runCommand("cmd-1"));
				const input = yield* Deferred.await(sent);
				yield* TestClock.adjust("10 minutes");
				expect(input.abortSignal.aborted).toBe(false);
				expect(caller.pollUnsafe()).toBeUndefined();
				expect(
					yield* sql`SELECT status, error_code FROM provider_command_outbox`,
				).toEqual([{ status: "running", error_code: null }]);
			}).pipe(Effect.provide(reactorTestLayer)),
	);
	it.effect(
		"acknowledges an adapter's committed failure without emitting a second terminal",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql, { runId: "failed-intake" });
				const failure = new ProviderInstanceFailure({
					providerId: "claude",
					operation: "sendTurn",
					cause: new Error("Runner refused intake"),
				});
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([
						makeProvider((input) =>
							input.eventSink
								.push({
									eventId: "native-failure",
									type: "turn.error",
									providerId: "claude",
									sessionId: input.sessionId,
									runId: input.runId,
									providerRefs: {},
									rawSource: { kind: "test.provider" },
									createdAt: 2,
									data: {
										messageId: "",
										error: "Runner refused intake",
										code: "runner_refused",
									},
								})
								.pipe(
									Effect.mapError(() => failure),
									Effect.andThen(Effect.fail(failure)),
								),
						),
					]),
				});
				yield* reactor.drain();
				expect(
					yield* sql`SELECT type FROM events WHERE type = 'turn.error'`,
				).toEqual([{ type: "turn.error" }]);
				expect(
					yield* sql`SELECT status, error_code FROM provider_command_outbox`,
				).toEqual([{ status: "failed", error_code: "runner_refused" }]);
			}).pipe(Effect.provide(reactorTestLayer)),
	);
	it.effect(
		"a projected failure bounds local recall without a runner acknowledgement",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				const dispatched = yield* Deferred.make<{
					runId: string;
					signal: AbortSignal;
				}>();
				const acknowledged = yield* Deferred.make<void>();
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([
						makeProvider((input) =>
							Deferred.succeed(dispatched, {
								runId: input.runId ?? "",
								signal: input.abortSignal,
							}).pipe(
								Effect.andThen(Deferred.await(acknowledged)),
								Effect.as({ ...completedTurn, status: "cancelled" as const }),
							),
						),
					]),
					outcomePollInterval: "10 millis",
				});
				const caller = yield* Effect.forkChild(reactor.runCommand("cmd-1"));
				const { runId, signal } = yield* Deferred.await(dispatched);
				const ingestion = yield* ProviderRuntimeIngestionTag;
				yield* ingestion.ingest({
					eventId: "pre-intake-timeout",
					type: "turn.error",
					providerId: "claude",
					sessionId: "session-1",
					runId,
					providerRefs: {},
					rawSource: { kind: "test.timeout" },
					createdAt: 3,
					data: {
						messageId: "",
						error: "No intake",
						code: "provider_error",
					},
				});
				yield* TestClock.adjust("10 millis");
				expect(signal.aborted).toBe(true);
				yield* TestClock.adjust("1 second");
				expect(caller.pollUnsafe()).toBeDefined();
				expect(yield* Fiber.join(caller)).toMatchObject({
					status: "error",
					error: { code: "provider_error" },
				});
				expect(signal.aborted).toBe(true);
				expect(yield* sql`SELECT status FROM provider_command_outbox`).toEqual([
					{ status: "failed" },
				]);
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect("a projected failure bounds background local recall", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* seedSendTurnOutbox(sql);
			const dispatched = yield* Deferred.make<ResolvedSendTurnInput>();
			const acknowledged = yield* Deferred.make<void>();
			const reactor = yield* makeReactor({
				registry: new ProviderRegistry([
					makeProvider((input) =>
						Deferred.succeed(dispatched, input).pipe(
							Effect.andThen(Deferred.await(acknowledged)),
							Effect.as({ ...completedTurn, status: "cancelled" as const }),
						),
					),
				]),
				outcomePollInterval: "10 millis",
			});
			const drain = yield* Effect.forkChild(reactor.runOnce());
			const input = yield* Deferred.await(dispatched);
			const ingestion = yield* ProviderRuntimeIngestionTag;
			yield* ingestion.ingest({
				eventId: "background-intake-timeout",
				type: "turn.error",
				providerId: "claude",
				sessionId: input.sessionId,
				runId: input.runId,
				providerRefs: {},
				rawSource: { kind: "test.timeout" },
				createdAt: 3,
				data: {
					messageId: "",
					error: "No intake",
					code: "provider_error",
				},
			});
			yield* TestClock.adjust("10 millis");
			expect(input.abortSignal.aborted).toBe(true);
			yield* TestClock.adjust("1 second");
			expect(yield* Fiber.join(drain)).toBe(1);
			expect(yield* sql`SELECT status FROM provider_command_outbox`).toEqual([
				{ status: "failed" },
			]);
		}).pipe(Effect.provide(reactorTestLayer)),
	);

	for (const terminal of ["turn.completed", "turn.error"] as const)
		it.effect(
			`a foreground intake acknowledgement waits for ${terminal} without aborting retained native work`,
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* seedSendTurnOutbox(sql);
					const intake = yield* Deferred.make<{
						runId: string;
						signal: AbortSignal;
					}>();
					const reactor = yield* makeReactor({
						registry: new ProviderRegistry([
							makeProvider((input) =>
								input.eventSink
									.push({
										eventId: "intake",
										type: "run.started",
										providerId: "claude",
										sessionId: input.sessionId,
										runId: input.runId,
										providerRefs: {},
										rawSource: { kind: "test.provider" },
										createdAt: 2,
										data: {
											inputId: input.inputId,
											requestedRunId: input.runId,
										},
									})
									.pipe(
										Effect.andThen(
											Deferred.succeed(intake, {
												runId: input.runId ?? "",
												signal: input.abortSignal,
											}),
										),
										Effect.as<TurnResult>({
											...completedTurn,
											status: "accepted",
										}),
										Effect.mapError(
											(cause) =>
												new ProviderInstanceFailure({
													providerId: "claude",
													operation: "sendTurn",
													cause,
												}),
										),
									),
							),
						]),
						outcomePollInterval: "10 millis",
						outcomePollTimeout: "1 second",
					});
					const caller = yield* Effect.forkChild(reactor.runCommand("cmd-1"));
					const { runId, signal } = yield* Deferred.await(intake);
					yield* TestClock.adjust("100 millis");
					expect(caller.pollUnsafe()).toBeUndefined();
					expect(
						yield* sql`SELECT status FROM provider_command_outbox`,
					).toEqual([{ status: "running" }]);
					const ingestion = yield* ProviderRuntimeIngestionTag;
					yield* ingestion.ingest({
						eventId: "own-end",
						type: terminal,
						providerId: "claude",
						sessionId: "session-1",
						runId,
						providerRefs: {},
						rawSource: { kind: "test.provider" },
						createdAt: 3,
						data: { messageId: "", error: "Native failure" },
					});
					yield* TestClock.adjust("10 millis");
					expect((yield* Fiber.join(caller)).status).toBe(
						terminal === "turn.completed" ? "completed" : "error",
					);
					expect(signal.aborted).toBe(false);
					expect(yield* sql`SELECT status FROM command_receipts`).toEqual([
						{
							status:
								terminal === "turn.completed"
									? "side_effect_completed"
									: "side_effect_failed",
						},
					]);
				}).pipe(Effect.provide(reactorTestLayer)),
		);

	it.effect("handoff intake does not end native work", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* seedSendTurnOutbox(sql);
			const reactor = yield* makeReactor({
				registry: new ProviderRegistry([
					makeProvider((input) =>
						input.eventSink
							.push({
								eventId: "accepted-before-bookkeeping",
								type: "run.started",
								providerId: "claude",
								sessionId: input.sessionId,
								runId: input.runId,
								providerRefs: {},
								rawSource: { kind: "test.provider" },
								createdAt: 2,
								data: { inputId: input.inputId, requestedRunId: input.runId },
							})
							.pipe(
								Effect.as<TurnResult>({
									...completedTurn,
									status: "accepted",
									handoff: { included: 1, omitted: 0, tokens: 1 },
								}),
								Effect.mapError(
									(cause) =>
										new ProviderInstanceFailure({
											providerId: "claude",
											operation: "sendTurn",
											cause,
										}),
								),
							),
					),
				]),
			});
			yield* reactor.drain();
			expect(yield* sql`SELECT status FROM provider_runs`).toEqual([
				{ status: "running" },
			]);
			expect(yield* sql`SELECT status FROM provider_command_outbox`).toEqual([
				{ status: "running" },
			]);
			expect(
				yield* sql`SELECT type FROM events WHERE type = 'turn.error'`,
			).toEqual([]);
			const ingestion = yield* ProviderRuntimeIngestionTag;
			yield* ingestion.ingest({
				eventId: "own-native-end",
				type: "turn.completed",
				providerId: "claude",
				sessionId: "session-1",
				runId: "run:cmd-1",
				providerRefs: {},
				rawSource: { kind: "test.provider" },
				createdAt: 3,
				data: { messageId: "" },
			});
			expect(yield* sql`SELECT status FROM provider_command_outbox`).toEqual([
				{ status: "completed" },
			]);
		}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"preserves the declined delivery code through owned interruption settlement",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				const commit = yield* makeCommitAndSignal;
				yield* commit([
					canonicalEvent("input.admitted", "session-1", {
						sessionId: "session-1",
						inputId: "queued",
						delivery: "queue",
						request: { text: "next" },
					}),
					canonicalEvent(
						"run.requested",
						"session-1",
						{ runId: "active", inputId: "first" },
						{ createdAt: 100 },
					),
					canonicalEvent(
						"run.started",
						"session-1",
						{ requestedRunId: "active", inputId: "first" },
						{ createdAt: 100, metadata: { runId: "active" } },
					),
				]);

				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([
						makeProvider(() =>
							Effect.succeed<TurnResult>({
								...completedTurn,
								status: "steer-declined",
							}),
						),
					]),
				});
				expect((yield* reactor.runCommand("cmd-1")).status).toBe(
					"steer-declined",
				);
				expect(
					yield* sql`SELECT outbox.status AS outbox_status, outbox.error_code,
				receipt.status AS receipt_status, receipt.error_code AS receipt_error_code
				FROM provider_command_outbox outbox JOIN command_receipts receipt ON receipt.command_id = outbox.command_id`,
				).toEqual([
					{
						outbox_status: "failed",
						error_code: "steer-declined",
						receipt_status: "side_effect_failed",
						receipt_error_code: "steer-declined",
					},
				]);
				const read = yield* ReadQueryEffectTag;
				expect(yield* read.readInboxState("session-1")).toMatchObject({
					paused: false,
				});
				yield* commit([
					canonicalEvent(
						"turn.completed",
						"session-1",
						{ messageId: "" },
						{ provider: "claude", metadata: { runId: "active" } },
					),
				]);
				expect(yield* read.readInboxState("session-1")).toMatchObject({
					paused: false,
				});
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	// Separate sessions must make progress while a turn is held; overlapping
	// drains must neither overtake that session's head nor duplicate any call.
	it.effect(
		"drains sessions concurrently and preserves each session's request order",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const started = yield* Deferred.make<void>();
				const finish = yield* Deferred.make<void>();
				const calls: string[] = [];
				for (const [commandId, requestSequence, sessionId] of [
					["first", 10, "session-a"],
					["second", 20, "session-a"],
					["other", 30, "session-b"],
				] as const) {
					yield* seedSendTurnOutbox(sql, { commandId, requestSequence });
					yield* sql`UPDATE provider_command_outbox SET session_id = ${sessionId},
					payload_json = json_set(payload_json, '$.sessionId', ${sessionId}, '$.prompt', ${commandId})
					WHERE command_id = ${commandId}`;
					yield* sql`INSERT OR IGNORE INTO sessions (id, project_id, provider, created_at, updated_at)
						VALUES (${sessionId}, 'test-project', 'claude', 1, 1)`;
					yield* sql`UPDATE provider_runs SET session_id = ${sessionId} WHERE id = ${`run:${commandId}`}`;
				}
				yield* sql`UPDATE provider_command_outbox SET recorded_status = 'retryable_failed',
				attempt_count = 1, settled_transmission = 1, next_attempt_at = 1000 WHERE command_id = 'other'`;
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([
						makeProvider((input) =>
							Effect.gen(function* () {
								calls.push(input.prompt);
								if (input.prompt === "first") {
									yield* Deferred.succeed(started, undefined);
									yield* Deferred.await(finish);
								}
								return completedTurn;
							}),
						),
					]),
				});
				const firstDrain = yield* Effect.forkChild(reactor.drain());
				yield* Deferred.await(started);
				yield* TestClock.adjust("1 second");
				yield* Effect.all([reactor.drain(), reactor.drain()]);
				expect(calls).toEqual(["first", "other"]);
				yield* Deferred.succeed(finish, undefined);
				yield* Fiber.join(firstDrain);
				expect(calls).toEqual(["first", "other", "second"]);
				expect(yield* readOutboxRetryState(sql, 30)).toMatchObject({
					status: "completed",
					attempt_count: 2,
				});
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect("wakes a retry already due when its wake is armed", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				yield* sql`UPDATE provider_command_outbox SET recorded_status = 'retryable_failed',
				attempt_count = 1, settled_transmission = 1, next_attempt_at = 1000`;
				let reads = 0;
				const sendTurn = vi.fn(() => Effect.succeed(completedTurn));
				const reactor = yield* makeReactor({
					nowMs: () => (++reads === 1 ? 999 : 1000),
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
				});
				yield* reactor.drain();
				yield* TestClock.adjust("1 millis");
				expect(sendTurn).toHaveBeenCalledTimes(1);
				expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
					status: "completed",
					attempt_count: 2,
				});
			}),
		).pipe(Effect.provide(reactorTestLayer)),
	);

	// S-a: a retry that falls due while another session holds the drain is woken
	// at its retryAt, not left for the periodic drain.
	it.effect("wakes a retry that falls due during a held drain", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const started = yield* Deferred.make<void>();
				const finish = yield* Deferred.make<void>();
				const calls: string[] = [];
				for (const [commandId, requestSequence, sessionId] of [
					["first", 10, "session-a"],
					["other", 30, "session-b"],
				] as const) {
					yield* seedSendTurnOutbox(sql, { commandId, requestSequence });
					yield* sql`UPDATE provider_command_outbox SET session_id = ${sessionId},
					payload_json = json_set(payload_json, '$.sessionId', ${sessionId}, '$.prompt', ${commandId})
					WHERE command_id = ${commandId}`;
					yield* sql`INSERT OR IGNORE INTO sessions (id, project_id, provider, created_at, updated_at)
						VALUES (${sessionId}, 'test-project', 'claude', 1, 1)`;
					yield* sql`UPDATE provider_runs SET session_id = ${sessionId} WHERE id = ${`run:${commandId}`}`;
				}
				yield* sql`UPDATE provider_command_outbox SET recorded_status = 'retryable_failed',
				attempt_count = 1, settled_transmission = 1, next_attempt_at = 1000 WHERE command_id = 'other'`;
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([
						makeProvider((input) =>
							Effect.gen(function* () {
								calls.push(input.prompt);
								if (input.prompt === "first") {
									yield* Deferred.succeed(started, undefined);
									yield* Deferred.await(finish);
								}
								return completedTurn;
							}),
						),
					]),
				});
				const held = yield* Effect.forkChild(reactor.drain());
				yield* Deferred.await(started);
				yield* TestClock.adjust("1 second");
				expect(calls).toEqual(["first", "other"]);
				yield* Deferred.succeed(finish, undefined);
				yield* Fiber.join(held);
			}),
		).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect("does not overtake an earlier retry that is not due", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* seedSendTurnOutbox(sql, {
				commandId: "first",
				requestSequence: 10,
			});
			yield* seedSendTurnOutbox(sql, {
				commandId: "second",
				requestSequence: 20,
			});
			yield* sql`UPDATE provider_command_outbox SET recorded_status = 'retryable_failed',
				attempt_count = 1, settled_transmission = 1, next_attempt_at = 1000 WHERE command_id = 'first'`;
			const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
				Effect.succeed(completedTurn),
			);
			const reactor = yield* makeReactor({
				registry: new ProviderRegistry([makeProvider(sendTurn)]),
			});
			yield* reactor.drain();
			expect(sendTurn).not.toHaveBeenCalled();
			yield* TestClock.adjust("1 second");
			yield* reactor.drain();
			expect(sendTurn).toHaveBeenCalledTimes(2);
		}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect("refuses the carried account when it is no longer registered", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const account = {
				id: AccountIdSchema.make("current-account"),
				name: "Current account",
				driver: "claude" as const,
				folder: configuredClaudeConfigDir("/tmp/test-claude-account"),
				usageEligible: true,
			};
			yield* seedSendTurnOutbox(sql, {
				providerId: "removed-account",
				payloadJson: JSON.stringify({
					sessionId: "session-1",
					inputId: "turn-1",
					prompt: "hello",
					providerState: {},
					workspaceRoot: "/tmp/test-project",
					extraFolders: [],
					account,
					instanceId: account.id,
					configDir: account.folder,
					folderSource: "account",
				}),
			});
			const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
				Effect.succeed(completedTurn),
			);
			const accountDirectory = makeAccountDirectory(
				Effect.succeed(
					accountsStateFromInstances(
						[],
						configuredClaudeConfigDir("/tmp/g4zp-test-default"),
					),
				),
				Effect.succeed(NO_OPENCODE_HEALTH),
			);
			const resolveAccount = vi.spyOn(accountDirectory, "resolve");
			const reactor = yield* makeReactor({
				registry: new ProviderRegistry([makeProvider(sendTurn)]),
				accountDirectory,
			});

			yield* reactor.drain();

			expect(sendTurn).not.toHaveBeenCalled();
			expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
				status: "failed",
				attempt_count: 1,
				next_attempt_at: null,
			});
			expect(resolveAccount).toHaveBeenCalledExactlyOnceWith({
				_tag: "Id",
				id: account.id,
			});
			expect(
				(yield* sql<{
					provider_id: string;
				}>`SELECT provider_id FROM provider_command_outbox WHERE command_id = 'cmd-1'`)[0]
					?.provider_id,
			).toBe("removed-account");
		}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect("executes committed side effects once after commit", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
				Effect.succeed(completedTurn),
			);
			const getNativeSession = vi.fn((_sessionId: string) =>
				Effect.succeed({
					instanceId: "claude",
					resumeSessionId: "live-interrupted-cursor",
				}),
			);
			yield* seedSendTurnOutbox(sql);
			const reactor = yield* makeReactor({
				registry: new ProviderRegistry([
					{
						...makeProvider(sendTurn),
						getNativeSessionEffect: getNativeSession,
					},
				]),
			});

			expect(sendTurn).not.toHaveBeenCalled();
			yield* reactor.drain();
			yield* reactor.drain();

			expect(sendTurn).toHaveBeenCalledTimes(1);
			expect(getNativeSession).toHaveBeenCalledExactlyOnceWith("session-1");
			expect(sendTurn.mock.calls[0]?.[0]).toMatchObject({
				sessionId: "session-1",
				inputId: "legacy-user-1",
				prompt: "hello",
				workspaceRoot: "/repo",
				resumeSessionId: "live-interrupted-cursor",
				startFreshNativeSession: false,
			});
			expect(
				(yield* sql.unsafe<{ status: string; attempt_count: number }>(
					"SELECT status, attempt_count FROM provider_command_outbox WHERE request_sequence = ?",
					[10],
				))[0],
			).toEqual({ status: "completed", attempt_count: 1 });
			expect(
				(yield* sql.unsafe<{ status: string }>(
					"SELECT status FROM command_receipts WHERE command_id = ?",
					["cmd-1"],
				))[0],
			).toEqual({ status: "side_effect_completed" });
		}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"routes a durable named-instance command through its driver runtime",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const config: DaemonConfig = {
					pid: 1234,
					port: 2633,
					pinHash: null,
					tls: false,
					debug: false,
					keepAwake: false,
					projects: [],
					instances: [
						{
							id: "work-claude",
							name: "Work Claude",
							port: 0,
							managed: false,
							driver: "claude",
						},
					],
				};
				const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
					Effect.succeed(completedTurn),
				);
				yield* seedSendTurnOutbox(sql, { providerId: "work-claude" });
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
					accountDirectory: makeAccountDirectory(
						Effect.succeed(
							accountsStateFromInstances(
								(config.instances ?? []).map((instance) => ({
									...instance,
									driver: instance.driver ?? "opencode",
								})),
								configuredClaudeConfigDir("/tmp/g4zp-test-default"),
							),
						),
						Effect.succeed(NO_OPENCODE_HEALTH),
					),
				});

				yield* reactor.drain();

				expect(sendTurn).toHaveBeenCalledTimes(1);
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"resumes an old-format durable named-instance turn with its migrated native thread",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const events = yield* EventStoreEffectTag;
				yield* sql`
					INSERT INTO sessions (id, project_id, provider, title, status, created_at, updated_at)
					VALUES ('session-1', 'test-project', 'work-claude', 'Work', 'idle', 1, 1),
						('session-2', 'test-project', 'personal', 'Other', 'idle', 1, 1)`;
				yield* events.appendBatch([
					canonicalEvent("session.created", "session-2", {
						sessionId: "session-2",
						title: "Other",
						provider: "personal",
					}),
					canonicalEvent("session.created", "session-1", {
						sessionId: "session-1",
						title: "Work",
						provider: "work-claude",
					}),
					canonicalEvent("session.renamed", "session-2", {
						sessionId: "session-2",
						title: "Other renamed",
					}),
					canonicalEvent("session.renamed", "session-1", {
						sessionId: "session-1",
						title: "Work renamed",
					}),
				]);
				yield* sql`
					INSERT INTO provider_state (session_id, key, value) VALUES
						('session-1', 'resumeSessionId', 'legacy-work-sdk-session'),
						('session-1', 'claudeConfigDir', '/accounts/work')`;
				yield* seedSendTurnOutbox(sql, { providerId: "work-claude" });
				yield* sql`UPDATE provider_command_outbox SET payload_json = json_set(
					payload_json, '$.providerState', json(${JSON.stringify({
						resumeSessionId: "legacy-work-sdk-session",
						claudeConfigDir: "/accounts/work",
					})})) WHERE command_id = 'cmd-1'`;
				const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
					Effect.succeed(completedTurn),
				);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
					accountDirectory: makeAccountDirectory(
						Effect.succeed(
							accountsStateFromInstances(
								[
									{
										id: "work-claude",
										name: "Work",
										driver: "claude",
									},
								],
								configuredClaudeConfigDir("/tmp/g4zp-test-default"),
							),
						),
						Effect.succeed(NO_OPENCODE_HEALTH),
					),
				});

				yield* reactor.drain();

				expect(sendTurn).toHaveBeenCalledOnce();
				expect(sendTurn.mock.calls[0]?.[0]).toMatchObject({
					instanceId: "work-claude",
					nativeThread: {
						configDir: configuredClaudeConfigDir("/accounts/work"),
						resumeSessionId: "legacy-work-sdk-session",
						firstSequence: 2,
						deliveredThrough: 4,
					},
				});
			}).pipe(
				Effect.provide(
					Layer.provideMerge(
						makeTestProviderRuntimeIngestionLive(),
						makePersistenceEffectLayer(":memory:", "test-project"),
					),
				),
			),
	);

	it.effect("hands provider output to provider runtime ingestion", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const runtimeEvent = decodeProviderRuntimeEvent({
				eventId: "runtime-text-1",
				type: "text.delta",
				providerId: "claude",
				sessionId: "session-1",
				turnId: "turn-1",
				providerRefs: {},
				rawSource: { kind: "test.provider-runtime" },
				createdAt: 1000,
				data: {
					messageId: "message-1",
					partId: "text-1",
					text: "streamed",
				},
			});
			const ingest = vi.fn((_event: ProviderRuntimeEvent) => Effect.succeed(1));
			const sendTurn = vi.fn(
				(
					input: ResolvedSendTurnInput,
				): Effect.Effect<TurnResult, ProviderInstanceFailure> =>
					input.eventSink.push(runtimeEvent).pipe(
						Effect.as(completedTurn),
						Effect.mapError(
							(cause) =>
								new ProviderInstanceFailure({
									providerId: "claude",
									operation: "sendTurn",
									cause,
								}),
						),
					),
			);
			yield* seedSendTurnOutbox(sql);
			const reactor = yield* makeReactor({
				registry: new ProviderRegistry([makeProvider(sendTurn)]),
				observe: ingest,
			});

			yield* reactor.drain();

			expect(ingest).toHaveBeenCalledWith(runtimeEvent);
		}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"streams provider output through ingestion, not the interaction sink",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const runtimeEvent = decodeProviderRuntimeEvent({
					eventId: "runtime-text-2",
					type: "text.delta",
					providerId: "claude",
					sessionId: "session-1",
					turnId: "turn-1",
					providerRefs: {},
					rawSource: { kind: "test.provider-runtime" },
					createdAt: 1000,
					data: { messageId: "message-1", partId: "text-1", text: "streamed" },
				});
				const interactions = {
					push: vi.fn(() => Effect.void),
					requestPermission: vi.fn(() =>
						Effect.succeed<PermissionResponse>({ decision: "once" }),
					),
					requestQuestion: vi.fn(() => Effect.succeed({})),
					resolvePermission: vi.fn(() => Effect.void),
					resolveQuestion: vi.fn(() => Effect.void),
				} satisfies EventSink;
				const sendTurn = vi.fn(
					(
						input: ResolvedSendTurnInput,
					): Effect.Effect<TurnResult, ProviderInstanceFailure> =>
						input.eventSink.push(runtimeEvent).pipe(
							Effect.as(completedTurn),
							Effect.mapError(
								(cause) =>
									new ProviderInstanceFailure({
										providerId: "claude",
										operation: "sendTurn",
										cause,
									}),
							),
						),
				);
				const ingest = vi.fn((_event: ProviderRuntimeEvent) =>
					Effect.succeed(1),
				);
				yield* seedSendTurnOutbox(sql);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
					observe: ingest,
				});

				yield* reactor.runCommand("cmd-1", interactions);

				expect(ingest).toHaveBeenCalledWith(runtimeEvent);
				expect(interactions.push).not.toHaveBeenCalled();
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"uses the current project sink when a foreground interaction arrives",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				const sink = () => ({
					push: vi.fn(() => Effect.void),
					requestPermission: vi.fn(() =>
						Effect.succeed<PermissionResponse>({ decision: "once" }),
					),
					requestQuestion: vi.fn(() => Effect.succeed({})),
					resolvePermission: vi.fn(() => Effect.void),
					resolveQuestion: vi.fn(() => Effect.void),
				});
				const original = sink();
				const replacement = sink();
				let current = original;
				const entered = yield* Deferred.make<void>();
				const release = yield* Deferred.make<void>();
				const request = {
					requestId: "approval-after-replacement",
					sessionId: "session-1",
					turnId: "turn-1",
					providerItemId: "tool-1",
					toolName: "Bash",
					toolInput: { command: "pwd" },
				};
				const reactor = yield* makeReactor({
					makeInteractions: () => Effect.sync(() => current),
					registry: new ProviderRegistry([
						makeProvider((input) =>
							Effect.gen(function* () {
								yield* Deferred.succeed(entered, undefined);
								yield* Deferred.await(release);
								yield* input.eventSink.requestPermission(request);
								return completedTurn;
							}).pipe(
								Effect.mapError(
									(cause) =>
										new ProviderInstanceFailure({
											providerId: "claude",
											operation: "sendTurn",
											cause,
										}),
								),
							),
						),
					]),
				});
				const worker = yield* Effect.forkChild(
					reactor.runCommand("cmd-1", original),
				);
				yield* Deferred.await(entered);
				current = replacement;
				yield* Deferred.succeed(release, undefined);
				yield* Fiber.join(worker);
				expect(replacement.requestPermission).toHaveBeenCalledExactlyOnceWith(
					request,
				);
				expect(original.requestPermission).not.toHaveBeenCalled();
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	// A direct waiter must not bypass backoff, and a failed claim must escape
	// the drain so its scheduler can log and delay instead of hot-looping.
	it.effect("does not let runCommand claim a retry before its deadline", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* seedSendTurnOutbox(sql);
			yield* sql`UPDATE provider_command_outbox SET recorded_status = 'retryable_failed',
				attempt_count = 1, settled_transmission = 1, next_attempt_at = 1000`;
			const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
				Effect.succeed(completedTurn),
			);
			const reactor = yield* makeReactor({
				registry: new ProviderRegistry([makeProvider(sendTurn)]),
				outcomePollTimeout: 0,
			});
			const result = yield* Effect.result(reactor.runCommand("cmd-1"));
			expect(result._tag).toBe("Failure");
			expect(sendTurn).not.toHaveBeenCalled();
			expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
				status: "retryable_failed",
				attempt_count: 1,
				next_attempt_at: 1000,
			});
		}).pipe(Effect.provide(reactorTestLayer)),
	);

	// Intake belongs to the provider: several foreground steer calls can be
	// pending together before any of them acknowledges delivery.
	it.live(
		"dispatches back-to-back foreground steers before the provider accepts either",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				for (const [commandId, requestSequence] of [
					["old", 10],
					["first-steer", 20],
					["second-steer", 30],
				] as const)
					yield* seedSendTurnOutbox(sql, { commandId, requestSequence });
				yield* sql`UPDATE provider_command_outbox SET payload_json = json_set(payload_json, '$.inputId', command_id)`;
				yield* sql`UPDATE provider_command_outbox SET recorded_status = 'running' WHERE command_id = 'old'`;
				const release = yield* Deferred.make<void>();
				const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
					Deferred.await(release).pipe(Effect.as(completedTurn)),
				);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
					outcomePollInterval: "1 millis",
					outcomePollTimeout: "1 second",
				});
				const calls = yield* Effect.forEach(
					["first-steer", "second-steer"],
					(commandId) =>
						Effect.forkChild(
							Effect.result(
								reactor.withLiveCommand(
									commandId,
									reactor.runCommand(commandId),
								),
							),
						),
				);
				yield* Effect.promise(() =>
					vi.waitFor(() => expect(sendTurn).toHaveBeenCalledTimes(2)),
				);
				expect(sendTurn).toHaveBeenCalledTimes(2);
				expect(sendTurn.mock.calls.map(([input]) => input.inputId)).toEqual([
					"first-steer",
					"second-steer",
				]);
				expect(
					yield* sql`SELECT status, attempt_count FROM provider_command_outbox ORDER BY request_sequence`,
				).toEqual([
					{ status: "running", attempt_count: 0 },
					{ status: "running", attempt_count: 1 },
					{ status: "running", attempt_count: 1 },
				]);
				yield* Deferred.succeed(release, undefined);
				for (const call of calls)
					expect((yield* Fiber.join(call))._tag).toBe("Success");
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"keeps the background drain out of a live caller's pending command",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				const held = yield* Deferred.make<void>();
				const release = yield* Deferred.make<void>();
				const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
					Effect.succeed(completedTurn),
				);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
				});
				const owner = yield* Effect.forkChild(
					reactor.withLiveCommand(
						"cmd-1",
						Deferred.succeed(held, undefined).pipe(
							Effect.andThen(Deferred.await(release)),
						),
					),
				);
				yield* Deferred.await(held);
				expect(yield* reactor.runOnce()).toBe(0);
				expect(sendTurn).not.toHaveBeenCalled();
				expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
					status: "pending",
					attempt_count: 0,
				});
				yield* Deferred.succeed(release, undefined);
				yield* Fiber.join(owner);
				expect(yield* reactor.runOnce()).toBe(1);
				expect(sendTurn).toHaveBeenCalledTimes(1);
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect("surfaces a store failure while claiming an outbox row", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* seedSendTurnOutbox(sql);
			yield* sql.unsafe(`CREATE TRIGGER fail_claim BEFORE UPDATE OF attempt_count
				ON provider_command_outbox
				BEGIN SELECT RAISE(FAIL, 'claim failed'); END`);
			const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
				Effect.succeed(completedTurn),
			);
			const reactor = yield* makeReactor({
				registry: new ProviderRegistry([makeProvider(sendTurn)]),
			});
			const result = yield* Effect.result(reactor.runOnce());
			expect(result).toMatchObject({
				_tag: "Failure",
				failure: {
					_tag: "ProviderCommandStoreFailure",
					operation: "markRunning",
				},
			});
			expect(sendTurn).not.toHaveBeenCalled();
		}).pipe(Effect.provide(reactorTestLayer)),
	);

	// A retry must not reuse the ended reservation, lose busy, keep the turn on
	// its first owner, or let a duplicate first end settle the second attempt.
	for (const providerId of ["cursor", "claude"]) {
		it.effect(
			`keeps the second ${providerId} attempt owned until its own end`,
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const firstEnded = yield* Deferred.make<void>();
					const rejectFirst = yield* Deferred.make<void>();
					const started = yield* Deferred.make<void>();
					const finish = yield* Deferred.make<void>();
					const runs: string[] = [];
					const provider = makeProvider(
						(input) =>
							Effect.gen(function* () {
								const runId = input.runId;
								if (!runId) return yield* Effect.die("Missing attempt run id");
								runs.push(runId);
								const emit = (
									type: ProviderRuntimeEvent["type"],
									data: Record<string, unknown>,
								) =>
									input.eventSink.push(
										decodeProviderRuntimeEvent({
											eventId: `${runId}:${type}`,
											type,
											providerId,
											sessionId: input.sessionId,
											runId,
											providerRefs: {},
											rawSource: { kind: "test.provider" },
											createdAt: 10,
											data,
										}),
									);
								yield* emit("message.created", {
									messageId: "legacy-user-1",
									inputId: input.inputId,
									role: "user",
									text: input.prompt,
								});
								yield* emit("run.started", {
									inputId: input.inputId,
									requestedRunId: runId,
								});
								if (runs.length === 1) {
									yield* emit("turn.error", {
										messageId: "",
										error: "rate limit",
										code: "rate_limit",
										retryable: true,
									});
									yield* Deferred.succeed(firstEnded, undefined);
									yield* Deferred.await(rejectFirst);
									return yield* Effect.fail(
										new ProviderInstanceFailure({
											providerId,
											operation: "sendTurn",
											cause: { code: "rate_limit", retryable: true },
										}),
									);
								}
								yield* Deferred.succeed(started, undefined);
								yield* Deferred.await(finish);
								return completedTurn;
							}).pipe(
								Effect.mapError((cause) =>
									cause instanceof ProviderInstanceFailure
										? cause
										: new ProviderInstanceFailure({
												providerId,
												operation: "sendTurn",
												cause,
											}),
								),
							),
						providerId,
					);
					yield* seedSendTurnOutbox(sql, { providerId });
					const reactor = yield* makeReactor({
						registry: new ProviderRegistry([provider]),
					});
					const firstDrain = yield* Effect.forkChild(reactor.runOnce());
					yield* Deferred.await(firstEnded);
					expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
						status: "retryable_failed",
						attempt_count: 1,
					});
					yield* TestClock.adjust("2 seconds");
					const otherExecutor = yield* makeReactor({
						registry: new ProviderRegistry([provider]),
					});
					const retry = yield* Effect.forkChild(otherExecutor.drain());
					yield* Effect.promise(() =>
						vi.waitFor(() => expect(runs).toHaveLength(2)),
					);
					expect(runs[1]).not.toBe(runs[0]);
					yield* Deferred.await(started);
					expect(
						yield* sql`SELECT status, error_code FROM command_receipts WHERE command_id = 'cmd-1'`,
					).toEqual([{ status: "side_effect_requested", error_code: null }]);
					expect(
						yield* sql`SELECT run_id FROM provider_command_outbox WHERE request_sequence = 10`,
					).toEqual([{ run_id: runs[1] }]);
					expect(
						yield* sql`SELECT status FROM provider_runs WHERE id = ${runs[0]}`,
					).toEqual([{ status: "error" }]);
					expect(
						yield* sql`SELECT state, run_id FROM turns WHERE user_message_id = 'legacy-user-1'`,
					).toEqual([{ state: "running", run_id: runs[1] }]);
					expect(
						yield* sql`SELECT status FROM provider_runs WHERE id = ${runs[1]}`,
					).toEqual([{ status: "running" }]);
					yield* (yield* ProviderRuntimeIngestionTag).ingest(
						decodeProviderRuntimeEvent({
							eventId: "late-first-end",
							type: "turn.completed",
							providerId,
							sessionId: "session-1",
							runId: runs[0],
							providerRefs: {},
							rawSource: { kind: "test.provider" },
							createdAt: 20,
							data: { messageId: "" },
						}),
					);
					expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
						status: "running",
						attempt_count: 2,
					});
					yield* Deferred.succeed(rejectFirst, undefined);
					yield* Fiber.join(firstDrain);
					expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
						status: "running",
						attempt_count: 2,
					});
					yield* Deferred.succeed(finish, undefined);
					yield* Fiber.join(retry);
					expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
						status: "completed",
						attempt_count: 2,
					});
					expect(
						yield* sql`SELECT state, run_id FROM turns WHERE user_message_id = 'legacy-user-1'`,
					).toEqual([{ state: "completed", run_id: runs[1] }]);
					retryCases.push({
						case: `${providerId}-two-attempts`,
						outcome: "passed",
					});
					mkdirSync("test-results", { recursive: true });
					writeFileSync(
						"test-results/82tn24-stage2-retries.json",
						`${JSON.stringify({ cases: retryCases }, null, 2)}\n`,
					);
				}).pipe(Effect.provide(reactorTestLayer)),
		);
	}

	it.effect(
		"cancels a legacy interrupt without a captured process instead of replaying it",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				yield* sql`UPDATE provider_command_outbox SET effect_type = 'interrupt_turn'`;
				const provider = makeProvider(() => Effect.succeed(completedTurn));
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([
						{
							...provider,
							interruptTurnEffect: () =>
								Effect.fail(
									new ProviderInstanceFailure({
										providerId: "claude",
										operation: "interruptTurn",
										cause: { code: "rate_limit", retryable: true },
									}),
								),
						},
					]),
					retryBackoff: (attempt) => Duration.millis(100 * 2 ** (attempt - 1)),
				});
				yield* reactor.drain();
				expect(yield* readOutboxRetryState(sql, 10)).toEqual({
					status: "cancelled",
					attempt_count: 1,
					error_code: "provider_process_gone",
					next_attempt_at: null,
				});
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect("backs off retryable provider failures without hot looping", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			let providerCalls = 0;
			const sendTurn = vi.fn(
				(
					_input: ResolvedSendTurnInput,
				): Effect.Effect<TurnResult, ProviderInstanceFailure> =>
					Effect.suspend(() => {
						providerCalls += 1;
						if (providerCalls === 5) return Effect.succeed(completedTurn);
						return Effect.fail(
							new ProviderInstanceFailure({
								providerId: "claude",
								operation: "sendTurn",
								cause: { code: "rate_limit", retryable: true },
							}),
						);
					}),
			);
			yield* seedSendTurnOutbox(sql);
			const reactor = yield* makeReactor({
				registry: new ProviderRegistry([makeProvider(sendTurn)]),
				retryBackoff: (failureCount) =>
					Duration.millis(Math.min(100 * 2 ** (failureCount - 1), 400)),
			});

			yield* reactor.drain();
			yield* reactor.drain();

			expect(sendTurn).toHaveBeenCalledTimes(1);
			expect(yield* readOutboxRetryState(sql, 10)).toEqual({
				status: "retryable_failed",
				attempt_count: 1,
				error_code: "rate_limit",
				next_attempt_at: 100,
			});

			yield* TestClock.adjust("99 millis");
			yield* reactor.drain();
			expect(sendTurn).toHaveBeenCalledTimes(1);

			yield* TestClock.adjust("1 millis");
			yield* reactor.drain();
			expect(sendTurn).toHaveBeenCalledTimes(2);
			expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
				attempt_count: 2,
				next_attempt_at: 300,
			});

			yield* TestClock.adjust("200 millis");
			yield* reactor.drain();
			expect(sendTurn).toHaveBeenCalledTimes(3);
			expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
				attempt_count: 3,
				next_attempt_at: 700,
			});

			yield* TestClock.adjust("400 millis");
			yield* reactor.drain();
			expect(sendTurn).toHaveBeenCalledTimes(4);
			expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
				attempt_count: 4,
				next_attempt_at: 1100,
			});

			yield* TestClock.adjust("400 millis");
			yield* reactor.drain();
			expect(sendTurn).toHaveBeenCalledTimes(5);
			expect(yield* readOutboxRetryState(sql, 10)).toMatchObject({
				status: "completed",
				attempt_count: 5,
			});

			yield* seedSendTurnOutbox(sql, {
				commandId: "cmd-2",
				requestSequence: 20,
			});
			yield* reactor.drain();

			expect(sendTurn).toHaveBeenCalledTimes(6);
			expect(yield* readOutboxRetryState(sql, 20)).toMatchObject({
				status: "retryable_failed",
				attempt_count: 1,
				next_attempt_at: 1200,
			});
		}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"does not run the provider when the exclusive markRunning claim is lost (finding #1)",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
					Effect.succeed(completedTurn),
				);
				yield* seedSendTurnOutbox(sql);
				// Simulate a concurrent executor that already claimed the row and
				// completed the command between this fiber's SELECT and markRunning.
				yield* sql.unsafe(
					"UPDATE provider_command_outbox SET recorded_status = 'running' WHERE request_sequence = ?",
					[10],
				);
				yield* sql.unsafe(
					"UPDATE command_receipts SET status = 'side_effect_completed' WHERE command_id = ?",
					["cmd-1"],
				);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
				});

				// The row this fiber selected while it was still pending.
				const row = {
					request_sequence: 10,
					command_id: "cmd-1",
					project_key: "test-project",
					session_id: "session-1",
					provider_id: "claude",
					effect_type: "send_turn",
					payload_json: JSON.stringify({
						sessionId: "session-1",
						turnId: "turn-1",
						prompt: "hello",
						history: [],
						providerState: {},
						workspaceRoot: "/repo",
						extraFolders: [],
						configDir: configuredClaudeConfigDir("/tmp/g4zp-test-claude"),
						folderSource: "account",
					}),
					attempt_count: 0,
				};
				const result = yield* (
					reactor as unknown as {
						executeRow(r: typeof row): Effect.Effect<TurnResult, unknown>;
					}
				).executeRow(row);

				expect(sendTurn).not.toHaveBeenCalled();
				expect(result.status).toBe("completed");
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"claim loser blocks while the winner runs, then resolves with the winner's completed outcome",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				yield* sql.unsafe(
					"UPDATE provider_command_outbox SET recorded_status = 'running' WHERE request_sequence = ?",
					[10],
				);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry(),
					outcomePollInterval: "100 millis",
					outcomePollTimeout: "500 millis",
				});

				const loser = yield* Effect.forkChild(reactor.runCommand("cmd-1"));
				yield* Effect.yieldNow;
				expect(
					Option.isNone(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(loser.pollUnsafe()),
						),
					),
				).toBe(true);

				yield* TestClock.adjust("100 millis");
				expect(
					Option.isNone(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(loser.pollUnsafe()),
						),
					),
				).toBe(true);

				yield* sql.unsafe(
					"UPDATE command_receipts SET status = 'side_effect_completed' WHERE command_id = ?",
					["cmd-1"],
				);
				yield* TestClock.adjust("100 millis");

				const result = yield* Fiber.join(loser);
				expect(result).toEqual({
					status: "completed",
					cost: 0,
					tokens: { input: 0, output: 0 },
					durationMs: 0,
					providerStateUpdates: [],
				});
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"claim loser acknowledges the winner's failed durable outcome",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry(),
					outcomePollInterval: "100 millis",
					outcomePollTimeout: "100 millis",
				});
				const terminalOutboxStates = ["failed", "retryable_failed"] as const;

				for (const [index, outboxStatus] of terminalOutboxStates.entries()) {
					const commandId = `cmd-${index + 1}`;
					const requestSequence = (index + 1) * 10;
					const errorCode = `winner_${outboxStatus}`;
					yield* seedSendTurnOutbox(sql, { commandId, requestSequence });
					yield* sql.unsafe(
						"UPDATE provider_command_outbox SET recorded_status = 'running' WHERE request_sequence = ?",
						[requestSequence],
					);

					const loser = yield* Effect.forkChild(reactor.runCommand(commandId));
					yield* Effect.yieldNow;
					expect(
						Option.isNone(
							yield* Effect.sync(() =>
								Option.fromUndefinedOr(loser.pollUnsafe()),
							),
						),
					).toBe(true);

					yield* sql.withTransaction(
						Effect.all([
							sql.unsafe(
								"UPDATE provider_command_outbox SET recorded_status = ?, error_code = ? WHERE request_sequence = ?",
								[outboxStatus, errorCode, requestSequence],
							),
							sql.unsafe(
								"UPDATE command_receipts SET status = 'side_effect_failed', error_code = ? WHERE command_id = ?",
								[errorCode, commandId],
							),
						]),
					);
					yield* TestClock.adjust("100 millis");

					expect(yield* Fiber.join(loser)).toMatchObject({
						status: "error",
						error: { code: errorCode },
					});
				}
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"claim loser fails with ProviderCommandNotExecutable when the poll cap expires",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				yield* sql.unsafe(
					"UPDATE provider_command_outbox SET recorded_status = 'running' WHERE request_sequence = ?",
					[10],
				);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry(),
					outcomePollInterval: "100 millis",
					outcomePollTimeout: "250 millis",
				});
				const missingReceiptError = yield* Effect.flip(
					reactor.runCommand("missing-command"),
				);
				expect(missingReceiptError).toMatchObject({
					_tag: "ProviderCommandNotExecutable",
					commandId: "missing-command",
					errorCode: null,
				});

				const loser = yield* Effect.forkChild(reactor.runCommand("cmd-1"));
				yield* Effect.yieldNow;
				yield* TestClock.adjust("200 millis");
				expect(
					Option.isNone(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(loser.pollUnsafe()),
						),
					),
				).toBe(true);

				yield* TestClock.adjust("100 millis");
				const error = yield* Effect.flip(Fiber.join(loser));
				expect(error).toMatchObject({
					_tag: "ProviderCommandNotExecutable",
					commandId: "cmd-1",
					errorCode: null,
				});
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"clamps a zero outcome poll interval so poll cap expiry remains bounded",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql);
				yield* sql.unsafe(
					"UPDATE provider_command_outbox SET recorded_status = 'running' WHERE request_sequence = ?",
					[10],
				);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry(),
					outcomePollInterval: 0,
					outcomePollTimeout: "100 millis",
				});

				const loser = yield* Effect.forkChild(reactor.runCommand("cmd-1"));
				yield* Effect.yieldNow;
				expect(
					Option.isNone(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(loser.pollUnsafe()),
						),
					),
				).toBe(true);

				yield* TestClock.adjust("100 millis");
				const error = yield* Effect.flip(Fiber.join(loser));
				expect(error).toMatchObject({
					_tag: "ProviderCommandNotExecutable",
					commandId: "cmd-1",
					errorCode: null,
				});
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"two executors racing one row: the loser awaits the winner rather than throwing",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const winnerStarted = yield* Deferred.make<void>();
				const releaseWinner = yield* Deferred.make<void>();
				const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
					Effect.gen(function* () {
						yield* Deferred.succeed(winnerStarted, undefined);
						yield* Deferred.await(releaseWinner);
						return completedTurn;
					}),
				);
				yield* seedSendTurnOutbox(sql);
				const registry = new ProviderRegistry([makeProvider(sendTurn)]);
				const winnerReactor = yield* makeReactor({
					registry,
					outcomePollInterval: "100 millis",
					outcomePollTimeout: "500 millis",
				});
				const loserReactor = yield* makeReactor({
					registry,
					outcomePollInterval: "100 millis",
					outcomePollTimeout: "500 millis",
				});

				const winner = yield* Effect.forkChild(
					winnerReactor.runCommand("cmd-1"),
				);
				yield* Deferred.await(winnerStarted);
				const loser = yield* Effect.forkChild(loserReactor.runCommand("cmd-1"));
				yield* Effect.yieldNow;

				expect(
					Option.isNone(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(loser.pollUnsafe()),
						),
					),
				).toBe(true);
				yield* Deferred.succeed(releaseWinner, undefined);
				expect((yield* Fiber.join(winner)).status).toBe("completed");
				expect(
					Option.isNone(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(loser.pollUnsafe()),
						),
					),
				).toBe(true);

				yield* TestClock.adjust("100 millis");
				expect((yield* Fiber.join(loser)).status).toBe("completed");
				expect(sendTurn).toHaveBeenCalledTimes(1);
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	// Terminal append, run projection, and receipt writes can each fail. A failed
	// transaction must retain the running claim for recovery, with no half-ended run.
	for (const failureAt of [
		"terminal",
		"projection",
		"receipt",
		"none",
	] as const) {
		it.effect(`settles a failed run atomically when ${failureAt} fails`, () =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql, { runId: "reserved-run" });
				yield* sql`INSERT OR IGNORE INTO sessions (id, project_id, provider, created_at, updated_at)
					VALUES ('session-1', 'test-project', 'claude', 1, 1)`;
				yield* sql`UPDATE provider_command_outbox SET payload_json = json_set(payload_json, '$.runId', 'reserved-run')`;

				if (failureAt === "terminal")
					yield* sql`CREATE TRIGGER fail_terminal BEFORE INSERT ON events
						WHEN NEW.type = 'turn.error' BEGIN SELECT RAISE(ABORT, 'terminal failed'); END`;
				if (failureAt === "projection")
					yield* sql`CREATE TRIGGER fail_projection BEFORE UPDATE OF status ON provider_runs
						WHEN NEW.status = 'error' BEGIN SELECT RAISE(ABORT, 'projection failed'); END`;
				if (failureAt === "receipt")
					yield* sql`CREATE TRIGGER fail_receipt BEFORE UPDATE OF status ON command_receipts
						WHEN NEW.status = 'side_effect_failed' BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`;
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry(),
				});
				const result = yield* Effect.result(reactor.runOnce());
				const committed = failureAt === "none";
				expect(result._tag).toBe(committed ? "Success" : "Failure");
				expect(yield* sql`SELECT status FROM provider_command_outbox`).toEqual([
					{ status: committed ? "failed" : "running" },
				]);
				expect(yield* sql`SELECT status FROM command_receipts`).toEqual([
					{
						status: committed ? "side_effect_failed" : "side_effect_requested",
					},
				]);
				expect(yield* sql`SELECT status FROM provider_runs`).toEqual([
					{ status: committed ? "error" : "pending" },
				]);
				expect(
					yield* sql`SELECT json_extract(metadata, '$.runId') AS run_id FROM events WHERE type = 'turn.error'`,
				).toEqual(committed ? [{ run_id: "reserved-run" }] : []);
			}).pipe(
				Effect.provide(
					Layer.provideMerge(
						makeTestProviderRuntimeIngestionLive(),
						makePersistenceEffectLayer(":memory:", "test-project"),
					),
				),
			),
		);
	}

	it.effect(
		"marks provider lookup failures instead of leaving outbox rows running",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql, { runId: "reserved-run" });

				const reactor = yield* makeReactor({
					registry: new ProviderRegistry(),
				});

				yield* reactor.runOnce();

				expect(
					(yield* sql.unsafe<{
						status: string;
						attempt_count: number;
						error_code: string | null;
					}>(
						`SELECT status, attempt_count, error_code
				 FROM provider_command_outbox WHERE request_sequence = ?`,
						[10],
					))[0],
				).toEqual({
					status: "failed",
					attempt_count: 1,
					error_code: "provider_not_registered",
				});
				expect(
					yield* sql`SELECT type, session_id,
					json_extract(metadata, '$.runId') AS run_id,
					json_extract(data, '$.code') AS code FROM events WHERE type = 'turn.error'`,
				).toEqual([
					{
						type: "turn.error",
						session_id: "session-1",
						run_id: "reserved-run",
						code: "provider_not_registered",
					},
				]);
				expect(
					yield* sql`SELECT status FROM provider_runs WHERE id = 'reserved-run'`,
				).toEqual([{ status: "error" }]);
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"settles malformed outbox payloads through the owned failure receipt",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
					Effect.succeed(completedTurn),
				);
				yield* seedSendTurnOutbox(sql, { payloadJson: "{not json" });
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
				});

				expect(yield* reactor.runCommand("cmd-1")).toMatchObject({
					status: "error",
					error: { code: "provider_command_payload_parse_failed" },
				});

				expect(sendTurn).not.toHaveBeenCalled();
				expect(
					(yield* sql.unsafe<{ status: string; error_code: string | null }>(
						`SELECT status, error_code
				 FROM provider_command_outbox WHERE request_sequence = ?`,
						[10],
					))[0],
				).toEqual({
					status: "failed",
					error_code: "provider_command_payload_parse_failed",
				});
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"marks structurally invalid outbox payloads as typed failures",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const sendTurn = vi.fn((_input: ResolvedSendTurnInput) =>
					Effect.succeed(completedTurn),
				);
				yield* seedSendTurnOutbox(sql, {
					payloadJson: JSON.stringify({ sessionId: "session-1" }),
				});
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
				});

				yield* reactor.runOnce();

				expect(sendTurn).not.toHaveBeenCalled();
				expect(
					(yield* sql.unsafe<{ status: string; error_code: string | null }>(
						`SELECT status, error_code
				 FROM provider_command_outbox WHERE request_sequence = ?`,
						[10],
					))[0],
				).toEqual({
					status: "failed",
					error_code: "provider_command_payload_parse_failed",
				});
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	it.effect(
		"returns typed unsupported interaction failures from the reactor event sink",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const sendTurn = vi.fn((input: ResolvedSendTurnInput) =>
					input.eventSink
						.requestPermission({
							requestId: "req-1",
							toolName: "Bash",
							toolInput: { command: "whoami" },
							sessionId: "session-1",
							turnId: "turn-1",
							providerItemId: "tool-1",
						})
						.pipe(
							Effect.as(completedTurn),
							Effect.mapError(
								(cause) =>
									new ProviderInstanceFailure({
										providerId: "claude",
										operation: "sendTurn",
										cause,
									}),
							),
						),
				);
				yield* seedSendTurnOutbox(sql);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([makeProvider(sendTurn)]),
				});

				yield* reactor.runOnce();

				expect(
					(yield* sql.unsafe<{ status: string; error_code: string | null }>(
						`SELECT status, error_code
				 FROM provider_command_outbox WHERE request_sequence = ?`,
						[10],
					))[0],
				).toEqual({
					status: "failed",
					error_code: "provider_side_effect_interaction_unsupported",
				});
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	// Run Ledger 32.3 (CONTRACT.md 2.1 row 216, 3.12): D59 removed the ledger's kill, so main's
	// end_session is the one destruction, and it keeps its session lane. How it could fail: the send
	// claims while the kill row is pending, or while it runs, or never once it settles.
	it.effect(
		"claims a send issued after an end_session only once that row settles",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* seedSendTurnOutbox(sql, { requestSequence: 11 });
				yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id, project_key,
					session_id, provider_id, effect_type, payload_json, provider_process_id, recorded_status,
					attempt_count, requested_at, updated_at)
					VALUES (10, 'kill', 'test-project', 'session-1', 'claude', 'end_session',
						${JSON.stringify({ type: "end_session", sessionId: "session-1", providerProcessId: "p1" })},
						'p1', 'pending', 0, 1000, 1000)`;
				const killing = yield* Deferred.make<void>();
				const killed = yield* Deferred.make<void>();
				const sendTurn = vi.fn(() => Effect.succeed(completedTurn));
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([
						{
							...makeProvider(sendTurn),
							endSessionEffect: () =>
								Deferred.succeed(killing, undefined).pipe(
									Effect.andThen(Deferred.await(killed)),
								),
						},
					]),
				});
				const outbox = sql<{
					command_id: string;
					status: string;
				}>`SELECT command_id, status FROM provider_command_outbox ORDER BY request_sequence`;
				const kill = yield* Effect.forkChild(reactor.runOnce());
				yield* Deferred.await(killing);
				// The kill row runs: the send behind it in the session's lane is not a candidate.
				expect(yield* reactor.runOnce()).toBe(0);
				expect(sendTurn).not.toHaveBeenCalled();
				expect(yield* outbox).toEqual([
					{ command_id: "kill", status: "running" },
					{ command_id: "cmd-1", status: "pending" },
				]);
				yield* Deferred.succeed(killed, undefined);
				expect(yield* Fiber.join(kill)).toBe(1);
				expect((yield* outbox)[0]).toEqual({
					command_id: "kill",
					status: "completed",
				});
				// Settled, it holds nothing: the next drain claims the send.
				yield* reactor.runOnce();
				expect(sendTurn).toHaveBeenCalledOnce();
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	// 4.6 (CONTRACT.md 1555-1556 ref. 4.4, M3): a Stop's interrupt names its committed cohort's runs.
	// How it could fail: the reactor passes the Stop's input ids, which a run-bound instance matches
	// to no turn; it passes only the owners still covered; or it drops a legacy payload's turnIds.
	for (const stop of [true, false])
		it.effect(
			`interrupts ${stop ? "a Stop's committed runs" : "a legacy payload's turnIds"}`,
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id, project_key,
					session_id, provider_id, effect_type, payload_json, provider_process_id, recorded_status,
					attempt_count, requested_at, updated_at)
					VALUES (10, 'stop', 'test-project', 'session-1', 'claude', 'interrupt_turn',
						${JSON.stringify({
							type: "interrupt_turn",
							sessionId: "session-1",
							providerProcessId: "p1",
							turnIds: ["original-input"],
							...(stop
								? {
										stop: {
											deadlineAt: 5000,
											owners: [{ runId: "original-run" }],
											turnIds: ["original-input"],
											runnerBacked: true,
											retainedSteers: false,
										},
									}
								: {}),
						})},
						'p1', 'pending', 0, 1000, 1000)`;
					yield* sql`INSERT INTO provider_runs (id, session_id, status, requested_at)
						VALUES ('original-run', 'session-1', 'running', 1000)`;
					const interruptTurnEffect = vi.fn(
						(_sessionId: string, _runIds?: readonly string[]) => Effect.void,
					);
					const reactor = yield* makeReactor({
						registry: new ProviderRegistry([
							{
								...makeProvider(() => Effect.succeed(completedTurn)),
								interruptTurnEffect,
							},
						]),
					});
					yield* reactor.runOnce();
					const [call] = interruptTurnEffect.mock.calls;
					expect(call?.[1]).toEqual(
						stop ? ["original-run"] : ["original-input"],
					);
				}).pipe(Effect.provide(reactorTestLayer)),
		);

	// How it could fail: a stored control failure whose code the reactor's schema omits fails to
	// decode, so a later caller sees a store failure instead of the provider's own code.
	for (const code of [
		"model_parameters_unavailable",
		"codex_version_unsupported",
		"runner_detached",
	] as const)
		it.effect(
			`recalls a stored ${code} control failure with its own code`,
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id, project_key,
				session_id, provider_id, effect_type, payload_json, provider_process_id, recorded_status,
				attempt_count, requested_at, updated_at)
				VALUES (10, 'stop', 'test-project', 'session-1', 'claude', 'interrupt_turn',
					${JSON.stringify({
						type: "interrupt_turn",
						sessionId: "session-1",
						providerProcessId: "p1",
						turnIds: ["original-input"],
					})},
					'p1', 'pending', 0, 1000, 1000)`;
					yield* sql`INSERT INTO command_receipts (command_id, session_id, status, created_at,
				command_type, project_key, fingerprint_hash, fingerprint_version, side_effect_sequence, updated_at)
				VALUES ('stop', 'session-1', 'side_effect_requested', 1000, 'interrupt_turn',
					'test-project', 'sha256:abc', 1, 10, 1000)`;
					const reactor = yield* makeReactor({
						registry: new ProviderRegistry([
							{
								...makeProvider(() => Effect.succeed(completedTurn)),
								interruptTurnEffect: () =>
									Effect.fail(
										new ProviderInstanceFailure({
											providerId: "claude",
											operation: "interruptTurn",
											code,
											cause: new Error("no such effort"),
										}),
									),
							},
						]),
					});
					yield* reactor.runOnce();
					const failure = yield* Effect.flip(reactor.runCommand("stop"));
					expect(failure).toMatchObject({ code });
				}).pipe(Effect.provide(reactorTestLayer)),
		);

	// How it could fail (5dwwx.41): a control a dead boot claimed reads running with no restart
	// requeue, so nothing claims it again and it holds its session's lane; or this executor takes
	// its own live claim a second time.
	it.effect(
		"reclaims a control another executor's claim left unsettled, and holds its lane while its own claim runs",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				for (const [sequence, command, attempts, lease] of [
					[10, "stop", 1, "dead-executor"],
					[11, "next-stop", 0, null],
				] as const)
					yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id, project_key,
					session_id, provider_id, effect_type, payload_json, provider_process_id, recorded_status,
					attempt_count, settled_transmission, lease_owner, requested_at, updated_at)
					VALUES (${sequence}, ${command}, 'test-project', 'session-1', 'claude', 'interrupt_turn',
						${JSON.stringify({ type: "interrupt_turn", sessionId: "session-1", providerProcessId: "p1", turnIds: ["t"] })},
						'p1', 'pending', ${attempts}, 0, ${lease}, 1000, 1000)`;
				const entered = yield* Deferred.make<void>();
				const release = yield* Deferred.make<void>();
				const interruptTurnEffect = vi.fn(() =>
					Deferred.succeed(entered, undefined).pipe(
						Effect.andThen(Deferred.await(release)),
					),
				);
				const reactor = yield* makeReactor({
					registry: new ProviderRegistry([
						{
							...makeProvider(() => Effect.succeed(completedTurn)),
							interruptTurnEffect,
						},
					]),
				});
				const first = yield* Effect.forkChild(reactor.runOnce());
				yield* Deferred.await(entered);
				yield* reactor.runOnce();
				expect(interruptTurnEffect).toHaveBeenCalledOnce();
				expect(
					yield* sql`SELECT status, attempt_count FROM provider_command_outbox ORDER BY request_sequence`,
				).toEqual([
					{ status: "running", attempt_count: 2 },
					{ status: "pending", attempt_count: 0 },
				]);
				yield* Deferred.succeed(release, undefined);
				yield* Fiber.join(first);
				expect(
					yield* sql`SELECT status, attempt_count, settled_transmission FROM provider_command_outbox
						WHERE request_sequence = 10`,
				).toEqual([
					{ status: "completed", attempt_count: 2, settled_transmission: 2 },
				]);
			}).pipe(Effect.provide(reactorTestLayer)),
	);

	// How it could fail (5dwwx.39): the arm writes a control row's outcome as it folds it, and an
	// outcome for a deleted session is never appended, so its row stays running and every drain
	// past the attempt cap reselects it.
	it.effect("ends a deleted session's control row with its outcome", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id, project_key,
				session_id, provider_id, effect_type, payload_json, provider_process_id, recorded_status,
				attempt_count, requested_at, updated_at)
				VALUES (10, 'stop', 'test-project', 'deleted-session', 'claude', 'interrupt_turn',
					${JSON.stringify({ type: "interrupt_turn", sessionId: "deleted-session", providerProcessId: "p1" })},
					'p1', 'pending', 0, 1000, 1000)`;
			const reactor = yield* makeReactor({
				registry: new ProviderRegistry([
					makeProvider(() => Effect.succeed(completedTurn)),
				]),
			});
			yield* reactor.runOnce();
			expect(
				yield* sql`SELECT status, attempt_count, settled_transmission FROM provider_command_outbox`,
			).toEqual([
				{ status: "completed", attempt_count: 1, settled_transmission: 1 },
			]);
			expect(
				yield* sql`SELECT COUNT(*) AS n FROM events WHERE type = 'evidence.effect_outcome'`,
			).toEqual([{ n: 0 }]);
		}).pipe(Effect.provide(reactorTestLayer)),
	);
});

const reactorTestLayer = Layer.provideMerge(
	makeTestProviderRuntimeIngestionLive(),
	makePersistenceEffectLayer(":memory:", "test-project"),
);

function makeReactor({
	observe,
	...options
}: Omit<
	ProviderSideEffectReactorOptions,
	"projectId" | "sql" | "ingestion" | "write"
> & {
	readonly observe?: ProviderRuntimeIngestion["ingest"];
}) {
	return Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const actual = yield* ProviderRuntimeIngestionTag;
		return new ProviderSideEffectReactor({
			projectId: "test-project",
			sql,
			write: (yield* makeCommitAndSignal).write,
			...options,
			ingestion: {
				ingest: (event) =>
					(observe?.(event) ?? Effect.void).pipe(
						Effect.andThen(actual.ingest(event)),
					),
				ingestBatch: actual.ingestBatch,
			},
		});
	});
}

function seedSendTurnOutbox(
	sql: SqlClient.SqlClient,
	options: {
		readonly commandId?: string;
		readonly payloadJson?: string;
		readonly providerId?: string;
		readonly requestSequence?: number;
		readonly runId?: string;
	} = {},
) {
	const commandId = options.commandId ?? "cmd-1";
	const requestSequence = options.requestSequence ?? 10;
	const runId = options.runId ?? `run:${commandId}`;
	return Effect.all([
		sql`INSERT OR IGNORE INTO sessions (id, project_id, provider, created_at, updated_at)
			VALUES ('session-1', 'test-project', ${options.providerId ?? "claude"}, 1, 1)`,
		sql`INSERT INTO provider_runs (id, session_id, status, requested_at) VALUES (${runId}, 'session-1', 'pending', 1000)`,
		sql.unsafe(
			`INSERT INTO command_receipts (
			command_id, session_id, status, created_at, command_type, project_key,
			fingerprint_hash, fingerprint_version, side_effect_sequence, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				commandId,
				"session-1",
				"side_effect_requested",
				1000,
				"send_turn",
				"test-project",
				"sha256:abc",
				1,
				requestSequence,
				1000,
			],
		),
		sql.unsafe(
			`INSERT INTO provider_command_outbox (
			request_sequence, command_id, project_key, session_id, provider_id,
			effect_type, payload_json, run_id, recorded_status, attempt_count, requested_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
			[
				requestSequence,
				commandId,
				"test-project",
				"session-1",
				options.providerId ?? "claude",
				"send_turn",
				options.payloadJson === undefined
					? JSON.stringify({
							runId,
							sessionId: "session-1",
							turnId: "turn-1",
							userMessageId: "legacy-user-1",
							prompt: "hello",
							history: [],
							providerState: {},
							workspaceRoot: "/repo",
							extraFolders: [],
							configDir: configuredClaudeConfigDir("/tmp/g4zp-test-claude"),
							folderSource: "account",
						})
					: (() => {
							try {
								return JSON.stringify({
									...JSON.parse(options.payloadJson),
									runId,
								});
							} catch {
								return options.payloadJson;
							}
						})(),
				runId,
				1000,
				1000,
			],
		),
	]);
}

function readOutboxRetryState(
	sql: SqlClient.SqlClient,
	requestSequence: number,
) {
	return sql
		.unsafe<{
			status: string;
			attempt_count: number;
			error_code: string | null;
			next_attempt_at: number | null;
		}>(
			`SELECT status, attempt_count, error_code, next_attempt_at
		 FROM provider_command_outbox WHERE request_sequence = ?`,
			[requestSequence],
		)
		.pipe(Effect.map((rows) => rows[0]));
}
