// Scoped Layer that owns daemon WebSocket upgrade routing.

import { createHash } from "node:crypto";
import type http from "node:http";
import type net from "node:net";
import { Context, Data, Effect, Exit, Layer, Ref } from "effect";
import { BROWSER_STREAM_PATH } from "../../../contracts/browser.js";
import { pairedProtocol } from "../../../contracts/environment.js";
import { WsRpcError } from "../../../contracts/ws-rpc.js";
import { ProviderRegistryTag } from "../../../provider/provider-registry.js";
import { makeBrowserStreamSocket } from "../../../server/browser-stream-socket.js";
import {
	getClientIp,
	isOwnOrigin,
	parseCookies,
} from "../../../server/http-utils.js";
import { conversationHandlers } from "../../../server/ws-rpc/conversation.js";
import {
	McpLaunch,
	sessionsHandlers,
} from "../../../server/ws-rpc/sessions.js";
import type {
	RpcSubscriptionScopeTag,
	WsRpcServerLayer,
} from "../../../server/ws-rpc.js";
import { makeRoutedWsRpcWebSocketHandler } from "../../../server/ws-rpc-handler.js";
import { DaemonWsRpcHandlersTag } from "../../daemon/Layers/daemon-ws-rpc-layer.js";
import {
	EnvironmentAccessTag,
	servedHost,
} from "../../daemon/Layers/environment-access-layer.js";
import { DaemonConfigFile } from "../../daemon/Services/daemon-config-file.js";
import { DaemonOrchestration } from "../../daemon/Services/daemon-orchestration.js";
import { DaemonEventBusTag } from "../../daemon/Services/daemon-pubsub.js";
import { DaemonSettings } from "../../daemon/Services/daemon-settings.js";
import type { DaemonStateTag } from "../../daemon/Services/daemon-state.js";
import {
	getProject,
	markError,
	markReady,
	ProjectRegistryTag,
	ProjectRegistryWriteLockTag,
	touchLastUsed as touchProjectLastUsed,
} from "../../daemon/Services/project-registry-service.js";
import {
	type ProjectParts,
	ProjectServices,
} from "../../daemon/Services/project-services.js";
import { ProviderAdapters } from "../../daemon/Services/provider-adapters.js";
import type { SessionDirectory } from "../../daemon/Services/session-directory.js";
import { BrowserCommands } from "../../daemon/Services/session-orchestration.js";
import type { Usage } from "../../daemon/Services/usage.js";
import type { UserAvatar } from "../../daemon/Services/user-avatar.js";
import type { WorktreeServiceTag } from "../../daemon/Services/worktree-service.js";
import type { RateLimiterTag } from "../../project-services/Layers/rate-limiter-layer.js";
import type { AlertsTag } from "../../project-services/Services/alerts.js";
import type { DaemonSessionQueryServiceTag } from "../../project-services/Services/daemon-session-query-service.js";
import { DraftPreWarmTag } from "../../project-services/Services/draft-prewarm.js";
import { InstanceManagementServiceLive } from "../../project-services/Services/instance-management-service.js";
import { ProjectManagementServiceLive } from "../../project-services/Services/project-management-service.js";
import { ScanServiceLive } from "../../project-services/Services/scan-service.js";
import { inputSessionId } from "../../project-services/Services/session-inbox.js";
import type { SessionManagerServiceTag } from "../../project-services/Services/session-manager-service.js";
import { HttpServerRefTag } from "../Services/http-server-ref.js";
import { type AuthManagerService, AuthManagerTag } from "./auth-middleware.js";

export class WebSocketUpgradeError extends Data.TaggedError(
	"WebSocketUpgradeError",
)<{
	readonly reason:
		| "invalid_path"
		| "auth_failed"
		| "foreign_origin"
		| "project_open_failed"
		| "daemon_shutting_down"
		| "server_unavailable";
	readonly slug?: string;
	readonly url?: string;
	readonly cause?: unknown;
}> {
	get message(): string {
		const slug = this.slug ? ` for "${this.slug}"` : "";
		const detail = this.cause instanceof Error ? `: ${this.cause.message}` : "";
		return `WebSocket upgrade ${this.reason}${slug}${detail}`;
	}
}

export interface WebSocketProjectRouter {
	readonly ensureProjectOpen: (
		slug: string,
	) => Effect.Effect<void, WebSocketUpgradeError>;
	readonly touchLastUsed: (
		slug: string,
	) => Effect.Effect<void, WebSocketUpgradeError>;
}

export class WebSocketProjectRouterTag extends Context.Service<
	WebSocketProjectRouterTag,
	WebSocketProjectRouter
>()("WebSocketProjectRouter") {}

/**
 * Each project's RPC context, built by the daemon from the project's own
 * services (82tn.16). A call names its project as t3code's commands name their
 * thread (Orchestrator.ts:1910); its streams end with the project's generation,
 * so reopening the project leaves a tab's streams running.
 */
