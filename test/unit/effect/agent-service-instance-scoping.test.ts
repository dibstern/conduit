import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { expect, vi } from "vitest";
import {
	AccountIdSchema,
	MANAGED_OPENCODE_ACCOUNT_ID,
} from "../../../src/lib/contracts/provider-instance.js";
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
import { makeOverridesStateLive } from "../../../src/lib/domain/project-services/Services/session-overrides-state.js";
import type { OpenCodeAPI } from "../../../src/lib/instance/opencode-api.js";
import type { Logger } from "../../../src/lib/logger.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import type { OrchestrationEngine } from "../../../src/lib/provider/orchestration-engine.js";
import {
	makeMockAccountDirectory,
	makeMockConfig,
	makeMockLogger,
	makeMockOpenCodeAPI,
	makeOpenCodeInstancesStub,
	noSessionWorkspaces,
} from "../../helpers/mock-factories.js";

const makeDiscoverCapabilities = (
	agents: ReadonlyArray<{
		readonly id: string;
		readonly name: string;
		readonly description?: string;
	}>,
) => ({
	models: [],
	supportsTools: true,
	supportsThinking: true,
	supportsPermissions: true,
	supportsQuestions: true,
	supportsAttachments: true,
	supportsFork: false,
	supportsRevert: false,
	commands: [],
	agents,
});

const makeEngine = (
	overrides: Record<string, unknown> = {},
): OrchestrationEngine =>
	({
		getProviderForSessionEffect: vi.fn(() => Effect.succeed(undefined)),
		dispatchEffect: vi.fn(() => Effect.succeed(makeDiscoverCapabilities([]))),
		...overrides,
	}) as unknown as OrchestrationEngine;

const makeLayer = ({
	api = makeMockOpenCodeAPI(),
	log = makeMockLogger(),
	engine = makeEngine(),
}: {
	readonly api?: OpenCodeAPI;
	readonly log?: Logger;
	readonly engine?: OrchestrationEngine;
} = {}) => {
	const baseDependencies = Layer.mergeAll(
		Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
		Layer.succeed(ConfigTag)(makeMockConfig()),
		noSessionWorkspaces,
		Layer.succeed(OpenCodeInstancesTag)(
			makeOpenCodeInstancesStub({ opencode: api }),
		),
		makeOverridesStateLive(),
		Layer.succeed(LoggerTag)(log),
		Layer.succeed(OrchestrationEngineTag)(engine),
		makePersistenceEffectLayer(":memory:", "test-project"),
	);
	return Layer.provideMerge(AgentServiceLive, baseDependencies);
};

