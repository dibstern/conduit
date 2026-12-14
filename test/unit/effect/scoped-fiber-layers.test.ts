import { createServer, type Server } from "node:http";
import { describe, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Layer, Ref, Scope } from "effect";
import { expect } from "vitest";
import { AuthManager } from "../../../src/lib/auth.js";
import { WsRpcError } from "../../../src/lib/contracts/ws-rpc.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import {
	DaemonSettings,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import { makeAuthManagerLive } from "../../../src/lib/domain/server/Layers/auth-middleware.js";
import {
	ProjectRpcContextsTag,
	WebSocketRoutingLive,
} from "../../../src/lib/domain/server/Layers/ws-routing-layer.js";
import { HttpServerRefTag } from "../../../src/lib/domain/server/Services/http-server-ref.js";

import { makeDaemonRpcTestLayer } from "../../helpers/daemon-rpc.js";

const configRefLayer = DaemonSettingsLive(
	makeDaemonConfigFromOptions({ port: 2633 }),
).pipe(
	Layer.provide(Layer.succeed(DaemonConfigFile)({ save: () => Effect.void })),
);

const authLayer = makeAuthManagerLive(
	new AuthManager({ getPinHash: () => null }),
);
// No project resolves here: these tests never open an RPC socket.
const projectRpcContextsLayer = Layer.succeed(ProjectRpcContextsTag)((slug) =>
	Effect.fail(new WsRpcError({ message: `No project "${slug}" in this test` })),
);
const httpServerRefWithServerLayer = Layer.effect(
	HttpServerRefTag,
	Effect.flatMap(
		Effect.sync(() => createServer()),
		(server) => Ref.make<Server | null>(server),
	),
);

describe("WebSocketRoutingLive", () => {
	const wsLayer = WebSocketRoutingLive.pipe(
		Layer.provide(makeDaemonRpcTestLayer()),
		Layer.provide(configRefLayer),
		Layer.provide(httpServerRefWithServerLayer),
		Layer.provide(authLayer),
		Layer.provide(projectRpcContextsLayer),
	);

	it.effect("builds without error", () =>
		Effect.sync(() => {
			expect(true).toBe(true);
		}).pipe(Effect.provide(Layer.fresh(wsLayer))),
	);

	it.effect("resolves all dependency Tags from context", () =>
		Effect.gen(function* () {
			const configRef = yield* DaemonSettings;
			expect(configRef).toBeDefined();
		}).pipe(
			Effect.provide(
				Layer.fresh(wsLayer.pipe(Layer.provideMerge(configRefLayer))),
			),
		),
	);

	it.effect("finalizer runs on scope close without error", () =>
		Effect.gen(function* () {
			const scope = yield* Scope.make();
			yield* Layer.buildWithScope(Layer.fresh(wsLayer), scope);
			yield* Scope.close(scope, Exit.void);
		}),
	);
});

describe("Scoped fiber lifecycle", () => {
	it.effect("Effect.forkScoped fibers are interrupted when scope closes", () =>
		Effect.gen(function* () {
			const wasInterrupted = yield* Deferred.make<void>();
			const fiberStarted = yield* Deferred.make<void>();

			yield* Effect.scoped(
				Effect.gen(function* () {
					yield* Effect.forkScoped(
						Effect.gen(function* () {
							// Signal that fiber has reached the blocking point
							yield* Deferred.succeed(fiberStarted, void 0);
							yield* Effect.never;
						}).pipe(
							Effect.onInterrupt(() =>
								Deferred.succeed(wasInterrupted, void 0),
							),
						),
					);
					// Wait for fiber to start before scope closes
					yield* Deferred.await(fiberStarted);
				}),
			);

			// After Effect.scoped completes, fiber was interrupted
			expect(yield* Deferred.isDone(wasInterrupted)).toBe(true);
		}),
	);

	it.effect("WebSocketRoutingLive scope close tears down cleanly", () =>
		Effect.gen(function* () {
			const layer = Layer.fresh(
				WebSocketRoutingLive.pipe(
					Layer.provide(makeDaemonRpcTestLayer()),
					Layer.provide(configRefLayer),
					Layer.provide(httpServerRefWithServerLayer),
					Layer.provide(authLayer),
					Layer.provide(projectRpcContextsLayer),
				),
			);
			const scope = yield* Scope.make();
			yield* Layer.buildWithScope(layer, scope);
			yield* Scope.close(scope, Exit.void);
		}),
	);
});