export class ProjectRpcContextsTag extends Context.Service<
	ProjectRpcContextsTag,
	(
		projectSlug: string,
	) => Effect.Effect<
		Context.Context<
			| Layer.Services<typeof WsRpcServerLayer>
			| RpcSubscriptionScopeTag
			| ProjectParts
		>,
		WsRpcError
	>
>()("ProjectRpcContexts") {}

export const ProjectRpcContextsLive = Layer.effect(
	ProjectRpcContextsTag,
	Effect.gen(function* () {
		const projectRouter = yield* WebSocketProjectRouterTag;
		const projects = yield* ProjectServices;
		const { registry } = yield* ProviderAdapters;
		const { drafts } = yield* DaemonOrchestration;
		// Project, instance and scan RPCs are the daemon handlers'; these refuse.
		const refusing = yield* Layer.build(
			Layer.mergeAll(
				ProjectManagementServiceLive,
				InstanceManagementServiceLive,
				ScanServiceLive,
			),
		);
		const daemon = Context.merge(
			yield* Effect.context<
				| UserAvatar
				| DaemonSettings
				| DaemonConfigFile
				| ProjectRegistryWriteLockTag
				| Usage
				| WorktreeServiceTag
				| AlertsTag
				| RateLimiterTag
				| SessionManagerServiceTag
				// Deleting a worktree asks which sessions in other projects still use it.
				| DaemonSessionQueryServiceTag
			>(),
			refusing,
		).pipe(
			Context.add(ProviderRegistryTag, registry),
			Context.add(DraftPreWarmTag, drafts),
		);
		const unavailable = (slug: string, cause: unknown) =>
			new WsRpcError({
				message: `Project "${slug}" unavailable: ${formatCause(cause)}`,
			});
		return (slug) =>
			Effect.gen(function* () {
				// Opening the project wires its live provider events.
				yield* projectRouter.ensureProjectOpen(slug);
				yield* projectRouter.touchLastUsed(slug);
				return Context.merge(daemon, yield* projects.forProject(slug));
			}).pipe(
				Effect.catch((cause) => Effect.fail(unavailable(slug, cause))),
				Effect.catchDefect((cause) => Effect.fail(unavailable(slug, cause))),
			);
	}),
);

/** The browser's own session commands, run in the named project's RPC context. */
export const BrowserCommandsLive = Layer.effect(
	BrowserCommands,
	Effect.gen(function* () {
		const contexts = yield* ProjectRpcContextsTag;
		return BrowserCommands.of({
			createSession: (request, launch) =>
				Effect.flatMap(contexts(request.projectSlug), (context) =>
					Effect.provide(
						sessionsHandlers
							.CreateSession(request)
							.pipe(Effect.provideService(McpLaunch, launch)),
						context,
					),
				),
			submitInput: (projectSlug, request) =>
				Effect.flatMap(contexts(projectSlug), (context) =>
					Effect.provide(
						conversationHandlers["input.submit"](request),
						context,
					),
				),
			admitted: (projectSlug, inputId) =>
				Effect.flatMap(contexts(projectSlug), (context) =>
					inputSessionId(inputId).pipe(
						Effect.map((sessionId) => sessionId !== undefined),
						Effect.mapError(
							(cause) =>
								new WsRpcError({
									message: `Could not read input ${inputId}: ${String(cause)}`,
								}),
						),
						Effect.provide(context),
					),
				),
			answerQuestion: (request) =>
				Effect.flatMap(contexts(request.projectSlug), (context) =>
					Effect.provide(conversationHandlers.AnswerQuestion(request), context),
				),
			cancelSession: (projectSlug, request) =>
				Effect.flatMap(contexts(projectSlug), (context) =>
					Effect.provide(conversationHandlers.CancelSession(request), context),
				),
		});
	}),
);

const toProjectUnavailable = (slug: string, cause: unknown) =>
	new WebSocketUpgradeError({
		reason: "project_open_failed",
		slug,
		cause,
	});

export const WebSocketProjectRouterLive: Layer.Layer<
	WebSocketProjectRouterTag,
	never,
	| ProjectServices
	| ProjectRegistryTag
	| DaemonEventBusTag
	| DaemonConfigFile
	| ProjectRegistryWriteLockTag