describe("AgentService instance scoping", () => {
	it.effect(
		"uses the requested built-in instance instead of the session provider",
		() => {
			const api = makeMockOpenCodeAPI();
			vi.mocked(api.app.agents).mockResolvedValue([
				{ id: "build", name: "build", mode: "primary" },
				{ id: "internal", name: "internal", mode: "subagent" },
			]);
			const engine = makeEngine({
				getProviderForSessionEffect: vi.fn(() => Effect.succeed("claude")),
				dispatchEffect: vi.fn(() =>
					Effect.succeed(
						makeDiscoverCapabilities([
							{ id: "Explore", name: "Explore", description: "Claude only" },
						]),
					),
				),
			});

			return Effect.gen(function* () {
				const service = yield* AgentServiceTag;
				const result = yield* service.listAgents("session-1", {
					_tag: "Id",
					id: MANAGED_OPENCODE_ACCOUNT_ID,
				});

				expect(result).toEqual({
					instanceId: "opencode",
					providerScope: { id: "opencode", name: "OpenCode" },
					agents: [{ id: "build", name: "build" }],
				});
				expect(api.app.agents).toHaveBeenCalledOnce();
				expect(engine.dispatchEffect).not.toHaveBeenCalled();
			}).pipe(Effect.provide(makeLayer({ api, engine })));
		},
	);

	it.effect(
		"discovers only Claude agents for a requested Claude instance",
		() => {
			const api = makeMockOpenCodeAPI();
			const engine = makeEngine({
				getProviderForSessionEffect: vi.fn(() => Effect.succeed("opencode")),
				dispatchEffect: vi.fn(() =>
					Effect.succeed(
						makeDiscoverCapabilities([
							{ id: "Explore", name: "Explore", description: "Claude only" },
						]),
					),
				),
			});

			return Effect.gen(function* () {
				const service = yield* AgentServiceTag;
				const result = yield* service.listAgents("session-1", {
					_tag: "Id",
					id: AccountIdSchema.make("claude"),
				});

				expect(result).toEqual({
					instanceId: "claude",
					providerScope: { id: "claude", name: "Claude" },
					agents: [
						{ id: "Explore", name: "Explore", description: "Claude only" },
					],
				});
				expect(api.app.agents).not.toHaveBeenCalled();
				expect(engine.dispatchEffect).toHaveBeenCalledWith({
					type: "discover",
					providerId: "claude",
					sessionId: "session-1",
					account: expect.objectContaining({ driver: "claude", id: "claude" }),
				});
			}).pipe(Effect.provide(makeLayer({ api, engine })));
		},
	);

	it.effect(
		"returns an empty Claude snapshot when its driver is unavailable",
		() =>
			Effect.gen(function* () {
				const service = yield* AgentServiceTag;
				const instanceId = AccountIdSchema.make("claude");
				const result = yield* service.listAgents("session-1", {
					_tag: "Id",
					id: instanceId,
				});

				expect(result).toEqual({
					instanceId: "claude",
					providerScope: { id: "claude", name: "Claude" },
					agents: [],
				});
			}).pipe(Effect.provide(makeLayer())),
	);

	it.effect("does not clear a session agent during scoped discovery", () =>
		Effect.gen(function* () {
			yield* (yield* ProjectionRunnerEffectTag).recover();
			yield* (yield* SqlClient.SqlClient)`INSERT INTO sessions (id, provider, title, created_at, updated_at)
				VALUES ('session-1', 'claude', 'Stored session', 1, 1)`;
			const service = yield* AgentServiceTag;
			yield* service.switchAgent({
				clientId: "client-1",
				sessionId: "session-1",
				agentId: "build",
			});

			yield* service.listAgents("session-1", {
				_tag: "Id",
				id: AccountIdSchema.make("claude"),
			});

			expect(yield* service.getActiveAgent("session-1")).toBe("build");
		}).pipe(Effect.provide(makeLayer())),
	);

	it.effect("returns an empty OpenCode snapshot when discovery fails", () => {
		const api = makeMockOpenCodeAPI();
		vi.mocked(api.app.agents).mockRejectedValue(new Error("opencode offline"));

		return Effect.gen(function* () {
			const service = yield* AgentServiceTag;
			const result = yield* service.listAgents("session-1", {
				_tag: "Id",
				id: MANAGED_OPENCODE_ACCOUNT_ID,
			});

			expect(result).toEqual({
				instanceId: "opencode",
				providerScope: { id: "opencode", name: "OpenCode" },
				agents: [],
			});
		}).pipe(Effect.provide(makeLayer({ api })));
	});

	it.effect("rejects unknown accounts without provider fallback", () => {
		const api = makeMockOpenCodeAPI();
		const engine = makeEngine();
		return Effect.gen(function* () {
			const service = yield* AgentServiceTag;
			for (const id of ["future-instance", "unknown-instance"]) {
				const result = yield* Effect.result(
					service.listAgents(undefined, { _tag: "Id", id }),
				);
				expect(result._tag).toBe("Failure");
				if (result._tag === "Failure")
					expect(result.failure.message).toContain(id);
			}
			expect(api.app.agents).not.toHaveBeenCalled();
			expect(engine.dispatchEffect).not.toHaveBeenCalled();
		}).pipe(Effect.provide(makeLayer({ api, engine })));
	});
});
