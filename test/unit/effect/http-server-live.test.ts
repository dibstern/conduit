import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer, type Scope } from "effect";
import { expect } from "vitest";
import type { DaemonLifecycleContext } from "../../../src/lib/daemon/daemon-lifecycle.js";
import {
	HttpServersLive,
	ServeLive,
} from "../../../src/lib/domain/daemon/Layers/daemon-layers.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { TailscaleCliLive } from "../../../src/lib/domain/daemon/Layers/tailscale-serve-layer.js";
import {
	EnsureCertsTag,
	TlsCertLive,
	TlsCertTag,
} from "../../../src/lib/domain/daemon/Layers/tls-cert-layer.js";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import { DaemonLifecycleContextTag } from "../../../src/lib/domain/daemon/Services/daemon-lifecycle-context.js";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import { selfListen } from "../../../src/lib/domain/daemon/Services/keeper-link.js";
import { DaemonHttpRequestHandlerTag } from "../../../src/lib/domain/server/Layers/http-router-layer.js";
import { HttpServerRefLive } from "../../../src/lib/domain/server/Services/http-server-ref.js";
import { makeTestTlsCerts } from "../../helpers/tls-cert-fixture.js";

const fixtureCerts = makeTestTlsCerts();

const baseConfig: DaemonSettings = {
	port: 0,
	host: "127.0.0.1",
	pinHash: null,
	tlsEnabled: false,
	debug: false,
	keepAwake: false,
	keepAwakeCommand: undefined,
	keepAwakeArgs: undefined,
	shuttingDown: false,
	startTime: Date.now(),
	hostExplicit: false,
};

const settingsLayer = (config: DaemonSettings) =>
	DaemonSettingsLive(config).pipe(
		Layer.provide(Layer.succeed(DaemonConfigFile)({ save: () => Effect.void })),
	);

const NullTlsLayer = Layer.succeed(TlsCertTag)({
	certs: null,
	caRootPath: null,
	caCertDer: null,
	caCertPem: null,
});

function makeContext(): DaemonLifecycleContext {
	return {
		httpServer: null,
		upgradeServer: null,
		onboardingServer: null,
		clientCount: 0,
		mainPort: 0,
		onboardingPort: null,
		socketPath: "/tmp/conduit-http-server-live.sock",
		router: null,
	};
}

/** The daemon's HTTP endpoints over ctx, listening on their own. */
const httpServers = (ctx: DaemonLifecycleContext, staticDir = "/nonexistent") =>
	ServeLive.pipe(
		Layer.provideMerge(HttpServersLive(staticDir)),
		Layer.provide(TailscaleCliLive),
		Layer.provide(Layer.succeed(DaemonLifecycleContextTag)(ctx)),
		Layer.provide(selfListen(ctx.socketPath)),
		Layer.provide(HttpServerRefLive),
		Layer.provide(TestRequestHandlerLive),
	);

const TestRequestHandlerLive = Layer.succeed(DaemonHttpRequestHandlerTag)({
	async handleRequest(_req, res) {
		res.writeHead(200, { "Content-Type": "text/plain" });
		res.end("ok");
	},
});

function boundAddress(ctx: DaemonLifecycleContext): AddressInfo {
	const addr = ctx.httpServer?.address();
	if (!addr || typeof addr === "string") {
		throw new Error("HTTP server did not bind to an IP address");
	}
	return addr;
}

function onboardingPort(ctx: DaemonLifecycleContext): number {
	const addr = ctx.onboardingServer?.address();
	if (!addr || typeof addr === "string") {
		throw new Error("Onboarding server did not bind to an IP address");
	}
	return addr.port;
}

function httpGet(
	port: number,
	path: string,
): Promise<{
	status: number;
	body: Buffer;
	headers: Record<string, string | string[] | undefined>;
}> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		const req = httpRequest(
			{
				hostname: "127.0.0.1",
				port,
				path,
				method: "GET",
			},
			(res) => {
				res.on("data", (chunk: Buffer) => {
					chunks.push(chunk);
				});
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						body: Buffer.concat(chunks),
						headers: res.headers,
					}),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});
}

function makeStaticDir(): string {
	return mkdtempSync(join(tmpdir(), "conduit-http-server-live-"));
}

