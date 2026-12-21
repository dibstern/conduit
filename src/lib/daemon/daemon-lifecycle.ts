// Daemon Lifecycle (extracted from Daemon)
// Standalone functions for HTTP server lifecycle management,
// parameterized by a DaemonLifecycleContext so they can be tested and
// composed independently.

import { readFile } from "node:fs/promises";
import {
	createServer,
	type Server as HttpServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer, type Socket } from "node:net";
import { createLogger } from "../logger.js";
import { serveStaticFile, tryServeStatic } from "../server/static-files.js";
import type { SetupInfoResponse } from "../shared-types.js";

const SHUTDOWN_TIMEOUT_MS = 5_000;
const log = createLogger("daemon");

// Mutable context so lifecycle functions can store server references back.

export interface DaemonLifecycleContext {
	httpServer: HttpServer | null;
	/** HTTP-only onboarding server on port+1 (only when TLS is active). */
	onboardingServer: HttpServer | null;
	/**
	 * When protocol detection is active (TLS mode), a net.Server listens on
	 * the port and routes connections. The inner HTTPS server that handles
	 * WebSocket upgrades is stored here. Falls back to httpServer when null.
	 */
	upgradeServer: HttpServer | null;
	/** The ports the servers are bound to, once served: 0 and null until then. */
	mainPort: number;
	onboardingPort: number | null;
	clientCount: number;
	socketPath: string;
	router: {
		handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
	} | null;
}

/**
 * Create the HTTP(S) server, storing it in ctx.httpServer. It listens only once
 * the Keeper link serves it, so redirects read the port it was bound to from ctx.
 */
export function createHttpServer(
	ctx: DaemonLifecycleContext,
	tls?: { key: Buffer; cert: Buffer },
): HttpServer {
	const handler = (req: IncomingMessage, res: ServerResponse) => {
		const router = ctx.router;
		if (!router) {
			res.writeHead(500, { "Content-Type": "text/plain" });
			res.end("Internal Server Error");
			return;
		}
		router.handleRequest(req, res).catch((err) => {
			log.error("Request error:", err);
			if (!res.headersSent) {
				res.writeHead(500, { "Content-Type": "text/plain" });
				res.end("Internal Server Error");
			}
		});
	};

	if (tls) {
		// A net.Server listens on the port. Each connection's first byte
		// is peeked: 0x16 (TLS ClientHello) → HTTPS server, otherwise →
		// plain HTTP redirect to https://.
		const httpsServer = createHttpsServer(
			{ key: tls.key, cert: tls.cert },
			handler,
		);
		ctx.upgradeServer = httpsServer;

		// Lightweight HTTP redirect handler for plain-HTTP connections
		const httpRedirect = createServer((req, res) => {
			const host = req.headers.host ?? `localhost:${ctx.mainPort}`;
			const hostBase = host.replace(/:\d+$/, "");
			res.writeHead(301, {
				Location: `https://${hostBase}:${ctx.mainPort}${req.url ?? "/"}`,
			});
			res.end();
		});

		// net.Server has no closeAllConnections, and the HTTPS server's own
		// closeAllConnections cannot reach the raw sockets handed to it, so an
		// idle keep-alive connection would hold close() open until the client
		// hung up (or SHUTDOWN_TIMEOUT_MS). Track the raw sockets and destroy
		// them ourselves.
		const rawSockets = new Set<Socket>();
		const netServer = createNetServer((socket) => {
			rawSockets.add(socket);
			socket.once("close", () => rawSockets.delete(socket));
			socket.once("readable", () => {
				const buf: Buffer | null = socket.read(1);
				if (buf === null) return;
				socket.unshift(buf);

				if (buf[0] === 0x16) {
					// TLS ClientHello → route to HTTPS
					httpsServer.emit("connection", socket);
				} else {
					// Plain HTTP → route to redirect handler
					httpRedirect.emit("connection", socket);
				}
			});
		});

		// Store the net.Server as httpServer for listen/close/address.
		// The upgrade-capable HTTPS server is in ctx.upgradeServer.
		ctx.httpServer = Object.assign(netServer, {
			closeAllConnections: () => {
				for (const socket of rawSockets) socket.destroy();
			},
		}) as unknown as HttpServer;
	} else {
		ctx.httpServer = createServer(handler);
		ctx.upgradeServer = null;
	}

	return ctx.httpServer;
}

export function closeServerHandle(server: HttpServer): Promise<void> {
	return new Promise((resolve) => {
		try {
			server.closeIdleConnections?.();
			server.closeAllConnections?.();
		} catch {
			// Best-effort drain before close.
		}

		if (!server.listening) {
			resolve();
			return;
		}

		const timeout = setTimeout(() => {
			resolve();
		}, SHUTDOWN_TIMEOUT_MS);

		try {
			server.close(() => {
				clearTimeout(timeout);
				resolve();
			});
		} catch {
			clearTimeout(timeout);
			resolve();
		}
	});
}

