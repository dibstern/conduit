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

/** The request's host without its port, for redirects to the other server. */
function hostBase(req: IncomingMessage): string {
	return (req.headers.host ?? "localhost").replace(/:\d+$/, "");
}

function sendInternalError(res: ServerResponse): void {
	if (res.headersSent) return;
	res.writeHead(500, { "Content-Type": "text/plain" });
	res.end("Internal Server Error");
}

/** Hand each request to the router the context holds. */
function routeRequests(ctx: DaemonLifecycleContext) {
	return (req: IncomingMessage, res: ServerResponse): void => {
		if (!ctx.router) sendInternalError(res);
		else
			ctx.router.handleRequest(req, res).catch((err) => {
				log.error("Request error:", err);
				sendInternalError(res);
			});
	};
}

/**
 * A net.Server on the main port that peeks each connection's first byte:
 * 0x16 (TLS ClientHello) goes to the HTTPS server, anything else to a plain
 * HTTP redirect to https:// on the served port.
 */
function detectProtocol(
	ctx: DaemonLifecycleContext,
	httpsServer: HttpServer,
): HttpServer {
	const httpRedirect = createServer((req, res) => {
		res.writeHead(301, {
			Location: `https://${hostBase(req)}:${ctx.mainPort}${req.url ?? "/"}`,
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
			(buf[0] === 0x16 ? httpsServer : httpRedirect).emit("connection", socket);
		});
	});

	// The net.Server stands in for httpServer for listen/close/address.
	return Object.assign(netServer, {
		closeAllConnections: () => {
			for (const socket of rawSockets) socket.destroy();
		},
	}) as unknown as HttpServer;
}

/**
 * Create the HTTP(S) server, storing it in ctx.httpServer. It listens only once
 * the Keeper link serves it, so redirects read the port it was bound to from ctx.
 * With TLS, the upgrade-capable HTTPS server goes in ctx.upgradeServer.
 */
export function createHttpServer(
	ctx: DaemonLifecycleContext,
	tls?: { key: Buffer; cert: Buffer },
): HttpServer {
	const handler = routeRequests(ctx);
	ctx.upgradeServer = tls
		? createHttpsServer({ key: tls.key, cert: tls.cert }, handler)
		: null;
	ctx.httpServer = ctx.upgradeServer
		? detectProtocol(ctx, ctx.upgradeServer)
		: createServer(handler);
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

/** The CA cert as PEM, read once so requests don't hit disk. */
function loadCaPem(caRootPath: string | null): Promise<Buffer | null> {
	if (!caRootPath) return Promise.resolve(null);
	return readFile(caRootPath).catch(() => {
		log.warn("Onboarding server: CA cert file not readable");
		return null;
	});
}

function sendAttachment(
	res: ServerResponse,
	body: Buffer,
	contentType: string,
	filename: string,
): void {
	res.writeHead(200, {
		"Content-Type": contentType,
		"Content-Disposition": `attachment; filename="${filename}"`,
		"Content-Length": body.length,
	});
	res.end(body);
}

/**
 * Serve DER-encoded .cer with application/x-x509-ca-cert for reliable iOS
 * profile installation. Falls back to PEM.
 */
function sendCaCert(
	res: ServerResponse,
	der: Buffer | null,
	pem: Buffer | null,
): void {
	if (der)
		sendAttachment(res, der, "application/x-x509-ca-cert", "conduit-ca.cer");
	else if (pem)
		sendAttachment(res, pem, "application/x-pem-file", "conduit-ca.pem");
	else {
		res.writeHead(404, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				error: { code: "NOT_FOUND", message: "No CA certificate available" },
			}),
		);
	}
}

/** httpsUrl uses the main port, httpUrl the onboarding port. */
function sendSetupInfo(
	ctx: DaemonLifecycleContext,
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
): void {
	const host = hostBase(req);
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(
		JSON.stringify({
			httpsUrl: `https://${host}:${ctx.mainPort}`,
			httpUrl: `http://${host}:${ctx.onboardingPort}`,
			hasCert: true,
			lanMode: url.searchParams.get("mode") === "lan",
			publicUrl: null,
		} satisfies SetupInfoResponse),
	);
}

async function answerOnboarding(
	ctx: DaemonLifecycleContext,
	deps: OnboardingServerDeps,
	caCertPem: Buffer | null,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<void> {
	const url = new URL(req.url ?? "/", "http://localhost");
	if (req.method === "GET") {
		switch (url.pathname) {
			case "/ca/download":
				return sendCaCert(res, deps.caCertDer, caCertPem);
			case "/setup":
				return serveStaticFile(deps.staticDir, res, "index.html");
			case "/api/setup-info":
				return sendSetupInfo(ctx, req, res, url);
		}
	}
	// Static assets (JS, CSS, etc. for SPA)
	const filePath = url.pathname.slice(1);
	if (filePath && (await tryServeStatic(deps.staticDir, res, filePath))) return;
	res.writeHead(302, {
		Location: `https://${hostBase(req)}:${ctx.mainPort}/setup`,
	});
	res.end();
}

/**
 * Create the HTTP-only onboarding server, storing it in ctx.onboardingServer.
 *
 * Serves: /ca/download, /setup (index.html), /api/setup-info, SPA static assets.
 * Everything else 302-redirects to the HTTPS main server. Its URLs read both
 * served ports from ctx.
 */
export async function createOnboardingServer(
	ctx: DaemonLifecycleContext,
	deps: OnboardingServerDeps,
): Promise<HttpServer> {
	const caCertPem = await loadCaPem(deps.caRootPath);
	const server = createServer((req, res) => {
		answerOnboarding(ctx, deps, caCertPem, req, res).catch((err) => {
			log.error("Onboarding server request error:", err);
			sendInternalError(res);
		});
	});
	ctx.onboardingServer = server;
	return server;
}
