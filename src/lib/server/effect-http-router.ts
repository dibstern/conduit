// Effect-based HTTP router using @effect/platform. This is the production HTTP
// route graph for the daemon; Node's request callback
// only delegates into the handler built from this router.
//
// Routes:
//   GET  /health, /api/status     — health check
//   GET  /info                    — version info
//   GET  /api/projects            — liveness probe (daemon lifecycle and HTTP router tests)
//   GET  /p/:slug/attachments/:hash — authenticated immutable attachment bytes
//   GET  /p/:slug/pages/:hash/:build — authenticated sandboxed page, wrapped for this build
//   GET  /api/push/vapid-key      — VAPID public key
//   POST /api/push/subscribe      — push subscription
//   POST /api/push/unsubscribe    — push unsubscription
//   GET  /api/setup-info          — setup/onboarding info
//   GET  /ca/download             — CA certificate download
//   GET  /auth, /setup, /, /s/*, /p/* — SPA/static entry routes
//   POST /mcp                     — MCP for outside agents, bearer token only (mcp-route.ts)

import { readFile } from "node:fs/promises";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { ByteSize, Context, Effect, Layer, Option, Schema } from "effect";
import {
	HttpIncomingMessage,
	HttpRouter,
	HttpServerRequest,
	HttpServerResponse,
} from "effect/http";
import type { HttpBodyError } from "effect/http/HttpBody";
import { PAGE_ROUTE_HEADERS } from "../contracts/page-constants.js";
import {
	EnvironmentAccessTag,
	servedHost,
} from "../domain/daemon/Layers/environment-access-layer.js";
import {
	AuthManagerTag,
	authRoute,
	authStatusRoute,
	withAuthGate,
} from "../domain/server/Layers/auth-middleware.js";
import { serveStaticFile } from "../domain/server/Services/static-file-handler.js";
import { SERVER_BUILD_ID } from "../env.js";
import { wrapPage } from "../page/wrap-page.js";
import type { AttachmentStore } from "../persistence/attachment-store.js";
import type {
	ApiError,
	DashboardProjectResponse,
	HealthResponse,
	InfoResponse,
	ProjectStatusResponse,
	ProjectsListResponse,
	PushOkResponse,
	SetupInfoResponse,
	VapidKeyResponse,
} from "../shared-types.js";
import { getVersion } from "../version.js";
import {
	type PairedAccess,
	pairingPaths,
	parseResource,
} from "./environment-access.js";
import { isOwnOrigin } from "./http-utils.js";
import { mcpHandler } from "./mcp-route.js";

// Service Tags (dependency injection)
// Each tag represents a capability the router needs. Concrete implementations
// are provided via Effect Layers when the router is wired into the server.

/** Project data provider — returns the current project list. */
export interface RouterProjectInfo {
	slug: string;
	folders: readonly [string, ...string[]];
	title: string;
	status?: "registering" | "ready" | "error";
	error?: string;
	clients?: number;
	sessions?: number;
	isProcessing?: boolean;
}

export class ProjectsProvider extends Context.Service<
	ProjectsProvider,
	{ readonly getProjects: () => Effect.Effect<RouterProjectInfo[]> }
>()("ProjectsProvider") {}

export type HttpAttachmentReader = (
	slug: string,
	hash: string,
) => ReturnType<AttachmentStore["get"]>;

export class AttachmentsProvider extends Context.Service<
	AttachmentsProvider,
	{ readonly read: HttpAttachmentReader }
>()("AttachmentsProvider") {}

/** Health response provider — optionally overridden by daemon mode. */
export class HealthProvider extends Context.Service<
	HealthProvider,
	{ readonly getHealthResponse: () => Effect.Effect<object> }
>()("HealthProvider") {}

/** Push notification manager — may not be available. */
export class PushProvider extends Context.Service<
	PushProvider,
	{
		readonly getPublicKey: () => string | undefined;
		readonly addSubscription: (endpoint: string, subscription: unknown) => void;
		readonly removeSubscription: (endpoint: string) => void;
	}
