import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { expect, vi } from "vitest";
import { WsRpcGroup } from "../../../src/lib/contracts/ws-rpc.js";
import { saveGlobalSettings } from "../../../src/lib/daemon/global-settings.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { WsRpcServerLayer } from "../../../src/lib/server/ws-rpc.js";
import {
	makeMockConfig,
	makeMockOpenCodeAPI,
	makeTestHandlerLayer,
} from "../../helpers/mock-factories.js";
import { withDispatchEffect } from "../../helpers/orchestration-engine-test-double.js";

describe("WsRpcServerLayer SwitchModel", () => {
	it.effect(
		"sets the model for the requested session and returns restored variant state",
		() => {
			const api = makeMockOpenCodeAPI();
			api.provider.list = vi.fn(async () => ({
				connected: ["openai"],
				defaults: {},
				providers: [
					{
						id: "openai",
						name: "OpenAI",
						models: [
							{
								id: "gpt-4",
								name: "GPT-4",
								variants: { standard: {}, fast: {} },
							},
						],
					},
				],
			})) as typeof api.provider.list;
			const orchestrationEngine = withDispatchEffect({
				bindSession: vi.fn(),
				dispatch: vi.fn(async () => ({ models: [] })),
			});
			const configDir = mkdtempSync(join(tmpdir(), "conduit-rpc-model-"));
			saveGlobalSettings(
				{ defaultVariants: { "openai/gpt-4": "fast" } },
				configDir,
			);

			return Effect.gen(function* () {
				yield* (yield* ProjectionRunnerEffectTag).recover();
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO sessions (id, provider, title, created_at, updated_at)
					VALUES ('session-1', 'opencode', 'Stored session', 1, 1)`;
				const client = yield* RpcTest.makeClient(WsRpcGroup);
				const result = yield* client.SwitchModel({
					sessionId: "session-1",
					modelId: "gpt-4",
					providerId: "openai",
					originId: "browser-1",
				});

				expect(result).toEqual({
					projectSlug: "test-project",
					model: "gpt-4",
					provider: "openai",
					variant: "fast",
					variants: ["standard", "fast"],
					contextWindow: { contextWindow: "", options: [] },
				});
				expect(
					yield* (yield* ReadQueryEffectTag).getSession("session-1"),
				).toMatchObject({
					model_provider: "openai",
					model_id: "gpt-4",
					variant: "fast",
				});
				expect(orchestrationEngine.bindSession).toHaveBeenCalledWith(
					"session-1",
					"opencode",
				);
				const committed = yield* (yield* EventStoreEffectTag).readAllBySession(
					"session-1",
				);
				expect(committed.map((event) => event.type)).toEqual([
					"session.model_changed",
					"session.context_window_changed",
					"session.variant_changed",
				]);
			}).pipe(
				Effect.scoped,
				Effect.provide(
					WsRpcServerLayer.pipe(
						Layer.provideMerge(
							makeTestHandlerLayer({
								api,
								orchestrationEngine,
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
