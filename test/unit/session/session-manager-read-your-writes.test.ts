import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { expect, vi } from "vitest";
import { AccountIdSchema } from "../../../src/lib/contracts/provider-instance.js";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import { DaemonEventBusLive } from "../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import { OpenCodeInstancesTag } from "../../../src/lib/domain/daemon/Services/opencode-instances-service.js";
import {
	makeSessionActivity,
	SessionActivityTag,
} from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { SessionWorkspaceLive } from "../../../src/lib/domain/project-services/Layers/session-workspace-layer.js";
import { ProjectStatusSnapshotLive } from "../../../src/lib/domain/project-services/Services/project-status-snapshot.js";
import {
	ConfigTag,
	LoggerTag,
	OrchestrationEngineTag,
} from "../../../src/lib/domain/project-services/Services/services.js";
import {
	projectSessionManager,
	type SessionManagerService,
} from "../../../src/lib/domain/project-services/Services/session-manager-service.js";
import { makeSessionManagerStateLive } from "../../../src/lib/domain/project-services/Services/session-manager-state.js";
import { makeOverridesStateLive } from "../../../src/lib/domain/project-services/Services/session-overrides-state.js";
import { OpenCodeAPITag } from "../../../src/lib/domain/provider/Services/opencode-api-service.js";
import type { OpenCodeAPI } from "../../../src/lib/instance/opencode-api.js";
import type { SessionDetail } from "../../../src/lib/instance/sdk-types.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import {
	type ReadQueryEffect,
	ReadQueryEffectTag,
} from "../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { OrchestrationEngine } from "../../../src/lib/provider/orchestration-engine.js";
import { ProviderRegistry } from "../../../src/lib/provider/provider-registry.js";
import {
	makeMockAccountDirectory,
	makeMockConfig,
	makeMockLogger,
	makeMockOpenCodeAPI,
	makeOpenCodeInstancesStub,
	standaloneSessionManagerLive,
} from "../../helpers/mock-factories.js";

type OperationsOutsideReadModelParity = keyof Pick<
	SessionManagerService,
	| "initialize"
	| "getDefaultSessionId"
	| "getLastKnownSessionCount"
	| "listSessions"
	| "sessionExists"
	| "loadPreRenderedHistory"
	| "recordMessageActivity"
	| "addToParentMap"
	| "holdSession"
	| "getSessionParentMap"
	| "refreshSessionLineage"
	// Archive's read-model parity is covered by the real-daemon session-archive E2E.
	| "setSessionArchived"
	| "restoreSessionForSend"
	// Jev's RPC and DTO behavior is covered by session-jev-override E2E.
	| "setSessionJev"
	// The diff base's RPC, cross-client row and restart are covered by session-diff-base.
	| "setSessionDiffBase"
	// Retention parity and event reclamation are covered by auto-delete-archived-sweep.
	| "deleteArchivedSessions"
	// The settle sweep's read-model effects are covered by auto-settle-sweep.
	| "settleIdleSessions"
	// The archive sweep's are covered by the session-archive E2E.
	| "archiveIdleSessions"
>;

type ReadModelMutation = Exclude<
	keyof SessionManagerService,
	OperationsOutsideReadModelParity
>;

interface ParityContext {
	readonly api: OpenCodeAPI;
	readonly service: SessionManagerService;
	readonly readQuery: ReadQueryEffect;
	readonly seedSession: (
		sessionId: string,
		title: string,
		opts?: { parentId?: string; turnEnded?: boolean },
	) => Effect.Effect<void, unknown>;
}

interface ParityCase {
	readonly expectedFailure?: string;
	readonly run: (context: ParityContext) => Effect.Effect<void, unknown>;
}

const createdSession = (
	id: string,
	title: string,
	parentID?: string,
): SessionDetail => ({
	id,
	projectID: "project",
	directory: "/test/project",
	title,
	version: "1",
	time: { created: 1_000, updated: 1_000 },
	...(parentID === undefined ? {} : { parentID }),
});