function withStaticDir<A, E, R>(
	use: (staticDir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | Scope.Scope> {
	return Effect.acquireRelease(Effect.sync(makeStaticDir), (staticDir) =>
		Effect.sync(() => rmSync(staticDir, { recursive: true, force: true })),
	).pipe(Effect.flatMap(use));
}

function activeTlsLayer(caCertDer: Buffer | null = null) {
	return Layer.succeed(TlsCertTag)({
		certs: fixtureCerts,
		caRootPath: null,
		caCertDer,
		caCertPem: null,
	});
}

describe("HttpServersLive", () => {
	it.effect("binds to the host from DaemonSettings", () => {
		const ctx = makeContext();
		const testLayer = httpServers(ctx).pipe(
			Layer.provideMerge(settingsLayer({ ...baseConfig, host: "127.0.0.1" })),
			Layer.provide(NullTlsLayer),
		);

		return Effect.sync(() => {
			const addr = boundAddress(ctx);
			expect(addr.address).toBe("127.0.0.1");
			expect(addr.port).toBeGreaterThan(0);
			expect(ctx.onboardingServer).toBeNull();
		}).pipe(Effect.provide(Layer.fresh(testLayer)));
	});

	it.effect("writes the actual bound port back to the settings", () => {
		const ctx = makeContext();
		const testLayer = httpServers(ctx).pipe(
			Layer.provideMerge(settingsLayer(baseConfig)),
			Layer.provide(NullTlsLayer),
		);

		return Effect.gen(function* () {
			const config = yield* (yield* DaemonSettings).get;
			expect(config.port).toBe(boundAddress(ctx).port);
			expect(ctx.mainPort).toBe(config.port);
			expect(config.port).toBeGreaterThan(0);
		}).pipe(Effect.provide(Layer.fresh(testLayer)));
	});

	it.effect(
		"uses real TlsCertLive handoff and binds TLS to 0.0.0.0 when host was not explicit",
		() => {
			const ctx = makeContext();
			const configLayer = settingsLayer({
				...baseConfig,
				host: "127.0.0.1",
				tlsEnabled: true,
				hostExplicit: false,
			});
			const ensureCertsLayer = Layer.succeed(EnsureCertsTag)({
				ensureCerts: () => Effect.succeed(fixtureCerts),
			});
			const tlsLayer = TlsCertLive("/tmp/conduit-http-server-live").pipe(
				Layer.provideMerge(configLayer),
				Layer.provide(ensureCertsLayer),
			);
			const testLayer = httpServers(ctx).pipe(Layer.provideMerge(tlsLayer));

			return Effect.gen(function* () {
				const config = yield* (yield* DaemonSettings).get;
				expect(config.host).toBe("0.0.0.0");
				expect(boundAddress(ctx).address).toBe("0.0.0.0");
				expect(ctx.upgradeServer).not.toBeNull();
			}).pipe(Effect.provide(Layer.fresh(testLayer)));
		},
	);

	it.effect(
		"serves CA DER material from TlsCertTag on the onboarding port",
		() =>
			withStaticDir((staticDir) => {
				const ctx = makeContext();
				const caPayload = Buffer.from("test-ca-der");
				const testLayer = httpServers(ctx, staticDir).pipe(
					Layer.provideMerge(settingsLayer(baseConfig)),
					Layer.provide(activeTlsLayer(caPayload)),
				);

				return Effect.gen(function* () {
					expect(ctx.upgradeServer).not.toBeNull();
					expect(ctx.onboardingPort).toBe(onboardingPort(ctx));
					const response = yield* Effect.promise(() =>
						httpGet(onboardingPort(ctx), "/ca/download"),
					);
					expect(response.status).toBe(200);
					expect(response.body).toEqual(caPayload);
					expect(response.headers["content-type"]).toBe(
						"application/x-x509-ca-cert",
					);
				}).pipe(Effect.provide(Layer.fresh(testLayer)));
			}),
	);

	it.effect(
		"reports the main port it got in setup-info when started on port 0",
		() =>
			withStaticDir((staticDir) => {
				const ctx = makeContext();
				const testLayer = httpServers(ctx, staticDir).pipe(
					Layer.provideMerge(
						settingsLayer({ ...baseConfig, tlsEnabled: true }),
					),
					Layer.provide(activeTlsLayer()),
				);

				return Effect.gen(function* () {
					const mainPort = boundAddress(ctx).port;
					const response = yield* Effect.promise(() =>
						httpGet(onboardingPort(ctx), "/api/setup-info"),
					);
					const body = JSON.parse(response.body.toString("utf8")) as {
						httpsUrl: string;
					};

					expect(response.status).toBe(200);
					expect(body.httpsUrl).toContain(`:${mainPort}`);
					expect(body.httpsUrl).not.toContain(":0");
				}).pipe(Effect.provide(Layer.fresh(testLayer)));
			}),
	);
});
