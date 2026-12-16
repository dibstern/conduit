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

function makeDiscoverCapabilities(
	agents: Array<{
		id: string;
		name: string;
		description?: string;
		model?: string;
	}>,
) {
	return {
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
	};
}

function makeEngine(overrides?: Record<string, unknown>): OrchestrationEngine {
	return {
		getProviderForSessionEffect: vi.fn(() => Effect.succeed(undefined)),
		dispatchEffect: vi.fn(() => Effect.succeed(makeDiscoverCapabilities([]))),
		...overrides,
	} as unknown as OrchestrationEngine;
}

function makeLayer({
	api = makeMockOpenCodeAPI(),
	log = makeMockLogger(),
	engine = makeEngine(),
}: {
	api?: OpenCodeAPI;
	log?: Logger;
	engine?: OrchestrationEngine;
} = {}) {
	const overridesLayer = makeOverridesStateLive();
	const loggerLayer = Layer.succeed(LoggerTag)(log);
	const engineLayer = Layer.succeed(OrchestrationEngineTag)(engine);
	const deps = Layer.mergeAll(
		Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
		Layer.succeed(ConfigTag)(makeMockConfig()),
		noSessionWorkspaces,
		Layer.succeed(OpenCodeInstancesTag)(
			makeOpenCodeInstancesStub({ opencode: api }),
		),
		overridesLayer,
		loggerLayer,
		engineLayer,
		makePersistenceEffectLayer(":memory:", "test-project"),
	);
	return Layer.provideMerge(AgentServiceLive, deps);
}

const seedSessions = (...ids: string[]) =>
	Effect.gen(function* () {
		yield* (yield* ProjectionRunnerEffectTag).recover();
		const sql = yield* SqlClient.SqlClient;
		for (const id of ids)
			yield* sql`INSERT INTO sessions (id, provider, title, created_at, updated_at)
				VALUES (${id}, 'opencode', 'Stored session', 1, 1)`;
	});

describe("AgentService", () => {
	it.effect(
		"logs Claude discovery failures and clears stale active agent",
		() => {
			const engine = makeEngine({
				getProviderForSessionEffect: vi.fn(() => Effect.succeed("claude")),
				dispatchEffect: vi.fn(() => Effect.fail(new Error("claude offline"))),
			});
			const log = makeMockLogger();

			return Effect.gen(function* () {
				yield* seedSessions("session-1");
				const service = yield* AgentServiceTag;
				yield* service.switchAgent({
					clientId: "client-1",
					sessionId: "session-1",
					agentId: "Explore",
				});
				const result = yield* service.listAgents("session-1");
				expect(result).toEqual({
					instanceId: "claude",
					providerScope: { id: "claude", name: "Claude" },
					agents: [],
				});
				expect(log.warn).toHaveBeenCalledWith(
					"Failed to discover Claude agents: claude offline",
				);
				expect(yield* service.getActiveAgent("session-1")).toBeUndefined();
			}).pipe(Effect.provide(makeLayer({ log, engine })));
		},
	);

	it.effect("sets an agent override only when a session is active", () => {
		const log = makeMockLogger();

		return Effect.gen(function* () {
			yield* seedSessions("session-1", "session-3");
			const service = yield* AgentServiceTag;
			yield* service.switchAgent({
				clientId: "client-1",
				sessionId: "session-1",
				agentId: "plan",
			});
			yield* service.switchAgent({
				clientId: "client-2",
				sessionId: undefined,
				agentId: "build",
			});
			yield* service.switchAgent({
				clientId: "client-3",
				sessionId: "session-3",
				agentId: "",
			});

			expect(yield* service.getActiveAgent("session-1")).toBe("plan");
			expect(yield* service.getActiveAgent("session-3")).toBeUndefined();
			expect(log.warn).toHaveBeenCalledWith(
				"client=client-2 agent switch with no session - ignoring",
			);
			expect(log.info).toHaveBeenCalledWith(
				"client=client-1 session=session-1 Switched to: plan",
			);
			expect(log.info).toHaveBeenCalledWith(
				"client=client-2 session=? Switched to: build",
			);
		}).pipe(Effect.provide(makeLayer({ log })));
	});
});
