import { Effect, Layer, ManagedRuntime } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	accountsStateFromInstances,
	NO_OPENCODE_HEALTH,
} from "../../../src/lib/account-directory.js";
import {
	AccountDirectory,
	makeAccountDirectory,
} from "../../../src/lib/domain/daemon/Services/account-directory.js";
import { OpenCodeInstancesTag } from "../../../src/lib/domain/daemon/Services/opencode-instances-service.js";
import { OrchestrationEngineTag } from "../../../src/lib/domain/project-services/Services/services.js";
import { SessionWorkspaceTag } from "../../../src/lib/domain/project-services/Services/session-workspace.js";
import { OpenCodeAPITag } from "../../../src/lib/domain/provider/Services/opencode-api-service.js";
import type { OpenCodeAPI } from "../../../src/lib/instance/opencode-api.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { configuredClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import { OpenCodeProviderInstance } from "../../../src/lib/provider/opencode-provider-instance.js";
import { RunnerProviderInstance } from "../../../src/lib/provider/runner/runner-provider-instance.js";
import { makeTestProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";
import { makeOpenCodeInstancesStub } from "../../helpers/mock-factories.js";
import { makeTestOrchestrationRuntimeLayer as makeOrchestrationRuntimeLayer } from "../../helpers/provider-adapters.js";

function makeStubClient(): OpenCodeAPI {
	return {
		session: { abort: vi.fn(async () => {}), prompt: vi.fn(async () => {}) },
		permission: { reply: vi.fn(async () => {}), list: vi.fn(async () => []) },
		question: {
			reply: vi.fn(async () => {}),
			reject: vi.fn(async () => {}),
			list: vi.fn(async () => []),
		},
		app: { providers: vi.fn(async () => ({})) },
		event: { subscribe: vi.fn(async function* () {}) },
		config: {
			get: vi.fn(async () => ({})),
			set: vi.fn(async () => ({})),
		},
	} as unknown as OpenCodeAPI;
}

describe("orchestration scoped layer", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps borrowed adapters alive until their owner runtime is disposed", async () => {
		const opencodeShutdown = vi
			.spyOn(OpenCodeProviderInstance.prototype, "shutdownEffect")
			.mockReturnValue(Effect.void);
		const runnerShutdown = vi
			.spyOn(RunnerProviderInstance.prototype, "shutdownEffect")
			.mockReturnValue(Effect.void);
		const persistence = makePersistenceEffectLayer(":memory:", "test-project");
		const openCodeApi = makeStubClient();
		const runtime = ManagedRuntime.make(
			makeOrchestrationRuntimeLayer().pipe(
				Layer.provide(
					Layer.mergeAll(
						Layer.succeed(AccountDirectory)(
							makeAccountDirectory(
								Effect.succeed(
									accountsStateFromInstances(
										[
											{ id: "opencode", name: "OpenCode", driver: "opencode" },
											{ id: "claude", name: "Claude", driver: "claude" },
										],
										configuredClaudeConfigDir("/tmp/g4zp-test-claude"),
									),
								),
								Effect.succeed(NO_OPENCODE_HEALTH),
							),
						),
						Layer.succeed(OpenCodeAPITag)(openCodeApi),
						Layer.succeed(SessionWorkspaceTag)({
							get: () => Effect.die("Unexpected workspace lookup"),
							withLaunch: (_sessionId, effect) => effect,
							withProjectLaunch: (effect) => effect,
							preview: () => Effect.die("Unexpected workspace preview"),
							renameBranch: () => Effect.die("Unexpected workspace rename"),
							move: () => Effect.die("Unexpected workspace move"),
							inherit: () => Effect.die("Unexpected workspace inheritance"),
							resolve: () => Effect.die("Unexpected workspace resolution"),
							record: () => Effect.die("Unexpected workspace recording"),
							folders: () => Effect.die("Unexpected workspace folder read"),
							claudeWorktreeState: () =>
								Effect.die("Unexpected Claude workspace lookup"),
						}),
						persistence,
						Layer.succeed(OpenCodeInstancesTag)(
							makeOpenCodeInstancesStub({ opencode: openCodeApi }),
						),
						makeTestProviderRuntimeIngestionLive().pipe(
							Layer.provide(persistence),
						),
					),
				),
			),
		);

		try {
			await runtime.runPromise(
				Effect.gen(function* () {
					yield* (yield* OrchestrationEngineTag).shutdownEffect();
				}),
			);
			expect(opencodeShutdown).not.toHaveBeenCalled();
			expect(runnerShutdown).not.toHaveBeenCalled();
		} finally {
			await runtime.dispose();
		}

		expect(opencodeShutdown).toHaveBeenCalledTimes(1);
		// Claude, Cursor and Codex each register a runner-backed instance.
		expect(runnerShutdown).toHaveBeenCalledTimes(3);
	});
});
