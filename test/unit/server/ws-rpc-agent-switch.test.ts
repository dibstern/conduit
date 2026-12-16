import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { WsRpcGroup } from "../../../src/lib/contracts/ws-rpc.js";
import { AgentServiceTag } from "../../../src/lib/domain/project-services/Services/agent-service.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { WsRpcServerLayer } from "../../../src/lib/server/ws-rpc.js";
import { makeTestHandlerLayer } from "../../helpers/mock-factories.js";

describe("WsRpcServerLayer SwitchAgent", () => {
	it.effect("sets the active agent for the requested session", () =>
		Effect.gen(function* () {
			yield* (yield* ProjectionRunnerEffectTag).recover();
			yield* (yield* SqlClient.SqlClient)`INSERT INTO sessions (id, provider, title, created_at, updated_at)
				VALUES ('session-1', 'opencode', 'Stored session', 1, 1)`;
			const client = yield* RpcTest.makeClient(WsRpcGroup);
			yield* client.SwitchAgent({
				sessionId: "session-1",
				agentId: "plan",
				originId: "browser-1",
			});

			const agentService = yield* AgentServiceTag;
			const active = yield* agentService.getActiveAgent("session-1");
			expect(active).toBe("plan");
		}).pipe(
			Effect.scoped,
			Effect.provide(
				WsRpcServerLayer.pipe(Layer.provideMerge(makeTestHandlerLayer())),
				{ local: true },
			),
		),
	);
});