const READ_MODEL_PARITY_CASES: Record<ReadModelMutation, ParityCase> = {
	establishOpenCodeSession: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				yield* seedSession("established-parent", "Parent");
				const session = createdSession(
					"ses-established",
					"Established through service",
					"established-parent",
				);

				yield* service.establishOpenCodeSession(
					session,
					AccountIdSchema.make("opencode"),
				);

				expect(yield* readQuery.getSession(session.id)).toEqual(
					expect.objectContaining({
						id: session.id,
						title: session.title,
						parent_id: "established-parent",
					}),
				);
			}),
	},
	createSession: {
		run: ({ api, service, readQuery }) =>
			Effect.gen(function* () {
				const created = createdSession(
					"ses-created",
					"Created through service",
				);
				vi.mocked(api.session.create).mockResolvedValueOnce(created);

				yield* service.createSession(created.title, {
					account: {
						driver: "opencode",
						usageEligible: false,
						id: AccountIdSchema.make("opencode"),
						name: "OpenCode",
					},
					pick: {
						harness: "opencode",
						model: { providerId: "openai", modelId: "gpt-4" },
						effort: "high",
						contextWindow: "",
					},
				});

				expect(yield* service.listSessions()).toEqual([
					expect.objectContaining({ id: created.id, title: created.title }),
				]);
				expect(yield* readQuery.getSession(created.id)).toMatchObject({
					model_id: "gpt-4",
					model_provider: "openai",
					variant: "high",
					context_window: "",
				});
			}),
	},
	deleteSession: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				const sessionId = "ses-deleted";
				yield* seedSession(sessionId, "Delete me");

				yield* service.deleteSession(sessionId);

				expect(yield* readQuery.getSession(sessionId)).toBeUndefined();
			}),
	},
	renameSession: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				const sessionId = "ses-renamed";
				yield* seedSession(sessionId, "Old title");

				yield* service.renameSession(sessionId, "New title");

				expect((yield* readQuery.getSession(sessionId))?.title).toBe(
					"New title",
				);
			}),
	},
	markSessionRead: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				const sessionId = "ses-read";
				yield* seedSession(sessionId, "Read me", { turnEnded: true });

				yield* service.markSessionRead(sessionId);

				const row = yield* readQuery.getSession(sessionId);
				expect(row?.unread).toBe(0);
			}),
	},
	markSessionUnread: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				const sessionId = "ses-unread";
				yield* seedSession(sessionId, "Unread me", { turnEnded: true });
				yield* service.markSessionRead(sessionId);

				yield* service.markSessionUnread(sessionId);

				const row = yield* readQuery.getSession(sessionId);
				expect(row?.unread).toBe(1);
			}),
	},
	markSessionSeen: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				const sessionId = "ses-seen";
				yield* seedSession(sessionId, "See me", { turnEnded: true });

				expect(yield* service.markSessionSeen(sessionId, 99)).toBe(true);

				const row = yield* readQuery.getSession(sessionId);
				expect(row?.unread).toBe(0);
				expect(row?.seen_version).toBe(row?.last_turn_end_version);
			}),
	},
	setSessionSettled: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				yield* seedSession("ses-settled", "Settle me");
				yield* service.setSessionSettled("ses-settled", { settled: true });
				expect(
					(yield* readQuery.getSession("ses-settled"))?.settled_at,
				).toEqual(expect.any(Number));
				yield* service.setSessionSettled("ses-settled", { settled: false });
				expect(
					(yield* readQuery.getSession("ses-settled"))?.settled_at,
				).toBeNull();
			}),
	},
	setSessionAutoSettleDisabled: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				yield* seedSession("ses-auto-settle", "Auto settle toggle");
				yield* service.setSessionAutoSettleDisabled("ses-auto-settle", true);
				expect(
					(yield* readQuery.getSession("ses-auto-settle"))
						?.auto_settle_disabled_at,
				).toEqual(expect.any(Number));
				yield* service.setSessionAutoSettleDisabled("ses-auto-settle", false);
				expect(
					(yield* readQuery.getSession("ses-auto-settle"))
						?.auto_settle_disabled_at,
				).toBeNull();
			}),
	},
	setSessionPinned: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				yield* seedSession("ses-pinned", "Pin me");
				yield* service.setSessionPinned("ses-pinned", true);
				expect((yield* readQuery.getSession("ses-pinned"))?.pinned_at).toEqual(
					expect.any(Number),
				);
				yield* service.setSessionPinned("ses-pinned", false);
				expect(
					(yield* readQuery.getSession("ses-pinned"))?.pinned_at,
				).toBeNull();
			}),
	},
	snoozeSession: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				yield* seedSession("ses-snoozed", "Snooze me");
				yield* service.snoozeSession("ses-snoozed", null);
				expect(
					(yield* readQuery.getSession("ses-snoozed"))?.snoozed_at,
				).toEqual(expect.any(Number));
			}),
	},
	unsnoozeSession: {
		run: ({ service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				yield* seedSession("ses-unsnoozed", "Wake me");
				yield* service.snoozeSession("ses-unsnoozed", null);
				yield* service.unsnoozeSession("ses-unsnoozed");
				expect(
					(yield* readQuery.getSession("ses-unsnoozed"))?.snoozed_at,
				).toBeNull();
			}),
	},
	setForkEntry: {
		run: ({ api, service, readQuery, seedSession }) =>
			Effect.gen(function* () {
				const parentId = "ses-parent";
				const forked = createdSession("ses-forked", "Forked session", parentId);
				const forkMessageId = "msg-fork-point";
				vi.mocked(api.session.fork).mockResolvedValueOnce(forked);
				yield* seedSession(parentId, "Parent session");
				yield* seedSession(forked.id, forked.title);

				const providerFork = yield* Effect.promise(() =>
					api.session.fork(parentId, { messageID: forkMessageId }),
				);
				yield* service.setForkEntry(providerFork.id, {
					parentID: parentId,
					forkMessageId,
					forkPointTimestamp: 900,
				});

				expect(yield* readQuery.getSession(forked.id)).toEqual(
					expect.objectContaining({
						parent_id: null,
						forked_from: parentId,
						fork_point_event: forkMessageId,
					}),
				);
			}),
	},
};

