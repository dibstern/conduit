import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { expect, vi } from "vitest";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import { OpenCodeInstancesTag } from "../../../src/lib/domain/daemon/Services/opencode-instances-service.js";
import {
	AgentServiceLive,
	AgentServiceTag,
} from "../../../src/lib/domain/project-services/Services/agent-service.js";
import {
	ConfigTag,
	LoggerTag,
	OrchestrationEngineTag,
} from "../../../src/lib/domain/project-services/Services/services.js";
import {
	makeOverridesStateLive,
	setDefaultModel,
} from "../../../src/lib/domain/project-services/Services/session-overrides-state.js";
import { OpenCodeAPITag } from "../../../src/lib/domain/provider/Services/opencode-api-service.js";
import type { OpenCodeAPI } from "../../../src/lib/instance/opencode-api.js";
import type { Logger } from "../../../src/lib/logger.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import type { OrchestrationEngine } from "../../../src/lib/provider/orchestration-engine.js";
import { OrchestrationEngine as OrchestrationEngineLive } from "../../../src/lib/provider/orchestration-engine.js";
import { ProviderRegistry } from "../../../src/lib/provider/provider-registry.js";
import { modelsHandlers } from "../../../src/lib/server/ws-rpc/models.js";
import {
	makeHandlerLogger,
	makeHandlerOpenCodeAPI,
} from "../../helpers/handler-fakes.js";
import {
	makeMockAccountDirectory,
	makeMockConfig,
	makeOpenCodeInstancesStub,
	makeTestSessionActivityLayer,
	noSessionWorkspaces,
} from "../../helpers/mock-factories.js";
import { withDispatchEffect } from "../../helpers/orchestration-engine-test-double.js";

function agentHandlerLayer({
	client,
	engine,
	log = makeHandlerLogger(),
}: {
	client: OpenCodeAPI;
	engine?: OrchestrationEngine;
	log?: Logger;
}) {
	const apiLayer = Layer.succeed(OpenCodeAPITag)(client);
	const overridesLayer = makeOverridesStateLive();
	const logLayer = Layer.succeed(LoggerTag)(log);
	const deps = Layer.mergeAll(
		Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
		apiLayer,
		Layer.succeed(OpenCodeInstancesTag)(
			makeOpenCodeInstancesStub({ opencode: client }),
		),
		makeTestSessionActivityLayer(),
		overridesLayer,
		logLayer,
		Layer.succeed(ConfigTag)(makeMockConfig()),
		noSessionWorkspaces,
		Layer.succeed(OrchestrationEngineTag)(
			engine ??
				new OrchestrationEngineLive({ registry: new ProviderRegistry() }),
		),
		makePersistenceEffectLayer(":memory:", "test-project"),
	);
	return Layer.provideMerge(AgentServiceLive, deps);
}

