import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { expect, vi } from "vitest";
import { WsRpcGroup } from "../../../src/lib/contracts/ws-rpc.js";
import { loadGlobalSettings } from "../../../src/lib/daemon/global-settings.js";
import { LoggerTag } from "../../../src/lib/domain/project-services/Services/services.js";
import { getPermissionMode } from "../../../src/lib/domain/project-services/Services/session-manager-permission-mode.js";
import {
	getDefaultPermissionMode,
	makeOverridesStateLive,
} from "../../../src/lib/domain/project-services/Services/session-overrides-state.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ProviderInstanceFailure } from "../../../src/lib/provider/errors.js";
import { ProviderRegistry } from "../../../src/lib/provider/provider-registry.js";
import { WsRpcServerLayer } from "../../../src/lib/server/ws-rpc.js";
import { makeTestClaudeProviderInstance } from "../../helpers/claude-provider-instance.js";
import {
	makeMockConfig,
	makeMockLogger,
	makeTestHandlerLayer,
} from "../../helpers/mock-factories.js";

describe("WsRpcServerLayer SetDefaultPermissionMode", () => {
	it.effect("sets the default permission mode and persists it globally", () => {
		const configDir = mkdtempSync(
			join(tmpdir(), "conduit-rpc-default-permission-mode-"),
		);

		return Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(WsRpcGroup);
			const result = yield* client.SetDefaultPermissionMode({
				projectSlug: "project-a",
				mode: "auto",
				originId: "browser-1",
			});

			expect(result).toEqual({ projectSlug: "project-a", mode: "auto" });
			expect(yield* getDefaultPermissionMode()).toBe("auto");
			expect(loadGlobalSettings(configDir).defaultPermissionMode).toBe("auto");
			// A tab with no session shows the mode a new session would start in.
			const models = yield* client.GetModels({ projectSlug: "project-a" });
			expect(models.permissionMode).toBe("auto");
		}).pipe(
			Effect.scoped,
			Effect.provide(
				WsRpcServerLayer.pipe(
					Layer.provideMerge(
						makeTestHandlerLayer({
							log: makeMockLogger(),
							config: makeMockConfig({ configDir }),
						}),
					),
				),
				{ local: true },
			),
			Effect.ensuring(
				Effect.sync(() => rmSync(configDir, { recursive: true, force: true })),
			),
		);
	});
});