describe("SessionManager read-your-writes parity", () => {
	for (const [operation, parityCase] of Object.entries(
		READ_MODEL_PARITY_CASES,
	) as [ReadModelMutation, ParityCase][]) {
		const expectedFailureSuffix = parityCase.expectedFailure
			? ` (expected failure: ${parityCase.expectedFailure})`
			: "";
		it.effect(
			`${operation} is visible through the SQLite read path${expectedFailureSuffix}`,
			() => {
				const dir = mkdtempSync(join(tmpdir(), "conduit-session-parity-"));
				const api = makeMockOpenCodeAPI();
				const configLayer = Layer.succeed(ConfigTag)(
					makeMockConfig({ configDir: dir, projectDir: dir }),
				);
				const loggerLayer = Layer.succeed(LoggerTag)(makeMockLogger());
				const persistenceLayer = makePersistenceEffectLayer(
					join(dir, "events.db"),
					"test-project",
				);
				const layer = Layer.provideMerge(
					Layer.provideMerge(
						standaloneSessionManagerLive,
						SessionWorkspaceLive,
					),
					Layer.mergeAll(
						Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
						makeSessionManagerStateLive(),
						Layer.succeed(OpenCodeAPITag)(api),
						loggerLayer,
						configLayer,
						Layer.effect(SessionActivityTag, makeSessionActivity),
						ProjectStatusSnapshotLive,
						makeOverridesStateLive(),
						Layer.succeed(OpenCodeInstancesTag)(
							makeOpenCodeInstancesStub({ opencode: api }),
						),
						DaemonEventBusLive,
						persistenceLayer,
						Layer.succeed(OrchestrationEngineTag)(
							new OrchestrationEngine({ registry: new ProviderRegistry() }),
						),
					),
				);

				return Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const store = yield* EventStoreEffectTag;
					const projectionRunner = yield* ProjectionRunnerEffectTag;
					const readQuery = yield* ReadQueryEffectTag;
					const service = yield* projectSessionManager;
					yield* projectionRunner.markRecovered();

					const seedSession: ParityContext["seedSession"] = (
						sessionId,
						title,
						opts,
					) =>
						Effect.gen(function* () {
							const stored = yield* store.append(
								canonicalEvent(
									"session.created",
									sessionId,
									{
										sessionId,
										title,
										provider: "opencode",
										...(opts?.parentId === undefined
											? {}
											: { parentId: opts.parentId }),
									},
									{ provider: "opencode", createdAt: 1_000 },
								),
							);
							yield* projectionRunner
								.projectEvent(stored)
								.pipe(Effect.provideService(SqlClient.SqlClient, sql));
							if (opts?.turnEnded) {
								const runId = `${sessionId}-run`;
								const inputId = `${sessionId}-u`;
								for (const event of [
									canonicalEvent("run.requested", sessionId, {
										runId,
										inputId,
									}),
									canonicalEvent(
										"message.created",
										sessionId,
										{
											sessionId,
											messageId: inputId,
											inputId,
											role: "user",
										},
										{ metadata: { runId } },
									),
									canonicalEvent(
										"run.started",
										sessionId,
										{ inputId, requestedRunId: runId },
										{ metadata: { runId } },
									),
									canonicalEvent(
										"session.status",
										sessionId,
										{ sessionId, status: "idle" },
										{
											provider: "opencode",
											createdAt: 1_001,
											metadata: { runId },
										},
									),
								])
									yield* projectionRunner
										.projectEvent(yield* store.append(event))
										.pipe(Effect.provideService(SqlClient.SqlClient, sql));
							}
						});

					const context = { api, service, readQuery, seedSession };
					if (parityCase.expectedFailure === undefined) {
						yield* parityCase.run(context);
						return;
					}

					const outcome = yield* Effect.exit(parityCase.run(context));
					expect(Exit.isFailure(outcome)).toBe(true);
					if (Exit.isFailure(outcome)) {
						const errors = [
							...outcome.cause.reasons
								.filter(Cause.isFailReason)
								.map((reason) => reason.error),
							...outcome.cause.reasons
								.filter(Cause.isDieReason)
								.map((reason) => reason.defect),
						];
						expect(errors).toHaveLength(1);
						expect((errors[0] as Error).name).toBe("AssertionError");
					}
				}).pipe(
					Effect.provide(layer),
					Effect.ensuring(
						Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
					),
				);
			},
		);
	}
});
