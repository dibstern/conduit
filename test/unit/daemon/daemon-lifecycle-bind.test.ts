import { request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { DaemonLifecycleContext } from "../../../src/lib/daemon/daemon-lifecycle.js";
import {
	closeHttpServer,
	createHttpServer,
} from "../../../src/lib/daemon/daemon-lifecycle.js";
import { makeTestTlsCerts } from "../../helpers/tls-cert-fixture.js";

const fixtureCerts = makeTestTlsCerts();

function makeContext(): DaemonLifecycleContext {
	return {
		httpServer: null,
		upgradeServer: null,
		onboardingServer: null,
		clientCount: 0,
		mainPort: 0,
		onboardingPort: null,
		socketPath: "/tmp/conduit-daemon-lifecycle-bind.sock",
		router: {
			async handleRequest(_req, res) {
				res.writeHead(200, { "Content-Type": "text/plain" });
				res.end("ok");
			},
		},
	};
}

/** Listen the way the Keeper link does: on the server the context created. */
async function startTlsServer(ctx: DaemonLifecycleContext): Promise<number> {
	createHttpServer(ctx, { key: fixtureCerts.key, cert: fixtureCerts.cert });
	await new Promise<void>((resolve) =>
		ctx.httpServer?.listen(0, "127.0.0.1", resolve),
	);
	ctx.mainPort = boundAddress(ctx).port;
	return ctx.mainPort;
}

function boundAddress(ctx: DaemonLifecycleContext): AddressInfo {
	const addr = ctx.httpServer?.address();
	if (!addr || typeof addr === "string") {
		throw new Error("HTTP server did not bind to an IP address");
	}
	return addr;
}

function httpsGet(
	port: number,
	path: string,
	agent?: HttpsAgent,
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = httpsRequest(
			{
				hostname: "127.0.0.1",
				port,
				path,
				method: "GET",
				rejectUnauthorized: false,
				agent,
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
			},
		);
		req.on("error", reject);
		req.end();
	});
}

function httpGet(
	port: number,
	path: string,
): Promise<{
	status: number;
	headers: Record<string, string | string[] | undefined>;
}> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: "127.0.0.1",
				port,
				path,
				method: "GET",
			},
			(res) => {
				res.resume();
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, headers: res.headers }),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});
}

describe("createHttpServer in TLS mode", () => {
	it("uses the protocol-detection wrapper in TLS mode and redirects HTTP to the actual port", async () => {
		const ctx = makeContext();
		try {
			const actualPort = await startTlsServer(ctx);

			expect(ctx.upgradeServer).not.toBeNull();
			expect(actualPort).toBe(boundAddress(ctx).port);

			const httpsResponse = await httpsGet(actualPort, "/secure");
			expect(httpsResponse.status).toBe(200);
			expect(httpsResponse.body).toBe("ok");

			const httpResponse = await httpGet(actualPort, "/plain");
			expect(httpResponse.status).toBe(301);
			expect(httpResponse.headers["location"]).toContain(
				`:${actualPort}/plain`,
			);
			expect(httpResponse.headers["location"]).not.toContain(":0/plain");
		} finally {
			await closeHttpServer(ctx);
		}
	});

	it("clears both TLS protocol-detection server handles on close", async () => {
		const ctx = makeContext();

		await startTlsServer(ctx);

		expect(ctx.httpServer).not.toBeNull();
		expect(ctx.upgradeServer).not.toBeNull();

		await closeHttpServer(ctx);

		expect(ctx.httpServer).toBeNull();
		expect(ctx.upgradeServer).toBeNull();
	});

	it("closes idle keep-alive TLS connections instead of waiting for the shutdown timeout", async () => {
		const ctx = makeContext();
		await startTlsServer(ctx);
		const agent = new HttpsAgent({
			keepAlive: true,
			rejectUnauthorized: false,
		});
		try {
			const response = await httpsGet(boundAddress(ctx).port, "/keep", agent);
			expect(response.status).toBe(200);

			const startedAt = Date.now();
			await closeHttpServer(ctx);
			expect(Date.now() - startedAt).toBeLessThan(2_000);
		} finally {
			agent.destroy();
		}
	});
});
