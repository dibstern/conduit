// An expired login: the server rejects every /rpc upgrade until the PIN is entered. Failure ways:
// the sockets keep redialing behind the PIN page; or they stay down once it is left.
import { Effect, Exit, Layer, Scope } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import {
	navigate,
	replaceRoute,
} from "../../../src/lib/frontend/stores/router.svelte.js";
import {
	WsRpcClients,
	WsRpcClientsLayer,
} from "../../../src/lib/frontend/transport/shared-client.js";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("stops dialing on the PIN page and dials again once it is left", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let dials = 0;
	class RejectedWebSocket extends EventTarget {
		readyState = 0;
		constructor() {
			super();
			dials++;
			setTimeout(() => this.close());
		}
		send() {}
		close() {
			this.readyState = 3;
			this.dispatchEvent(new CloseEvent("close", { code: 1006 }));
		}
	}
	vi.stubGlobal("WebSocket", RejectedWebSocket);
	vi.stubGlobal("fetch", async () =>
		Response.json({ hasPin: true, authenticated: false }),
	);
	const scope = Effect.runSync(Scope.make());
	try {
		replaceRoute("/");
		const clients = await Effect.runPromise(
			Layer.buildWithScope(WsRpcClientsLayer, scope),
		);
		await Effect.runPromise(
			Effect.provide(
				Effect.flatMap(WsRpcClients, (shared) => shared.forProject("alpha")),
				clients,
			),
		);
		// The rejected dial itself shows the PIN page.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(location.pathname).toBe("/auth");
		const rejected = dials;
		expect(rejected).toBeGreaterThan(0);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(dials).toBe(rejected);

		navigate("/");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(dials).toBeGreaterThan(rejected);
	} finally {
		await Effect.runPromise(Scope.close(scope, Exit.void));
	}
});