> = Layer.effect(
	WebSocketProjectRouterTag,
	Effect.gen(function* () {
		const projects = yield* ProjectServices;
		const projectRegistry = yield* ProjectRegistryTag;
		const eventBus = yield* DaemonEventBusTag;
		const configFile = yield* DaemonConfigFile;
		const registryWriteLock = yield* ProjectRegistryWriteLockTag;

		const withProjectRegistry = <A, E>(
			effect: Effect.Effect<
				A,
				E,
				| ProjectRegistryTag
				| DaemonEventBusTag
				| DaemonConfigFile
				| ProjectRegistryWriteLockTag
			>,
		) =>
			effect.pipe(
				Effect.provideService(ProjectRegistryTag, projectRegistry),
				Effect.provideService(DaemonEventBusTag, eventBus),
				Effect.provideService(DaemonConfigFile, configFile),
				Effect.provideService(ProjectRegistryWriteLockTag, registryWriteLock),
			);

		const failProjectUnavailable = (slug: string, cause: unknown) =>
			withProjectRegistry(markError(slug, formatCause(cause))).pipe(
				Effect.catch(() => Effect.void),
				Effect.andThen(Effect.fail(toProjectUnavailable(slug, cause))),
			);

		const loadProject = (slug: string) =>
			withProjectRegistry(getProject(slug)).pipe(
				Effect.flatMap(() => projects.open(slug)),
				Effect.tap(() => withProjectRegistry(markReady(slug))),
				Effect.catch((cause) => failProjectUnavailable(slug, cause)),
				Effect.catchDefect((cause) => failProjectUnavailable(slug, cause)),
			);

		return {
			ensureProjectOpen: (slug) => loadProject(slug).pipe(Effect.asVoid),
			touchLastUsed: (slug) =>
				withProjectRegistry(touchProjectLastUsed(slug)).pipe(
					Effect.catch((cause) =>
						Effect.fail(toProjectUnavailable(slug, cause)),
					),
				),
		} satisfies WebSocketProjectRouter;
	}),
);

const destroySocket = (socket: net.Socket) =>
	Effect.sync(() => {
		if (!socket.destroyed) socket.destroy();
	});

const pathOf = (url: string | undefined) => url?.split("?", 1)[0] ?? "";

const formatCause = (cause: unknown): string =>
	cause instanceof Error ? cause.message : String(cause);

const authenticateUpgrade = (
	auth: AuthManagerService,
	req: http.IncomingMessage,
): Effect.Effect<boolean> =>
	Effect.gen(function* () {
		const hasPin = yield* auth.hasPin();
		if (!hasPin) return true;

		const cookies = parseCookies(req.headers.cookie ?? "");
		const sessionCookie = cookies["relay_session"] ?? "";
		if (sessionCookie && (yield* auth.validateCookie(sessionCookie))) {
			return true;
		}

		const pinHeader = req.headers["x-relay-pin"];
		if (typeof pinHeader !== "string") return false;

		const result = yield* auth.authenticate(
			pinHeader,
			getClientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"]),
		);
		return result.ok;
	});

const handleFailure = (
	error: WebSocketUpgradeError,
	req: http.IncomingMessage,
	socket: net.Socket,
) =>
	Effect.gen(function* () {
		const log =
			error.reason === "invalid_path" || error.reason === "daemon_shutting_down"
				? Effect.logDebug
				: Effect.logWarning;
		yield* log("WS upgrade rejected", {
			reason: error.reason,
			slug: error.slug,
			url: pathOf(error.url),
			// A client that never shows the PIN page redials forever; this names it.
			remoteAddress: req.socket.remoteAddress,
			userAgent: req.headers["user-agent"],
		});
		yield* destroySocket(socket);
	});

/**
 * Scoped Layer that attaches the WebSocket upgrade handler to the HTTP server.
 *
 * The handler authenticates requests and hands each accepted socket to the
 * shared /rpc handler, or to the Browser Tab stream; projects open on the
 * first RPC that names them.
 *
 * Finalizer removes the upgrade listener to prevent leaks in tests.
 */
export const WebSocketRoutingLive: Layer.Layer<
	never,
	never,
	| DaemonSettings
	| HttpServerRefTag
	| AuthManagerTag
	| ProjectRpcContextsTag
	| DaemonWsRpcHandlersTag
	| ProjectRegistryTag
	| DaemonStateTag
	| SessionDirectory