describe("WsRpcServerLayer SwitchPermissionMode", () => {
	it.effect("sets and hydrates the permission mode", () => {
		const claudeInstance = makeTestClaudeProviderInstance({});
		const setSdkPermissionMode = vi
			.spyOn(claudeInstance, "setPermissionModeEffect")
			.mockReturnValue(Effect.void);
		const providerRegistry = new ProviderRegistry([claudeInstance]);
		const persistenceLayer = makePersistenceEffectLayer(
			":memory:",
			"test-project",
		);

		return Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO sessions (id, project_id, provider, title, status, created_at, updated_at)
				VALUES ('session-1', 'test-project', 'claude', 'Switched session', 'idle', 1000, 1000)`;
			const client = yield* RpcTest.makeClient(WsRpcGroup);
			const result = yield* client.SwitchPermissionMode({
				sessionId: "session-1",
				mode: "full",
				originId: "browser-1",
			});

			expect(result).toEqual({ projectSlug: "test-project", mode: "full" });
			expect(yield* getPermissionMode("session-1")).toBe("full");

			const models = yield* client.GetModels({
				sessionId: "session-1",
			});
			expect(models.permissionMode).toBe("full");
			expect(setSdkPermissionMode).toHaveBeenCalledWith("session-1", "full");

			yield* client.SwitchPermissionMode({
				sessionId: "session-1",
				mode: "auto",
				originId: "browser-1",
			});
			expect(setSdkPermissionMode).toHaveBeenLastCalledWith(
				"session-1",
				"auto",
			);
		}).pipe(
			Effect.scoped,
			Effect.provide(
				WsRpcServerLayer.pipe(
					Layer.provideMerge(
						makeTestHandlerLayer({
							providerRegistry,
							persistenceLayer,
							log: makeMockLogger(),
						}),
					),
					Layer.provideMerge(Layer.succeed(LoggerTag)(makeMockLogger())),
					Layer.provideMerge(persistenceLayer),
				),
				{ local: true },
			),
		);
	});

	it.effect("keeps the switched mode across a fresh overrides layer", () => {
		const claudeInstance = makeTestClaudeProviderInstance({});
		vi.spyOn(claudeInstance, "setPermissionModeEffect").mockReturnValue(
			Effect.void,
		);
		const providerRegistry = new ProviderRegistry([claudeInstance]);
		const sessionId = "session-restart";
		const persistenceLayer = makePersistenceEffectLayer(
			":memory:",
			"test-project",
		);

		return Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO sessions (id, project_id, provider, title, status, created_at, updated_at)
				VALUES (${sessionId}, 'test-project', 'claude', 'Restart session', 'idle', 1000, 1000)`;

			const client = yield* RpcTest.makeClient(WsRpcGroup);
			yield* client.SwitchPermissionMode({
				sessionId,
				mode: "auto",
				originId: "browser-1",
			});

			// A restart starts from empty memory; the session row still names the mode.
			const restartedMode = yield* getPermissionMode(sessionId).pipe(
				Effect.provide(Layer.fresh(makeOverridesStateLive())),
			);

			expect(restartedMode).toBe("auto");
		}).pipe(
			Effect.scoped,
			Effect.provide(
				WsRpcServerLayer.pipe(
					Layer.provideMerge(
						makeTestHandlerLayer({
							providerRegistry,
							log: makeMockLogger(),
							persistenceLayer,
						}),
					),
					Layer.provideMerge(Layer.succeed(LoggerTag)(makeMockLogger())),
					Layer.provideMerge(persistenceLayer),
				),
				{ local: true },
			),
		);
	});

	it.effect(
		"leaves the stored mode unchanged when the live query rejects the update",
		() => {
			const claudeInstance = makeTestClaudeProviderInstance({});
			vi.spyOn(claudeInstance, "setPermissionModeEffect").mockReturnValue(
				Effect.fail(
					new ProviderInstanceFailure({
						providerId: "claude",
						operation: "set permission mode",
						cause: new Error("SDK rejected permission mode"),
					}),
				),
			);
			const providerRegistry = new ProviderRegistry([claudeInstance]);
			const sessionId = "session-1";
			const persistenceLayer = makePersistenceEffectLayer(
				":memory:",
				"test-project",
			);

			return Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`
					INSERT INTO sessions (
						id, project_id, provider, title, status, permission_mode, created_at, updated_at
					)
					VALUES (
						${sessionId}, 'test-project', 'claude', 'Rejected switch', 'idle', 'ask', 1000, 1000
					)`;

				const client = yield* RpcTest.makeClient(WsRpcGroup);
				const result = yield* Effect.result(
					client.SwitchPermissionMode({
						sessionId,
						mode: "full",
						originId: "browser-1",
					}),
				);

				expect(result._tag).toBe("Failure");
				if (result._tag === "Failure") {
					expect(result.failure.message).toContain(
						"SDK rejected permission mode",
					);
				}
				expect(yield* getPermissionMode(sessionId)).toBe("ask");
				const rows = yield* sql<{ readonly permission_mode: string | null }>`
					SELECT permission_mode FROM sessions WHERE id = ${sessionId}`;
				expect(rows).toHaveLength(1);
				expect(rows[0]?.permission_mode).toBe("ask");
			}).pipe(
				Effect.scoped,
				Effect.provide(
					WsRpcServerLayer.pipe(
						Layer.provideMerge(
							makeTestHandlerLayer({
								providerRegistry,
								log: makeMockLogger(),
								persistenceLayer,
							}),
						),
						Layer.provideMerge(Layer.succeed(LoggerTag)(makeMockLogger())),
						Layer.provideMerge(persistenceLayer),
					),
					{ local: true },
				),
			);
		},
	);
});
