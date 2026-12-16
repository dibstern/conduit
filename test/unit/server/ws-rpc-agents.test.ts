import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { expect, vi } from "vitest";
import { AccountIdSchema } from "../../../src/lib/contracts/account.js";
import { WsRpcGroup } from "../../../src/lib/contracts/ws-rpc.js";
import { saveDaemonConfig } from "../../../src/lib/daemon/config-persistence.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { configuredClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import { WsRpcServerLayer } from "../../../src/lib/server/ws-rpc.js";
import {
	makeMockAccountDirectory,
	makeMockConfig,
	makeMockOpenCodeAPI,
	makeTestHandlerLayer,
} from "../../helpers/mock-factories.js";
import { withDispatchEffect } from "../../helpers/orchestration-engine-test-double.js";

describe("WsRpcServerLayer GetAgents", () => {
	it.effect(
		"stores a switched agent on the session row and lists it as active",
		() => {
			const configDir = mkdtempSync(join(tmpdir(), "conduit-rpc-agents-"));
			const api = makeMockOpenCodeAPI();
			api.app.agents = vi.fn(async () => [
				{ id: "build", name: "build", description: "Build things" },
				{ id: "plan", name: "plan" },
				{ id: "hidden", name: "hidden", hidden: true },
				{ id: "summarize", name: "summarize" },
			]) as typeof api.app.agents;

			return Effect.gen(function* () {
				yield* (yield* ProjectionRunnerEffectTag).recover();
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO sessions (id, provider, title, created_at, updated_at)
				VALUES ('session-1', 'opencode', 'Stored session', 1, 1)`;
				const client = yield* RpcTest.makeClient(WsRpcGroup);

				yield* client.SwitchAgent({ sessionId: "session-1", agentId: "plan" });
				expect(
					yield* (yield* ReadQueryEffectTag).getSession("session-1"),
				).toMatchObject({ agent: "plan" });
				const committed = yield* (yield* EventStoreEffectTag).readAllBySession(
					"session-1",
				);
				expect(committed.map((event) => event.type)).toEqual([
					"session.agent_changed",
				]);

				const result = yield* client.GetAgents({
					sessionId: "session-1",
				});

				expect(result).toEqual({
					projectSlug: "test-project",
					providerScope: { id: "opencode", name: "OpenCode" },
					agents: [
						{ id: "build", name: "build", description: "Build things" },
						{ id: "plan", name: "plan" },
					],
					activeAgentId: "plan",
					hiddenAgents: [],
				});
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
		"scopes a configured instance request to its resolved driver",
		() => {
			const configDir = mkdtempSync(
				join(tmpdir(), "conduit-rpc-agents-instance-"),
			);
			const api = makeMockOpenCodeAPI();
			api.app.agents = vi.fn(async () => [
				{ id: "build", name: "build", mode: "primary" },
				{ id: "internal", name: "internal", mode: "subagent" },
			]) as typeof api.app.agents;
			const orchestrationEngine = withDispatchEffect({
				dispatch: vi.fn(async () => ({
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
						{ id: "Explore", name: "Explore", description: "Claude only" },
					],
				})),
			});

			// makeTestHandlerLayer reads configured instances when called, so save first.
			return Effect.tryPromise(() =>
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
								id: "opencode-work",
								name: "OpenCode Work",
								port: 4096,
								managed: false,
								driver: "opencode",
							},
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
			).pipe(
				Effect.andThen(() =>
					Effect.gen(function* () {
						const client = yield* RpcTest.makeClient(WsRpcGroup);
						const claudeResult = yield* client.GetAgents({
							projectSlug: "project-a",
							instanceId: "claude-work",
						});
						const openCodeResult = yield* client.GetAgents({
							projectSlug: "project-a",
							instanceId: "opencode-work",
						});

						expect(claudeResult).toEqual({
							projectSlug: "test-project",
							instanceId: "claude-work",
							providerScope: { id: "claude", name: "Claude" },
							agents: [
								{ id: "Explore", name: "Explore", description: "Claude only" },
							],
							hiddenAgents: [],
						});
						expect(openCodeResult).toEqual({
							projectSlug: "test-project",
							instanceId: "opencode-work",
							providerScope: { id: "opencode", name: "OpenCode" },
							agents: [{ id: "build", name: "build" }],
							hiddenAgents: [],
						});
						expect(api.app.agents).toHaveBeenCalledOnce();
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
												id: AccountIdSchema.make("claude"),
												name: "Claude",
												driver: "claude",
												folder: configuredClaudeConfigDir(
													join(configDir, "login"),
												),
												usageEligible: true,
											},
											{
												id: AccountIdSchema.make("claude-work"),
												name: "Work",
												driver: "claude",
												folder: configuredClaudeConfigDir(
													join(configDir, "work"),
												),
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
					),
				),
			);
		},
	);
});