/** Stores the session's row with the agent picked. */
const pickAgent = (sessionId: string, agent: string) =>
	Effect.gen(function* () {
		yield* (yield* ProjectionRunnerEffectTag).recover();
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT INTO sessions (id, provider, title, created_at, updated_at)
			VALUES (${sessionId}, 'opencode', 'Stored session', 1, 1)`;
		yield* (yield* AgentServiceTag).switchAgent({
			clientId: "client-1",
			sessionId,
			agentId: agent,
		});
	});

const activeAgent = (sessionId: string) =>
	Effect.flatMap(AgentServiceTag, (agents) => agents.getActiveAgent(sessionId));

/** The GetAgents RPC reply, minus the fields this suite does not cover. */
const listAgents = (sessionId: string | undefined, instanceId?: string) =>
	modelsHandlers
		.GetAgents({
			...(sessionId === undefined ? { projectSlug: "demo" } : { sessionId }),
			...(instanceId === undefined ? {} : { instanceId }),
		})
		.pipe(
			Effect.map(
				({ projectSlug: _slug, hiddenAgents: _hidden, ...reply }) => reply,
			),
		);

describe("GetAgents active provider", () => {
	it.effect("returns Claude agents for a Claude-bound active session", () => {
		const client = makeHandlerOpenCodeAPI({
			app: { agents: vi.fn(async () => [{ id: "build", name: "build" }]) },
		});
		const engine = withDispatchEffect({
			getProviderForSessionEffect: vi.fn(() => Effect.succeed("claude")),
			dispatchEffect: vi.fn(() =>
				Effect.succeed({
					models: [],
					supportsTools: true,
					supportsThinking: true,
					supportsPermissions: true,
					supportsQuestions: true,
					supportsAttachments: true,
					supportsFork: false,
					supportsRevert: false,
					commands: [],
					agents: [
						{ id: "Explore", name: "Explore", description: "Explorer" },
						{
							id: "Review",
							name: "Review",
							description: "Reviewer",
							model: "opus",
						},
					],
				}),
			),
		});

		return Effect.gen(function* () {
			yield* pickAgent("session-1", "Explore");
			const reply = yield* listAgents("session-1");
			expect(client.app.agents).not.toHaveBeenCalled();
			expect(engine.dispatchEffect).toHaveBeenCalledWith({
				type: "discover",
				providerId: "claude",
				sessionId: "session-1",
				account: expect.objectContaining({ driver: "claude", id: "claude" }),
			});
			expect(reply).toEqual({
				instanceId: "claude",
				providerScope: { id: "claude", name: "Claude" },
				agents: [
					{ id: "Explore", name: "Explore", description: "Explorer" },
					{
						id: "Review",
						name: "Review",
						description: "Reviewer",
						model: "opus",
					},
				],
				activeAgentId: "Explore",
			});
		}).pipe(
			Effect.provide(agentHandlerLayer({ client, engine }), {
				local: true,
			}),
		);
	});

	it.effect(
		"returns all Claude agents regardless of active Claude model",
		() => {
			const client = makeHandlerOpenCodeAPI({
				app: { agents: vi.fn(async () => [{ id: "build", name: "build" }]) },
			});
			const engine = withDispatchEffect({
				getProviderForSessionEffect: vi.fn(() => Effect.succeed("claude")),
				dispatchEffect: vi.fn(() =>
					Effect.succeed({
						models: [],
						supportsTools: true,
						supportsThinking: true,
						supportsPermissions: true,
						supportsQuestions: true,
						supportsAttachments: true,
						supportsFork: false,
						supportsRevert: false,
						commands: [],
						agents: [
							{ id: "Any", name: "Any" },
							{ id: "OpusOnly", name: "OpusOnly", model: "opus" },
							{ id: "SonnetOnly", name: "SonnetOnly", model: "sonnet" },
							{ id: "HaikuWorker", name: "HaikuWorker", model: "haiku" },
						],
					}),
				),
			});

			return listAgents("session-1").pipe(
				Effect.provide(agentHandlerLayer({ client, engine }), {
					local: true,
				}),
				Effect.tap((reply) =>
					Effect.sync(() => {
						expect(reply).toEqual({
							instanceId: "claude",
							providerScope: { id: "claude", name: "Claude" },
							agents: [
								{ id: "Any", name: "Any" },
								{ id: "OpusOnly", name: "OpusOnly", model: "opus" },
								{ id: "SonnetOnly", name: "SonnetOnly", model: "sonnet" },
								{ id: "HaikuWorker", name: "HaikuWorker", model: "haiku" },
							],
						});
					}),
				),
			);
		},
	);

	it.effect(
		"returns OpenCode agents for an OpenCode-bound active session",
		() => {
			const rawAgents = [
				{ id: "build", name: "build", mode: "primary" as const },
				{ id: "title", name: "title", mode: "subagent" as const, hidden: true },
				{ id: "plan", name: "plan", mode: "all" as const },
			];
			const client = makeHandlerOpenCodeAPI({
				app: { agents: vi.fn(async () => rawAgents) },
			});
			const engine = withDispatchEffect({
				getProviderForSessionEffect: vi.fn(() => Effect.succeed("opencode")),
				dispatchEffect: vi.fn(),
			});

			return Effect.gen(function* () {
				yield* pickAgent("session-1", "plan");
				const reply = yield* listAgents("session-1");
				expect(client.app.agents).toHaveBeenCalledOnce();
				expect(engine.dispatchEffect).not.toHaveBeenCalled();
				expect(reply).toEqual({
					instanceId: "opencode",
					providerScope: { id: "opencode", name: "OpenCode" },
					agents: [
						{ id: "build", name: "build" },
						{ id: "plan", name: "plan" },
					],
					activeAgentId: "plan",
				});
				expect(yield* activeAgent("session-1")).toBe("plan");
			}).pipe(
				Effect.provide(agentHandlerLayer({ client, engine }), {
					local: true,
				}),
			);
		},
	);

	it.effect(
		"uses the requested instance instead of the active session provider",
		() => {
			const client = makeHandlerOpenCodeAPI({
				app: {
					agents: vi.fn(async () => [
						{ id: "build", name: "build", mode: "primary" as const },
					]),
				},
			});
			const engine = withDispatchEffect({
				getProviderForSessionEffect: vi.fn(() => Effect.succeed("claude")),
				dispatchEffect: vi.fn(),
			});

			return listAgents("session-1", "opencode").pipe(
				Effect.provide(agentHandlerLayer({ client, engine }), {
					local: true,
				}),
				Effect.tap((reply) =>
					Effect.sync(() => {
						expect(engine.dispatchEffect).not.toHaveBeenCalled();
						expect(reply).toEqual({
							instanceId: "opencode",
							providerScope: { id: "opencode", name: "OpenCode" },
							agents: [{ id: "build", name: "build" }],
						});
					}),
				),
			);
		},
	);

	it.effect("preserves OpenCode behavior when no active session exists", () => {
		const client = makeHandlerOpenCodeAPI({
			app: {
				agents: vi.fn(async () => [
					{ id: "build", name: "build", mode: "primary" as const },
				]),
			},
		});

		return listAgents(undefined).pipe(
			Effect.provide(agentHandlerLayer({ client }), { local: true }),
			Effect.tap((reply) =>
				Effect.sync(() => {
					expect(client.app.agents).toHaveBeenCalledOnce();
					expect(reply).toEqual({
						providerScope: { id: "opencode", name: "OpenCode" },
						agents: [{ id: "build", name: "build" }],
					});
				}),
			),
		);
	});

	it.effect(
		"falls back to Claude agents when startup has no active session and OpenCode is unavailable",
		() => {
			const client = makeHandlerOpenCodeAPI({
				app: {
					agents: vi.fn(async () => {
						throw new Error("opencode offline");
					}),
				},
			});
			const engine = withDispatchEffect({
				dispatchEffect: vi.fn(() =>
					Effect.succeed({
						models: [],
						supportsTools: true,
						supportsThinking: true,
						supportsPermissions: true,
						supportsQuestions: true,
						supportsAttachments: true,
						supportsFork: false,
						supportsRevert: false,
						commands: [],
						agents: [{ id: "Explore", name: "Explore", model: "haiku" }],
					}),
				),
			});

			return listAgents(undefined).pipe(
				Effect.provide(agentHandlerLayer({ client, engine }), {
					local: true,
				}),
				Effect.tap((reply) =>
					Effect.sync(() => {
						expect(client.app.agents).toHaveBeenCalledOnce();
						expect(engine.dispatchEffect).toHaveBeenCalledWith({
							type: "discover",
							providerId: "claude",
							account: expect.objectContaining({
								driver: "claude",
								id: "claude",
							}),
						});
						expect(reply).toEqual({
							providerScope: { id: "claude", name: "Claude" },
							agents: [{ id: "Explore", name: "Explore", model: "haiku" }],
						});
					}),
				),
			);
		},
	);

	it.effect(
		"uses Claude agents immediately when the default provider is Claude",
		() => {
			const client = makeHandlerOpenCodeAPI({
				app: {
					agents: vi.fn(async () => {
						throw new Error("opencode should not be queried");
					}),
				},
			});
			const engine = withDispatchEffect({
				dispatchEffect: vi.fn(() =>
					Effect.succeed({
						models: [],
						supportsTools: true,
						supportsThinking: true,
						supportsPermissions: true,
						supportsQuestions: true,
						supportsAttachments: true,
						supportsFork: false,
						supportsRevert: false,
						commands: [],
						agents: [{ id: "Explore", name: "Explore", model: "haiku" }],
					}),
				),
			});

			return Effect.gen(function* () {
				yield* setDefaultModel({
					providerID: "claude",
					modelID: "default",
				});
				const reply = yield* listAgents(undefined);
				expect(client.app.agents).not.toHaveBeenCalled();
				expect(engine.dispatchEffect).toHaveBeenCalledWith({
					type: "discover",
					providerId: "claude",
					account: expect.objectContaining({ driver: "claude", id: "claude" }),
				});
				expect(reply).toEqual({
					providerScope: { id: "claude", name: "Claude" },
					agents: [{ id: "Explore", name: "Explore", model: "haiku" }],
				});
			}).pipe(
				Effect.provide(agentHandlerLayer({ client, engine }), {
					local: true,
				}),
			);
		},
	);

	it.effect("clears stale stored agent not present in active list", () => {
		const client = makeHandlerOpenCodeAPI({
			app: { agents: vi.fn(async () => [{ id: "build", name: "build" }]) },
		});
		const engine = withDispatchEffect({
			getProviderForSessionEffect: vi.fn(() => Effect.succeed("claude")),
			dispatchEffect: vi.fn(() =>
				Effect.succeed({
					models: [],
					supportsTools: true,
					supportsThinking: true,
					supportsPermissions: true,
					supportsQuestions: true,
					supportsAttachments: true,
					supportsFork: false,
					supportsRevert: false,
					commands: [],
					agents: [{ id: "Explore", name: "Explore" }],
				}),
			),
		});

		return Effect.gen(function* () {
			yield* pickAgent("session-1", "Missing");
			const reply = yield* listAgents("session-1");
			expect(yield* activeAgent("session-1")).toBeUndefined();
			expect(reply).toEqual({
				instanceId: "claude",
				providerScope: { id: "claude", name: "Claude" },
				agents: [{ id: "Explore", name: "Explore" }],
			});
		}).pipe(
			Effect.provide(agentHandlerLayer({ client, engine }), {
				local: true,
			}),
		);
	});
});