> = Layer.effectDiscard(
	Effect.gen(function* () {
		const settings = yield* DaemonSettings;
		const httpServerRef = yield* HttpServerRefTag;
		const auth = yield* AuthManagerTag;
		const resolveRpcContext = yield* ProjectRpcContextsTag;
		const daemonHandlers = yield* DaemonWsRpcHandlersTag;
		const context = yield* Effect.context<never>();
		const server = yield* Ref.get(httpServerRef);

		if (server === null) {
			return yield* Effect.die(
				new WebSocketUpgradeError({ reason: "server_unavailable" }),
			);
		}

		const environments = yield* Effect.serviceOption(EnvironmentAccessTag);
		const rpcHandler = yield* makeRoutedWsRpcWebSocketHandler(
			resolveRpcContext,
			daemonHandlers,
			(req, paired) => {
				const origin = servedHost(req.headers, req.socket.remoteAddress);
				if (!origin) return Effect.succeed(undefined);
				// Paired sockets authenticated with a ticket for this Serve host.
				if (paired) return Effect.succeed({ origin });
				const cookie = parseCookies(req.headers.cookie ?? "")["relay_session"];
				if (origin !== req.headers.origin || !cookie)
					return Effect.succeed(undefined);
				return auth.validateCookie(cookie).pipe(
					Effect.map((valid) =>
						valid
							? {
									origin,
									login: createHash("sha256")
										.update(cookie)
										.digest("base64url"),
								}
							: undefined,
					),
				);
			},
		);

		// The RPC socket, and each Browser Tab viewer's stream socket.
		const browserStream = yield* makeBrowserStreamSocket;
		const sockets = new Map<string, typeof browserStream>([
			["/rpc", rpcHandler.handleUpgrade.bind(rpcHandler)],
			[BROWSER_STREAM_PATH, browserStream],
		]);

		const pairedUpgrade = (
			upgrade: typeof browserStream,
			req: http.IncomingMessage,
			socket: net.Socket,
			head: Buffer,
		) =>
			Effect.gen(function* () {
				const origin = req.headers.origin;
				const ticket = pairedTicket(req.headers["sec-websocket-protocol"]);
				const denied = new WebSocketUpgradeError({
					reason: "foreign_origin",
					url: pathOf(req.url),
				});
				if (!req.url || !origin || !ticket || environments._tag === "None")
					return yield* denied;
				const path = req.url;
				const purpose = path === "/rpc" ? "rpc" : path;
				// The router has already matched the handler. Consumption checks
				// the full URL including the viewer kind and tab from issuance.
				const target = servedHost(req.headers, req.socket.remoteAddress);
				const grant = yield* environments.value.admit(target, (store) =>
					store.consume(origin, ticket, purpose),
				);
				if (!grant || socket.destroyed) return yield* denied;
				req.headers["sec-websocket-protocol"] = pairedProtocol;
				upgrade(req, socket, head, grant);
			});

		const requireReachable = (req: http.IncomingMessage, socket: net.Socket) =>
			Effect.gen(function* () {
				if (environments._tag === "None") return;
				const reachable = yield* environments.value.reachable(
					req.headers,
					req.socket.remoteAddress,
					socket,
				);
				if (!reachable)
					return yield* new WebSocketUpgradeError({
						reason: "foreign_origin",
						url: pathOf(req.url),
					});
			});

		const routeUpgrade = (
			req: http.IncomingMessage,
			socket: net.Socket,
			head: Buffer,
		) =>
			Effect.gen(function* () {
				const upgrade = sockets.get(pathOf(req.url));
				if (upgrade === undefined) {
					return yield* new WebSocketUpgradeError({
						reason: "invalid_path",
						url: req.url ?? "",
					});
				}

				yield* requireReachable(req, socket);
				if (needsPairedAccess(req))
					return yield* pairedUpgrade(upgrade, req, socket, head);
				if (!(yield* authenticateUpgrade(auth, req))) {
					return yield* new WebSocketUpgradeError({
						reason: "auth_failed",
						url: req.url ?? "",
					});
				}

				const config = yield* settings.get;
				if (socket.destroyed || config.shuttingDown) {
					return yield* new WebSocketUpgradeError({
						reason: "daemon_shutting_down",
						url: req.url ?? "",
					});
				}

				yield* Effect.sync(() => upgrade(req, socket, head));
			}).pipe(
				Effect.catch((error) => handleFailure(error, req, socket)),
				Effect.annotateLogs("component", "ws-routing"),
			);

		const onUpgrade = (
			req: http.IncomingMessage,
			socket: net.Socket,
			head: Buffer,
		) => {
			Effect.runCallbackWith(context)(routeUpgrade(req, socket, head), {
				onExit: (exit) => {
					if (Exit.isFailure(exit) && !socket.destroyed) socket.destroy();
				},
			});
		};

		server.on("upgrade", onUpgrade);
		yield* Effect.logInfo("WebSocket routing layer initialized");

		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				server.off("upgrade", onUpgrade);
			}).pipe(
				Effect.andThen(Effect.logInfo("WebSocket routing layer torn down")),
			),
		);
	}).pipe(
		Effect.annotateLogs("component", "ws-routing"),
		Effect.withSpan("WebSocketRoutingLive"),
	),
);

function needsPairedAccess(req: http.IncomingMessage) {
	return (
		req.headers["sec-websocket-protocol"] !== undefined ||
		!isOwnOrigin(req.headers)
	);
}
function pairedTicket(offer: string | undefined) {
	const [protocol, ticket, ...extra] =
		offer?.split(",").map((s) => s.trim()) ?? [];
	if (protocol === pairedProtocol && extra.length === 0) return ticket;
	return undefined;
}