/** Gracefully close the HTTP server. */
export function closeHttpServer(ctx: DaemonLifecycleContext): Promise<void> {
	return new Promise((resolve) => {
		const httpServer = ctx.httpServer;
		const upgradeServer = ctx.upgradeServer;
		if (!httpServer && !upgradeServer) {
			resolve();
			return;
		}

		const closes = [
			httpServer ? closeServerHandle(httpServer) : Promise.resolve(),
			upgradeServer && upgradeServer !== httpServer
				? closeServerHandle(upgradeServer)
				: Promise.resolve(),
		];
		Promise.all(closes).then(() => {
			ctx.httpServer = null;
			ctx.upgradeServer = null;
			resolve();
		});
	});
}

// Onboarding Server (HTTP-only, port+1)

export interface OnboardingServerDeps {
	caRootPath: string | null;
	/** Pre-converted DER-encoded CA cert for iOS-friendly download. */
	caCertDer: Buffer | null;
	staticDir: string;
}

/**
 * Create the HTTP-only onboarding server, storing it in ctx.onboardingServer.
 *
 * Serves: /ca/download, /setup (index.html), /api/setup-info, SPA static assets.
 * Everything else 302-redirects to the HTTPS main server. Its URLs read both
 * served ports from ctx.
 */
export function createOnboardingServer(
	ctx: DaemonLifecycleContext,
	deps: OnboardingServerDeps,
): Promise<HttpServer> {
	// Pre-read CA cert (if available) so we don't hit disk per request.
	// DER format preferred (passed in from ensureCerts), PEM as fallback.
	const caCertDer = deps.caCertDer;
	let caCertPem: Buffer | null = null;
	const loadCaCert = deps.caRootPath
		? readFile(deps.caRootPath)
				.then((buf) => {
					caCertPem = buf;
				})
				.catch(() => {
					log.warn("Onboarding server: CA cert file not readable");
				})
		: Promise.resolve();

	return loadCaCert.then(() => {
		const server = createServer(async (req, res) => {
			const url = new URL(
				req.url ?? "/",
				`http://${req.headers.host ?? "localhost"}`,
			);
			const pathname = url.pathname;

			try {
				// Serve DER-encoded .cer with application/x-x509-ca-cert
				// for reliable iOS profile installation. Falls back to PEM.
				if (pathname === "/ca/download" && req.method === "GET") {
					if (caCertDer) {
						res.writeHead(200, {
							"Content-Type": "application/x-x509-ca-cert",
							"Content-Disposition": 'attachment; filename="conduit-ca.cer"',
							"Content-Length": caCertDer.length,
						});
						res.end(caCertDer);
						return;
					}
					if (caCertPem) {
						res.writeHead(200, {
							"Content-Type": "application/x-pem-file",
							"Content-Disposition": 'attachment; filename="conduit-ca.pem"',
							"Content-Length": caCertPem.length,
						});
						res.end(caCertPem);
						return;
					}
					res.writeHead(404, {
						"Content-Type": "application/json",
					});
					res.end(
						JSON.stringify({
							error: {
								code: "NOT_FOUND",
								message: "No CA certificate available",
							},
						}),
					);
					return;
				}

				if (pathname === "/setup" && req.method === "GET") {
					await serveStaticFile(deps.staticDir, res, "index.html");
					return;
				}

				if (pathname === "/api/setup-info" && req.method === "GET") {
					const lanMode = url.searchParams.get("mode") === "lan";
					const host = req.headers.host ?? `localhost:${ctx.onboardingPort}`;
					const hostBase = host.replace(/:\d+$/, "");
					// httpsUrl uses the MAIN port, httpUrl uses the ONBOARDING port
					const httpsUrl = `https://${hostBase}:${ctx.mainPort}`;
					const httpUrl = `http://${hostBase}:${ctx.onboardingPort}`;
					res.writeHead(200, {
						"Content-Type": "application/json",
					});
					res.end(
						JSON.stringify({
							httpsUrl,
							httpUrl,
							hasCert: true,
							lanMode,
							publicUrl: null,
						} satisfies SetupInfoResponse),
					);
					return;
				}

				// Static assets (JS, CSS, etc. for SPA)
				const filePath = pathname.startsWith("/")
					? pathname.slice(1)
					: pathname;
				if (filePath && (await tryServeStatic(deps.staticDir, res, filePath))) {
					return;
				}

				const redirectHost =
					req.headers.host ?? `localhost:${ctx.onboardingPort}`;
				const redirectHostBase = redirectHost.replace(/:\d+$/, "");
				res.writeHead(302, {
					Location: `https://${redirectHostBase}:${ctx.mainPort}/setup`,
				});
				res.end();
			} catch (err) {
				log.error("Onboarding server request error:", err);
				if (!res.headersSent) {
					res.writeHead(500, {
						"Content-Type": "text/plain",
					});
					res.end("Internal Server Error");
				}
			}
		});
		ctx.onboardingServer = server;
		return server;
	});
}