>()("PushProvider") {}

/** CA certificate provider — may not be available. */
export class CaCertProvider extends Context.Service<
	CaCertProvider,
	{
		readonly caCertDer: Buffer | undefined;
		readonly caRootPath: string | undefined;
	}
>()("CaCertProvider") {}

/** Setup info provider — exposes server connectivity details. */
export class SetupInfoProvider extends Context.Service<
	SetupInfoProvider,
	{
		readonly getPort: () => Effect.Effect<number>;
		readonly getIsTls: () => Effect.Effect<boolean>;
		/** The Tailscale Serve URL, or null when serve mode is off. */
		readonly getPublicUrl: () => Effect.Effect<string | null>;
	}
>()("SetupInfoProvider") {}

function serializeProject(p: RouterProjectInfo): DashboardProjectResponse {
	return {
		slug: p.slug,
		path: p.folders[0],
		title: p.title || "",
		status: p.status ?? "ready",
		...(p.error != null && { error: p.error }),
		sessions: p.sessions ?? 0,
		clients: p.clients ?? 0,
		isProcessing: p.isProcessing ?? false,
	};
}

/** Build a JSON error response with the standard ApiError envelope. */
function jsonError(
	status: number,
	code: string,
	message: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, HttpBodyError> {
	return HttpServerResponse.json(
		{
			error: { code, message },
		} satisfies ApiError,
		{ status },
	);
}

const PushSubscribeBody = Schema.Struct({
	subscription: Schema.Struct({
		endpoint: Schema.String,
		keys: Schema.optional(
			Schema.Struct({
				p256dh: Schema.optional(Schema.String),
				auth: Schema.optional(Schema.String),
			}),
		),
	}),
});

const PushUnsubscribeBody = Schema.Struct({
	endpoint: Schema.String,
});

/** GET /health, GET /api/status */
const healthHandler = Effect.gen(function* () {
	const { getProjects } = yield* ProjectsProvider;
	// The standalone router omits daemon health details.
	const maybeHealth = yield* Effect.serviceOption(HealthProvider);

	const body = Option.isSome(maybeHealth)
		? yield* maybeHealth.value.getHealthResponse()
		: ({
				ok: true,
				projects: (yield* getProjects()).length,
				uptime: process.uptime(),
			} satisfies HealthResponse);

	return yield* HttpServerResponse.json(body);
});

/** GET /info; buildId lets a stale tab check the build without RPC. */
const infoHandler = Effect.gen(function* () {
	return yield* HttpServerResponse.json({
		version: getVersion(),
		buildId: SERVER_BUILD_ID,
	} satisfies InfoResponse);
});

/**
 * GET /api/projects remains only as a liveness probe. Callers are the daemon
 * lifecycle integration flow and the HTTP router/server unit tests; browser
 * project lists use daemon RPC.
 */
const projectsHandler = Effect.gen(function* () {
	const { getProjects } = yield* ProjectsProvider;
	const projects = yield* getProjects();

	return yield* HttpServerResponse.json({
		projects: projects.map(serializeProject),
		version: getVersion(),
	} satisfies ProjectsListResponse);
});

/** GET /api/push/vapid-key */
const vapidKeyHandler = Effect.gen(function* () {
	// PushProvider is omitted when push notifications are disabled.
	const maybePush = yield* Effect.serviceOption(PushProvider);

	if (Option.isSome(maybePush)) {
		const publicKey = maybePush.value.getPublicKey();
		if (publicKey) {
			return yield* HttpServerResponse.json({
				publicKey,
			} satisfies VapidKeyResponse);
		}
	}

	return yield* jsonError(
		404,
		"NOT_AVAILABLE",
		"Push notifications not available",
	);
});

/** POST /api/push/subscribe */
const pushSubscribeHandler = Effect.gen(function* () {
	// PushProvider is omitted when push notifications are disabled.
	const maybePush = yield* Effect.serviceOption(PushProvider);

	if (Option.isNone(maybePush)) {
		return yield* jsonError(
			404,
			"NOT_AVAILABLE",
			"Push notifications not available",
		);
	}

	const push = maybePush.value;
	const body = yield* HttpServerRequest.schemaBodyJson(PushSubscribeBody);

	push.addSubscription(body.subscription.endpoint, body.subscription);
	return yield* HttpServerResponse.json({ ok: true } satisfies PushOkResponse);
});

/** GET /ca/download */
const caDownloadHandler = Effect.gen(function* () {
	// The HTTP router omits CaCertProvider when no CA certificate exists.
	const maybeCa = yield* Effect.serviceOption(CaCertProvider);

	if (Option.isNone(maybeCa)) {
		return yield* jsonError(404, "NOT_FOUND", "No CA certificate available");
	}

	const ca = maybeCa.value;

	// Prefer DER-encoded .cer for iOS compatibility
	if (ca.caCertDer) {
		return HttpServerResponse.uint8Array(new Uint8Array(ca.caCertDer), {
			status: 200,
			headers: {
				"content-type": "application/x-x509-ca-cert",
				"content-disposition": 'attachment; filename="conduit-ca.cer"',
			},
		});
	}

	// Fallback to PEM from disk
	const caPath = ca.caRootPath;
	if (!caPath) {
		return yield* jsonError(404, "NOT_FOUND", "No CA certificate available");
	}

	const pem = yield* Effect.tryPromise({
		try: () => readFile(caPath),
		catch: () => new Error("Failed to read CA certificate"),
	});

	return HttpServerResponse.uint8Array(new Uint8Array(pem), {
		status: 200,
		headers: {
			"content-type": "application/x-pem-file",
			"content-disposition": 'attachment; filename="conduit-ca.pem"',
		},
	});
});

/** POST /api/push/unsubscribe */
const pushUnsubscribeHandler = Effect.gen(function* () {
	// PushProvider is omitted when push notifications are disabled.
	const maybePush = yield* Effect.serviceOption(PushProvider);

	if (Option.isNone(maybePush)) {
		return yield* jsonError(
			404,
			"NOT_AVAILABLE",
			"Push notifications not available",
		);
	}

	const push = maybePush.value;
	const body = yield* HttpServerRequest.schemaBodyJson(PushUnsubscribeBody);

	push.removeSubscription(body.endpoint);
	return yield* HttpServerResponse.json({ ok: true } satisfies PushOkResponse);
});

/** GET /api/setup-info */
const setupInfoHandler = Effect.gen(function* () {
	const setup = yield* SetupInfoProvider;
	const port = yield* setup.getPort();
	const isTls = yield* setup.getIsTls();
	const publicUrl = yield* setup.getPublicUrl();
	const request = yield* HttpServerRequest.HttpServerRequest;
	const hostHeader = request.headers["host"] ?? `localhost:${port}`;
	const hostBase = hostHeader.replace(/:\d+$/, "");
	const httpsUrl = `https://${hostBase}:${port}`;
	const httpUrl = `http://${hostBase}:${port}`;

	// Check for ?mode=lan query parameter
	const url = new URL(request.url, `http://${hostHeader}`);
	const lanMode = url.searchParams.get("mode") === "lan";

	return yield* HttpServerResponse.json({
		httpsUrl,
		httpUrl,
		hasCert: isTls,
		lanMode,
		publicUrl,
	} satisfies SetupInfoResponse);
});

const authPageHandler = serveStaticFile("/index.html");
const setupPageHandler = serveStaticFile("/index.html");

const rootHandler = serveStaticFile("/index.html");

const attachmentHandler = Effect.gen(function* () {
	const params = yield* HttpRouter.params;
	const hash = params["hash"];
	if (!hash || !/^[a-f0-9]{64}$/.test(hash))
		return yield* jsonError(404, "NOT_FOUND", "Attachment not found");
	const attachments = yield* Effect.serviceOption(AttachmentsProvider);
	if (Option.isNone(attachments))
		return yield* jsonError(404, "NOT_FOUND", "Attachment not found");
	return yield* attachments.value.read(params["slug"] ?? "", hash).pipe(
		Effect.map(({ bytes, mime }) =>
			HttpServerResponse.uint8Array(bytes, {
				contentType: mime,
				headers: {
					"Cache-Control": "private, max-age=31536000, immutable",
					"X-Content-Type-Options": "nosniff",
					"Content-Security-Policy": "sandbox",
					"Content-Disposition": mime.startsWith("image/")
						? "inline"
						: "attachment",
				},
			}),
		),
		Effect.catchTag("AttachmentMissing", () =>
			jsonError(404, "NOT_FOUND", "Attachment not found"),
		),
	);
});

const pageHandler = Effect.gen(function* () {
	const params = yield* HttpRouter.params;
	const hash = params["hash"];
	const attachments = yield* Effect.serviceOption(AttachmentsProvider);
	// Another build's URL must miss: its cached copy carries that build's wrap.
	if (
		!hash ||
		!/^[a-f0-9]{64}$/.test(hash) ||
		params["build"] !== SERVER_BUILD_ID ||
		Option.isNone(attachments)
	)
		return yield* jsonError(404, "NOT_FOUND", "Page not found");
	return yield* attachments.value.read(params["slug"] ?? "", hash).pipe(
		Effect.flatMap(({ bytes, mime }: { bytes: Uint8Array; mime: string }) =>
			mime === "text/html"
				? Effect.succeed(
						HttpServerResponse.text(wrapPage(new TextDecoder().decode(bytes)), {
							contentType: "text/html; charset=utf-8",
							headers: PAGE_ROUTE_HEADERS,
						}),
					)
				: jsonError(404, "NOT_FOUND", "Page not found"),
		),
		Effect.catchTag("AttachmentMissing", () =>
			jsonError(404, "NOT_FOUND", "Page not found"),
		),
	);
});

const projectRouteHandler = Effect.gen(function* () {
	const params = yield* HttpRouter.params;
	const rawSlug = params["slug"];
	if (!rawSlug) return yield* jsonError(400, "BAD_REQUEST", "Missing slug");
	const req = yield* HttpServerRequest.HttpServerRequest;
	const host = req.headers["host"] ?? "localhost";
	const pathname = new URL(req.url, `http://${host}`).pathname;
	// v4 also registers the wildcard's parent path, which serves the SPA root.
	if (pathname === `/p/${rawSlug}`) return yield* rootHandler;
	const slug = decodeURIComponent(rawSlug);
	const subPath = pathname.slice(`/p/${rawSlug}`.length) || "/";
	if (!subPath.startsWith("/api/")) {
		return yield* serveStaticFile("/index.html");
	}
	const { getProjects } = yield* ProjectsProvider;
	const project = (yield* getProjects()).find((p) => p.slug === slug);

	if (!project) {
		return yield* jsonError(404, "NOT_FOUND", `Project "${slug}" not found`);
	}

	if (subPath === "/api/status") {
		return yield* HttpServerResponse.json({
			status: project.status ?? "ready",
			...(project.error != null && { error: project.error }),
		} satisfies ProjectStatusResponse);
	}

	return yield* jsonError(404, "NOT_FOUND", "Project API route not found");
});

const staticCatchAllHandler = Effect.gen(function* () {
	const req = yield* HttpServerRequest.HttpServerRequest;
	const host = req.headers["host"] ?? "localhost";
	const pathname = new URL(req.url, `http://${host}`).pathname;
	return yield* serveStaticFile(pathname);
});

/**
 * Effect-based HTTP router with all JSON API routes.
 *
 * Requires: ProjectsProvider (always).
 * Optional: AttachmentsProvider, HealthProvider, PushProvider, CaCertProvider, SetupInfoProvider,
 * McpAccess with SessionOrchestration (/mcp answers 404 without them).
 *
 * Production serves it through `effectRouterWithOriginCheck`.
 */
const publicRoutes = Layer.mergeAll(
	// Health check — two paths, same handler
	HttpRouter.add("GET", "/health", healthHandler),
	HttpRouter.add("GET", "/api/status", healthHandler),

	// Version info
	HttpRouter.add("GET", "/info", infoHandler),

	// Setup info (onboarding)
	HttpRouter.add("GET", "/api/setup-info", setupInfoHandler),

	// CA certificate download
	HttpRouter.add("GET", "/ca/download", caDownloadHandler),

	HttpRouter.add("GET", "/auth", authPageHandler),
	HttpRouter.add("GET", "/setup", setupPageHandler),
	authRoute,
	authStatusRoute,

	// A bearer token, never the PIN, admits an MCP request.
	HttpRouter.add("*", "/mcp", mcpHandler),
);

const protectedRoutes = Layer.mergeAll(
	HttpRouter.add("GET", "/api/projects", projectsHandler),
	HttpRouter.add("GET", "/api/push/vapid-key", vapidKeyHandler),
	HttpRouter.add("POST", "/api/push/subscribe", pushSubscribeHandler),
	HttpRouter.add("POST", "/api/push/unsubscribe", pushUnsubscribeHandler),
	HttpRouter.add("GET", "/", rootHandler),
	HttpRouter.add("GET", "/s/:id", rootHandler),
	HttpRouter.add("GET", "/p/:slug/attachments/:hash", attachmentHandler),
	HttpRouter.add("GET", "/p/:slug/attachments/*", attachmentHandler),
	HttpRouter.add("GET", "/p/:slug/pages/:hash/:build", pageHandler),
	HttpRouter.add("GET", "/p/:slug/pages/*", pageHandler),
	HttpRouter.add("GET", "/p/:slug/*", projectRouteHandler),
).pipe(
	Layer.provide(
		HttpRouter.middleware(
			Effect.gen(function* () {
				const auth = yield* AuthManagerTag;
				return (handler) =>
					withAuthGate(handler).pipe(
						Effect.provideService(AuthManagerTag, auth),
					);
			}),
		).layer,
	),
);

const staticCatchAll = HttpRouter.add("GET", "*", staticCatchAllHandler);

export const effectRouter = Layer.mergeAll(
	publicRoutes,
	protectedRoutes,
	staticCatchAll,
);

const rejected = HttpServerResponse.empty({ status: 403 });
const missing = HttpServerResponse.empty({ status: 404 });
type Resource = NonNullable<ReturnType<typeof parseResource>>;
function contentResponse(
	resource: Resource,
	origin: string,
	bytes: Uint8Array,
	mime: string,
) {
	const headers = {
		"cache-control": "no-store",
		"access-control-allow-origin": origin,
		vary: "Origin",
	};
	if (resource.kind === "page") {
		if (mime !== "text/html") return missing;
		return HttpServerResponse.text(wrapPage(new TextDecoder().decode(bytes)), {
			contentType: "text/html; charset=utf-8",
			headers: {
				...PAGE_ROUTE_HEADERS,
				"Cache-Control": "no-store",
				"Content-Security-Policy": PAGE_ROUTE_HEADERS[
					"Content-Security-Policy"
				].replace("frame-ancestors 'self'", `frame-ancestors ${origin}`),
			},
		});
	}
	return HttpServerResponse.uint8Array(bytes, {
		contentType: mime,
		headers: {
			...headers,
			"x-content-type-options": "nosniff",
			"content-disposition": "attachment",
			"content-security-policy": "sandbox",
		},
	});
}

function protectedContent(
	resource: Resource,
	origin: string,
	grant: PairedAccess,
) {
	return Effect.gen(function* () {
		if (resource.kind === "page" && resource.build !== SERVER_BUILD_ID)
			return missing;
		const attachments = yield* Effect.serviceOption(AttachmentsProvider);
		const projects = yield* Effect.serviceOption(ProjectsProvider);
		if (Option.isNone(attachments) || Option.isNone(projects)) return missing;
		// The daemon blob store is shared across projects. Resolve the slug on
		// this daemon before a read, even if another project has the same hash.
		const listed = yield* projects.value.getProjects();
		if (!listed.some((p) => p.slug === resource.slug)) return missing;
		return yield* attachments.value.read(resource.slug, resource.hash).pipe(
			Effect.map(({ bytes, mime }) =>
				grant.current()
					? contentResponse(resource, origin, bytes, mime)
					: rejected,
			),
			Effect.catchTag("AttachmentMissing", () => Effect.succeed(missing)),
		);
	});
}

const readTicket = (req: HttpServerRequest.HttpServerRequest) =>
	Effect.gen(function* () {
		if (req.method !== "POST") return;
		const type = req.headers["content-type"]?.split(";")[0];
		if (type !== "application/x-www-form-urlencoded") return;
		const fields = new URLSearchParams(yield* req.text);
		return fields.size === 1 ? fields.get("ticket") : undefined;
	}).pipe(
		Effect.provideService(
			HttpIncomingMessage.MaxBodySize,
			ByteSize.kibibytes(4),
		),
		Effect.catch(() => Effect.succeed(undefined)),
	);

/** Paired routes handle their own exact-origin check. All other requests retain the ordinary origin policy. */
const environmentPaths = new Set([...pairingPaths, "/environment/ticket"]);
const pairingBody = (req: HttpServerRequest.HttpServerRequest) =>
	req.method === "POST"
		? req.json.pipe(
				Effect.provideService(
					HttpIncomingMessage.MaxBodySize,
					ByteSize.kibibytes(4),
				),
				Effect.catch(() => Effect.succeed(undefined)),
			)
		: Effect.succeed(undefined);
const pairedRequest = (req: HttpServerRequest.HttpServerRequest) =>
	Effect.gen(function* () {
		const origin = req.headers["origin"];
		const access = yield* Effect.serviceOption(EnvironmentAccessTag);
		const host = servedHost(
			req.headers,
			Option.getOrUndefined(req.remoteAddress),
		);
		if (!host || !origin || origin === host || Option.isNone(access))
			return rejected;
		const resource = parseResource(req.url);
		if (resource) {
			const ticket = yield* readTicket(req);
			if (!ticket) return rejected;
			const grant = yield* access.value.admit(host, (store) =>
				store.consume(origin, ticket, req.url),
			);
			if (!grant) return rejected;
			return yield* protectedContent(resource, origin, grant);
		}
		if (!environmentPaths.has(req.url)) return rejected;
		const data = yield* pairingBody(req);
		const result = yield* access.value.admit(host, (store) =>
			store.request(origin, req.url, req.method, data),
		);
		return pairingResponse(origin, result);
	});

function pairingResponse(origin: string, result: unknown) {
	if (result === undefined) return rejected;
	return HttpServerResponse.jsonUnsafe(result, {
		status: result === null ? 403 : 200,
		headers: {
			"access-control-allow-origin": origin,
			vary: "Origin",
			"access-control-allow-methods": "GET, POST, OPTIONS",
			"access-control-allow-headers": "Content-Type",
			"cache-control": "no-store",
		},
	});
}

export const effectRouterWithOriginCheck = Layer.merge(
	effectRouter,
	HttpRouter.middleware(
		(httpApp) =>
			Effect.gen(function* () {
				const req = yield* HttpServerRequest.HttpServerRequest;
				const access = yield* Effect.serviceOption(EnvironmentAccessTag);
				if (
					Option.isSome(access) &&
					!(yield* access.value.reachable(
						req.headers,
						Option.getOrUndefined(req.remoteAddress),
						NodeHttpServerRequest.toIncomingMessage(req).socket,
					))
				)
					return rejected;
				if (req.url.startsWith("/environment/"))
					return yield* pairedRequest(req);
				if (isOwnOrigin(req.headers)) return yield* httpApp;
				return HttpServerResponse.jsonUnsafe(
					{
						error: {
							code: "FORBIDDEN_ORIGIN",
							message: "Requests from other origins are refused",
						},
					},
					{ status: 403 },
				);
			}),
		{ global: true },
	),
);
