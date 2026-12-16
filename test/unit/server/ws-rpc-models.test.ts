import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer, Option, Queue, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { expect, vi } from "vitest";
import type { ClaudeAccount } from "../../../src/lib/contracts/account.js";
import { AccountIdSchema } from "../../../src/lib/contracts/provider-instance.js";
import {
	type ProjectSettingsEnvelope,
	WsRpcGroup,
} from "../../../src/lib/contracts/ws-rpc.js";
import { saveDaemonConfig } from "../../../src/lib/daemon/config-persistence.js";
import { ProviderRuntimeIngestionTag } from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import {
	setDefaultContextWindow,
	setDefaultVariant,
} from "../../../src/lib/domain/project-services/Services/session-overrides-state.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import {
	type ReadQueryEffect,
	ReadQueryEffectError,
	ReadQueryEffectTag,
} from "../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import type { ClaudeCapabilitiesService } from "../../../src/lib/provider/claude/claude-capabilities-service.js";
import { configuredClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import type { SDKMessage } from "../../../src/lib/provider/claude/types.js";
import { createProjectEventSink } from "../../../src/lib/provider/project-event-sink.js";
import { WsRpcServerLayer } from "../../../src/lib/server/ws-rpc.js";
import { makeTestClaudeProviderInstance } from "../../helpers/claude-provider-instance.js";
import { makeTestProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";
import {
	makeMockAccountDirectory,
	makeMockConfig,
	makeMockOpenCodeAPI,
	makeTestHandlerLayer,
} from "../../helpers/mock-factories.js";
import { createMockQuery, makeSuccessResult } from "../../helpers/mock-sdk.js";
import { withDispatchEffect } from "../../helpers/orchestration-engine-test-double.js";
import { providerRuntimeEvent } from "../../helpers/provider-runtime-event.js";

const rpcClient = Effect.gen(function* () {
	return yield* RpcTest.makeClient(WsRpcGroup);
});

const readClaudeCatalog = Effect.gen(function* () {
	const client = yield* rpcClient;
	return yield* client
		.SubscribeProjectSettings({ projectSlug: "test-project" })
		.pipe(
			Stream.map((envelope) =>
				envelope._tag === "snapshot"
					? envelope.rows
					: envelope._tag === "upsert"
						? [envelope.item]
						: [],
			),
			Stream.flattenIterable,
			Stream.filter((setting) => setting._tag === "providerModels"),
			Stream.map((setting) => setting.providers),
			Stream.runHead,
			Effect.map(Option.getOrThrow),
		);
});

const makeReadQuery = (
	getLatestTurnModelExecution: NonNullable<
		ReadQueryEffect["getLatestTurnModelExecution"]
	>,
): ReadQueryEffect => ({
	listPendingClaudeQuestionTools: () => Effect.succeed([]),
	readToolDetails: () => Effect.succeed([]),
	getSessionStatus: () => Effect.succeed(undefined),
	getSession: () => Effect.succeed(undefined),
	getSessionFamilyRoot: () => Effect.succeed(undefined),
	getGoalDetails: () => Effect.succeed({ checks: [], tokensSinceStart: null }),
	getAllSessionStatusesWithProviders: () => Effect.succeed([]),
	getSessionsForReconciliation: () => Effect.succeed([]),
	listSessions: () => Effect.succeed([]),
	listSessionInfos: () => Effect.succeed([]),
	countSettledSessions: () => Effect.succeed(0),
	listSessionGitRefreshTargets: () => Effect.succeed([]),
	getSessionSkillMessages: () => Effect.succeed([]),
	getSessionLineage: () => Effect.succeed([]),
	countPendingApprovalsBySession: () => Effect.succeed([]),
	readPendingApprovals: () => Effect.succeed({ rows: [], version: 0 }),
	getSessionHistoryMetadata: vi.fn(() =>
		Effect.succeed({ messageCount: 0, cumulativeTokens: 0 }),
	),
	getSessionMessagesWithParts: () => Effect.succeed([]),
	readPendingInputs: () => Effect.succeed({ rows: [], removed: [] }),
	readPages: () => Effect.succeed([]),
	readPreviews: () => Effect.succeed([]),
	readInboxState: () => Effect.succeed(undefined),
	readStoreIdentity: () => Effect.succeed("store"),
	readSessionPromptIndex: () =>
		Effect.succeed({ rows: [], removed: [], version: 0 }),
	readSessionTranscriptPage: () =>
		Effect.succeed({ messages: [], hasMore: false, version: 0 }),
	readSessionTranscriptCatchUp: () =>
		Effect.succeed({ messages: [], version: 0 }),
	readSessionTranscript: () => Effect.succeed({ messages: [], version: 0 }),
	readSessionTodos: () => Effect.succeed({ rows: [], version: 0 }),
	readSessionList: () => Effect.succeed({ rows: [], version: 0 }),
	getLatestTurnModelExecution,
});

describe("WsRpcServerLayer GetModels", () => {
	it.effect(
		"returns drifted, matching, and unknown model execution evidence",
		() => {
			const api = makeMockOpenCodeAPI();
			const orchestrationEngine = withDispatchEffect({
				dispatch: vi.fn(async () => ({
					models: [
						{
							id: "sonnet",
							name: "Sonnet",
							resolvedModel: "claude-sonnet-5",
						},
					],
				})),
				getProviderForSessionEffect: (sessionId: string) =>
					Effect.succeed(
						["drift", "match", "window", "unknown"].includes(sessionId)
							? "claude"
							: undefined,
					),
			});
			const readQuery = makeReadQuery((sessionId) =>
				Effect.succeed(
					sessionId === "drift"
						? {
								requested_model: "sonnet",
								expected_model: "claude-sonnet-5",
								actual_model: "claude-fable-4-0",
								effort: null,
								context_window: null,
							}
						: sessionId === "match"
							? {
									requested_model: "sonnet",
									expected_model: "claude-sonnet-5",
									actual_model: "claude-sonnet-5",
									effort: null,
									context_window: null,
								}
							: sessionId === "window"
								? {
										// The two channels that report a served model
										// disagree on the context-window suffix: the CLI's
										// `init` echoes the outbound id, the API's assistant
										// message reports the bare model. Same model.
										requested_model: "opus[1m]",
										expected_model: "claude-opus-5[1m]",
										actual_model: "claude-opus-5",
										effort: null,
										context_window: null,
									}
								: {
										requested_model: "agent-model",
										expected_model: null,
										actual_model: "claude-sonnet-5",
										effort: null,
										context_window: null,
									},
				),
			);

			return Effect.gen(function* () {
				const client = yield* rpcClient;
				const drift = yield* client.GetModels({
					sessionId: "drift",
				});
				const match = yield* client.GetModels({
					sessionId: "match",
				});
				const window = yield* client.GetModels({
					sessionId: "window",
				});
				const unknown = yield* client.GetModels({
					sessionId: "unknown",
				});

				expect(drift.modelExecution).toEqual({
					requestedModel: "sonnet",
					expectedModel: "claude-sonnet-5",
					actualModel: "claude-fable-4-0",
					drifted: true,
				});
				expect(match.modelExecution).toEqual({
					requestedModel: "sonnet",
					expectedModel: "claude-sonnet-5",
					actualModel: "claude-sonnet-5",
					drifted: false,
				});
				expect(window.modelExecution).toEqual({
					requestedModel: "opus[1m]",
					expectedModel: "claude-opus-5[1m]",
					actualModel: "claude-opus-5",
					drifted: false,
				});
				expect(unknown.modelExecution).toEqual({
					requestedModel: "agent-model",
					actualModel: "claude-sonnet-5",
				});
				const catalog = yield* readClaudeCatalog;
				expect(catalog[0]?.models[0]).not.toHaveProperty("resolvedModel");
			}).pipe(
				Effect.scoped,
				Effect.provide(
					WsRpcServerLayer.pipe(
						Layer.provideMerge(
							Layer.merge(
								makeTestHandlerLayer({ api, orchestrationEngine }),
								Layer.succeed(ReadQueryEffectTag)(readQuery),
							),
						),
					),
					{ local: true },
				),
			);
		},
	);

	it.effect("omits model execution without a session or resolved row", () => {
		const getLatestTurnModelExecution = vi.fn((_sessionId: string) =>
			Effect.succeed(undefined),
		);
		const readQuery = makeReadQuery(getLatestTurnModelExecution);

		return Effect.gen(function* () {
			const client = yield* rpcClient;
			const noSession = yield* client.GetModels({ projectSlug: "project-a" });
			expect(noSession.modelExecution).toBeUndefined();
			expect(getLatestTurnModelExecution).not.toHaveBeenCalled();

			const noRow = yield* client.GetModels({
				sessionId: "session-1",
			});
			expect(noRow.modelExecution).toBeUndefined();
			expect(getLatestTurnModelExecution).toHaveBeenCalledWith("session-1");
		}).pipe(
			Effect.scoped,
			Effect.provide(
				WsRpcServerLayer.pipe(
					Layer.provideMerge(
						Layer.merge(
							makeTestHandlerLayer(),
							Layer.succeed(ReadQueryEffectTag)(readQuery),
						),
					),
				),
				{ local: true },
			),
		);
	});

	it.effect(
		"keeps GetModels successful when the model execution read fails",
		() => {
			const readQuery = makeReadQuery(() =>
				Effect.fail(
					new ReadQueryEffectError({
						operation: "getLatestTurnModelExecution",
						cause: new Error("database unavailable"),
					}),
				),
			);

			return Effect.gen(function* () {
				const client = yield* rpcClient;
				const result = yield* client.GetModels({
					sessionId: "session-1",
				});
				expect(result.providers).toBeDefined();
				expect(result.modelExecution).toBeUndefined();
			}).pipe(
				Effect.scoped,
				Effect.provide(
					WsRpcServerLayer.pipe(
						Layer.provideMerge(
							Layer.merge(
								makeTestHandlerLayer(),
								Layer.succeed(ReadQueryEffectTag)(readQuery),
							),
						),
					),
					{ local: true },
				),
			);
		},
	);

	it.effect(
		"carries runtime model resolution through persistence into GetModels",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "conduit-rpc-model-execution-"));
			const account: ClaudeAccount = {
				driver: "claude",
				id: AccountIdSchema.make("claude"),
				name: "Claude",
				folder: configuredClaudeConfigDir(join(dir, "claude-login")),
				usageEligible: true,
			};
			const persistenceLayer = makeTestProviderRuntimeIngestionLive().pipe(
				Layer.provideMerge(
					makePersistenceEffectLayer(join(dir, "events.db"), "test-project"),
				),
			);
			const orchestrationEngine = withDispatchEffect({
				dispatch: vi.fn(async () => ({
					models: [
						{
							id: "sonnet",
							name: "Sonnet",
							resolvedModel: "claude-sonnet-5",
						},
					],
				})),
				getProviderForSessionEffect: (sessionId: string) =>
					Effect.succeed(
						["match-session", "drift-session"].includes(sessionId)
							? "claude"
							: undefined,
					),
			});

			return Effect.gen(function* () {
				const ingestion = yield* ProviderRuntimeIngestionTag;
				const eventStore = yield* EventStoreEffectTag;
				const projectionRunner = yield* ProjectionRunnerEffectTag;
				yield* projectionRunner.recover();
				for (const sessionId of ["match-session", "drift-session"]) {
					const stored = yield* eventStore.append(
						canonicalEvent(
							"session.created",
							sessionId,
							{
								sessionId,
								title: sessionId,
								provider: "claude",
							},
							{ provider: "claude" },
						),
					);
					yield* projectionRunner.projectEvent(stored);
				}
				const matchSink = createProjectEventSink({
					sessionId: "match-session",
					ingestion,
				});
				const driftSink = createProjectEventSink({
					sessionId: "drift-session",
					ingestion,
				});
				for (const [sessionId, sink, actualModel] of [
					["match-session", matchSink, "claude-sonnet-5[1m]"] as const,
					["drift-session", driftSink, "claude-fable-4-0"] as const,
				]) {
					const requested = yield* eventStore.append(
						canonicalEvent("run.requested", sessionId, {
							runId: `${sessionId}-run`,
							inputId: `${sessionId}-user`,
						}),
					);
					yield* projectionRunner.projectEvent(requested);
					yield* sink.push(
						providerRuntimeEvent(
							"message.created",
							sessionId,
							{
								messageId: `${sessionId}-user`,
								role: "user",
								sessionId,
							},
							{
								eventId: `${sessionId}-message`,
							},
						),
					);
					const capabilitiesService: ClaudeCapabilitiesService = {
						get: vi.fn(() =>
							Effect.succeed({
								models: [
									{
										id: "sonnet",
										name: "Sonnet",
										providerId: "claude",
										resolvedModel: "claude-sonnet-5",
									},
								],
								commands: [],
								agents: [],
							}),
						),
					};
					const initMessage = {
						type: "system",
						subtype: "init",
						apiKeySource: "api_key",
						claude_code_version: "1.0.0",
						cwd: "/tmp/ws",
						tools: [],
						mcp_servers: [],
						model: actualModel,
						permissionMode: "default",
						slash_commands: [],
						output_style: "text",
						skills: [],
						plugins: [],
						uuid: "00000000-0000-0000-0000-000000000001",
						session_id: `${sessionId}-sdk`,
					} as unknown as SDKMessage;
					const instance = makeTestClaudeProviderInstance({
						capabilitiesService,
						queryFactory: vi.fn(() =>
							createMockQuery([
								initMessage,
								{
									type: "command_lifecycle",
									command_uuid: `${sessionId}-user`,
									state: "started",
									session_id: `${sessionId}-sdk`,
									uuid: "00000000-0000-0000-0000-000000000002",
								},
								makeSuccessResult({ session_id: `${sessionId}-sdk` }),
							]),
						),
					});
					yield* instance.sendTurnEffect({
						account,
						configDir: account.folder,
						folderSource: "account",
						sessionId,
						inputId: `${sessionId}-user`,
						runId: `${sessionId}-run`,
						prompt: "Use Sonnet with a 1M context window",
						history: [],
						providerState: {},
						workspaceRoot: "/tmp/ws",
						extraFolders: [],
						eventSink: sink,
						abortSignal: new AbortController().signal,
						model: { providerId: "claude", modelId: "sonnet" },
						contextWindow: "1m",
					});
				}

				const client = yield* rpcClient;
				const match = yield* client.GetModels({
					sessionId: "match-session",
				});
				const drift = yield* client.GetModels({
					sessionId: "drift-session",
				});
				expect(match.modelExecution).toEqual({
					requestedModel: "sonnet",
					expectedModel: "claude-sonnet-5[1m]",
					actualModel: "claude-sonnet-5[1m]",
					drifted: false,
				});
				expect(drift.modelExecution).toEqual({
					requestedModel: "sonnet",
					expectedModel: "claude-sonnet-5[1m]",
					actualModel: "claude-fable-4-0",
					drifted: true,
				});
				const catalog = yield* readClaudeCatalog;
				expect(catalog[0]?.models[0]).not.toHaveProperty("resolvedModel");
			}).pipe(
				Effect.scoped,
				Effect.provide(
					WsRpcServerLayer.pipe(
						Layer.provideMerge(
							Layer.merge(
								makeTestHandlerLayer({ orchestrationEngine }),
								persistenceLayer,
							),
						),
					),
					{ local: true },
				),
				Effect.ensuring(
					Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
				),
			);
		},
	);

	it.effect(
		"returns provider list, active session model, variant, and context window",
		() => {
			const api = makeMockOpenCodeAPI();
			api.provider.list = vi.fn(async () => ({
				connected: ["anthropic"],
				defaults: {},
				providers: [
					{
						id: "anthropic",
						name: "Anthropic",
						models: [
							{
								id: "claude-sonnet",
								name: "Claude Sonnet",
								variants: { fast: {}, careful: {} },
							},
						],
					},
					{
						id: "local",
						name: "Local",
						models: [{ id: "offline", name: "Offline" }],
					},
				],
			})) as typeof api.provider.list;
			api.session.get = vi.fn(async () => {
				throw new Error("GetModels must not query OpenCode session models");
			});
			const orchestrationEngine = withDispatchEffect({
				dispatch: vi.fn(async () => ({
					models: [
						{
							id: "claude-sonnet",
							name: "Claude Sonnet",
							variants: { fast: {}, careful: {} },
							contextWindowOptions: [
								{ value: "200k", label: "200K", isDefault: true },
							],
						},
					],
				})),
			});

			return Effect.gen(function* () {
				yield* setDefaultVariant("fast");
				yield* setDefaultContextWindow("");
				const client = yield* rpcClient;

				const result = yield* client.GetModels({
					sessionId: "session-1",
				});

				expect(result.projectSlug).toBe("test-project");
				expect(result.providers).toEqual([
					{
						id: "anthropic",
						name: "Anthropic",
						configured: true,
						models: [
							{
								id: "claude-sonnet",
								name: "Claude Sonnet",
								provider: "anthropic",
								variants: ["fast", "careful"],
							},
						],
					},
				]);
				expect(yield* readClaudeCatalog).toEqual([
					{
						id: "claude",
						name: "Anthropic - claude",
						configured: true,
						models: [
							{
								id: "claude-sonnet",
								name: "Claude Sonnet",
								provider: "claude",
								variants: ["fast", "careful"],
								contextWindowOptions: [
									{ value: "200k", label: "200K", isDefault: true },
								],
							},
						],
					},
				]);
				expect(result.active).toEqual({
					model: "claude-sonnet",
					provider: "claude",
				});
				expect(api.session.get).not.toHaveBeenCalled();
				expect(result.variant).toEqual({
					variant: "careful",
					variants: ["fast", "careful"],
				});
				expect(result.permissionMode).toBe("ask");
				expect(result.contextWindow).toEqual({
					contextWindow: "200k",
					options: [{ value: "200k", label: "200K", isDefault: true }],
				});
				expect(result.modelExecution).toBeUndefined();
			}).pipe(
				Effect.scoped,
				Effect.provide(
					WsRpcServerLayer.pipe(
						Layer.provideMerge(
							makeTestHandlerLayer({
								api,
								orchestrationEngine,
								seedEvents: [
									canonicalEvent("session.created", "session-1", {
										sessionId: "session-1",
										title: "Stored pick",
										provider: "claude",
									}),
									canonicalEvent("session.model_changed", "session-1", {
										sessionId: "session-1",
										modelId: "claude-sonnet",
										providerId: "claude",
									}),
									canonicalEvent("session.variant_changed", "session-1", {
										sessionId: "session-1",
										variant: "careful",
									}),
									canonicalEvent(
										"session.context_window_changed",
										"session-1",
										{
											sessionId: "session-1",
											contextWindow: "200k",
										},
									),
								],
								config: makeMockConfig({
									configDir: mkdtempSync(join(tmpdir(), "conduit-rpc-models-")),
								}),
							}),
						),
					),
					{ local: true },
				),
			);
		},
	);

	it.effect(
		"keeps account catalogues scoped while their provider groups stay keyed by driver",
		() => {
			const configDir = mkdtempSync(
				join(tmpdir(), "conduit-rpc-models-instance-"),
			);
			const api = makeMockOpenCodeAPI();
			const orchestrationEngine = withDispatchEffect({
				dispatch: vi.fn(async () => ({
					models: [{ id: "claude-sonnet", name: "Claude Sonnet" }],
					agents: [],
				})),
			});

			return Effect.gen(function* () {
				yield* Effect.tryPromise(() =>
					saveDaemonConfig(
						{
							pid: process.pid,
							port: 2633,
							pinHash: null,
							tls: false,
							debug: false,
							keepAwake: false,
							projects: [],
							instances: [
								{
									id: "claude-work",
									name: "Claude Work",
									port: 0,
									managed: false,
									driver: "claude",
								},
							],
						},
						configDir,
					),
				);
				const client = yield* rpcClient;
				const updates = yield* Queue.unbounded<ProjectSettingsEnvelope>();
				yield* client
					.SubscribeProjectSettings({ projectSlug: "test-project" })
					.pipe(
						Stream.filter(
							(envelope) =>
								envelope._tag !== "upsert" ||
								envelope.item._tag === "providerModels",
						),
						Stream.runForEach((envelope) => Queue.offer(updates, envelope)),
						Effect.forkScoped,
					);
				expect((yield* Queue.take(updates))._tag).toBe("snapshot");
				expect((yield* Queue.take(updates))._tag).toBe("synchronized");
				const responses = [];
				for (const instanceId of ["claude", "claude-work"]) {
					const result = yield* client.GetModels({
						projectSlug: "project-a",
						instanceId,
					});
					expect(result.instanceId).toBe(instanceId);
					responses.push(result);
					expect(yield* Queue.take(updates)).toMatchObject({
						_tag: "upsert",
						item: { _tag: "providerModels" },
					});
				}
				const snapshot = yield* client
					.SubscribeProjectSettings({ projectSlug: "test-project" })
					.pipe(Stream.runHead);
				expect(Option.isSome(snapshot) && snapshot.value._tag).toBe("snapshot");
				if (Option.isNone(snapshot) || snapshot.value._tag !== "snapshot")
					throw new Error("missing snapshot");
				const catalogs = snapshot.value.rows.filter(
					(row) => row._tag === "providerModels",
				);
				// Reconnecting clients receive both accounts and select their own row.
				expect(catalogs.map((row) => row.accountId)).toEqual([
					"claude",
					"claude-work",
				]);
				expect(
					catalogs.flatMap((row) => row.providers.map(({ id }) => id)),
				).toEqual(["claude", "claude"]);
				expect(catalogs[0]?.providers).toEqual([
					{
						id: "claude",
						name: "Anthropic - claude",
						configured: true,
						models: [
							{
								id: "claude-sonnet",
								name: "Claude Sonnet",
								provider: "claude",
							},
						],
					},
				]);
				for (const response of responses)
					expect(response.providers).toEqual(
						catalogs.find((row) => row.accountId === response.instanceId)
							?.providers,
					);
				expect(api.provider.list).not.toHaveBeenCalled();
			}).pipe(
				Effect.scoped,
				Effect.provide(
					WsRpcServerLayer.pipe(
						Layer.provideMerge(
							makeTestHandlerLayer({
								api,
								orchestrationEngine,
								accountDirectory: makeMockAccountDirectory([
									{
										id: AccountIdSchema.make("opencode"),
										name: "OpenCode",
										driver: "opencode",
										usageEligible: false,
									},
									{
										id: AccountIdSchema.make("claude"),
										name: "Claude",
										driver: "claude",
										folder: configuredClaudeConfigDir(join(configDir, "login")),
										usageEligible: true,
									},
									{
										id: AccountIdSchema.make("claude-work"),
										name: "Work",
										driver: "claude",
										folder: configuredClaudeConfigDir(join(configDir, "work")),
										usageEligible: true,
									},
									{
										id: AccountIdSchema.make("opencode-work"),
										name: "OpenCode work",
										driver: "opencode",
										usageEligible: false,
									},
								]),
								config: makeMockConfig({ configDir }),
							}),
						),
					),
					{ local: true },
				),
			);
		},
	);

	it.effect(
		"returns an empty scoped model snapshot when OpenCode is unavailable",
		() => {
			const configDir = mkdtempSync(
				join(tmpdir(), "conduit-rpc-models-empty-"),
			);
			const api = makeMockOpenCodeAPI();
			api.provider.list = vi.fn(async () => {
				throw new Error("opencode offline");
			}) as typeof api.provider.list;

			return Effect.gen(function* () {
				const client = yield* rpcClient;
				const result = yield* client.GetModels({
					projectSlug: "project-a",
					instanceId: "opencode",
				});

				expect(result.instanceId).toBe("opencode");
				expect(result.providers).toEqual([]);
			}).pipe(
				Effect.scoped,
				Effect.provide(
					WsRpcServerLayer.pipe(
						Layer.provideMerge(
							makeTestHandlerLayer({
								api,
								config: makeMockConfig({ configDir }),
							}),
						),
					),
					{ local: true },
				),
			);
		},
	);

	it.effect(
		"reports the session binding when a different catalog instance is requested",
		() => {
			const configDir = mkdtempSync(
				join(tmpdir(), "conduit-rpc-models-active-scope-"),
			);
			const api = makeMockOpenCodeAPI();
			api.provider.list = vi.fn(async () => ({
				connected: ["openai"],
				defaults: {},
				providers: [
					{
						id: "openai",
						name: "OpenAI",
						models: [{ id: "gpt-5", name: "GPT-5" }],
					},
				],
			})) as typeof api.provider.list;
			api.session.get = vi.fn(async () => {
				throw new Error("must not read an OpenCode session for Claude");
			}) as typeof api.session.get;
			const orchestrationEngine = withDispatchEffect({
				dispatch: vi.fn(async () => ({
					models: [{ id: "claude-sonnet", name: "Claude Sonnet" }],
					agents: [],
				})),
				getProviderForSessionEffect: (sessionId: string) =>
					Effect.succeed(sessionId === "session-1" ? "claude" : undefined),
			});

			return Effect.gen(function* () {
				const client = yield* rpcClient;
				const result = yield* client.GetModels({
					sessionId: "session-1",
					instanceId: "opencode",
				});

				expect(result.instanceId).toBe("claude");
				expect(result.active).toBeUndefined();
				expect(api.session.get).not.toHaveBeenCalled();
				expect(orchestrationEngine.dispatch).not.toHaveBeenCalled();
			}).pipe(
				Effect.scoped,
				Effect.provide(
					WsRpcServerLayer.pipe(
						Layer.provideMerge(
							makeTestHandlerLayer({
								api,
								orchestrationEngine,
								accountDirectory: makeMockAccountDirectory([
									{
										id: AccountIdSchema.make("opencode"),
										name: "OpenCode",
										driver: "opencode",
										usageEligible: false,
									},
									{
										id: AccountIdSchema.make("claude"),
										name: "Claude",
										driver: "claude",
										folder: configuredClaudeConfigDir(join(configDir, "login")),
										usageEligible: true,
									},
									{
										id: AccountIdSchema.make("claude-work"),
										name: "Work",
										driver: "claude",
										folder: configuredClaudeConfigDir(join(configDir, "work")),
										usageEligible: true,
									},
									{
										id: AccountIdSchema.make("opencode-work"),
										name: "OpenCode work",
										driver: "opencode",
										usageEligible: false,
									},
								]),
								config: makeMockConfig({ configDir }),
							}),
						),
					),
					{ local: true },
				),
			);
		},
	);
});
