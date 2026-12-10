// What a Browser Tab may reach (conduit-test-6zn97.4): the public internet,
// and this session's own live Servers by a literal loopback host, asked by a
// top-level navigation or by a page a session Server served. Two pure rules;
// the tab's proxy listener and, for HTTPS, its request hook feed them facts.

import type { IncomingHttpHeaders } from "node:http";
import { Effect, FiberSet, PubSub, Ref, type Scope } from "effect";
import type { Page, Request, Route, WebSocketRoute } from "playwright-core";
import { PAGE_PROXY_MAX_QUEUED_REFUSALS } from "../../../contracts/page-constants.js";
import type { ServerKey } from "../../../provider/run-ledger/run-ledger-model.js";
import { listenerOn } from "../../persistence/Services/port-watcher.js";
import { DaemonConfigRefTag } from "./daemon-config-ref.js";
import {
	PageBrowser,
	PageBrowserCrashed,
	type PageBrowserInstalling,
	type PageBrowserLease,
} from "./page-browser.js";
import type { PageBrowserUnavailable } from "./page-browser-install.js";
import type {
	ProxyDecision,
	ProxyPolicy,
	PublicProxyRefusal,
	PublicProxyRefusalReason,
} from "./public-proxy.js";
import { liveServerOn, SessionActivityTag } from "./session-activity.js";
import { Subprocess } from "./subprocess.js";

export type SessionNetworkRefusalReason =
	/** The daemon's HTTP port, or a listener in the daemon's own process (gate and page proxies). */
	| "conduit-port"
	/** A Server the Run Ledger lists for another session. */
	| "other-session-server"
	/** This session's Server is listed but its listener is gone or no longer matches its ServerKey. */
	| "server-stopped"
	/** A loopback port no session lists. */
	| "not-session-server"
	/** A request to a session Server from a page no session Server served, other than a top-level navigation. */
	| "public-initiator";

/** What the decision reads for one connection; the proxy adapter gathers it. */
export type ConnectionFacts = {
	readonly sessionId: string;
	readonly daemonPort: number;
	readonly daemonPid: number;
	/** The session the Run Ledger lists the port for, if any. */
	readonly owner: string | undefined;
	/** This session's Server on the port while its listener matches the ledger's ServerKey. */
	readonly live:
		| { readonly server: ServerKey; readonly host: string }
		| undefined;
	/** Whoever listens on the port when no live Server does. */
	readonly listenerPid: number | undefined;
};

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Only these names reach a Server; every other loopback form (127.0.0.2, a
 * name resolving to 127.0.0.1) takes the public rules, which refuse it.
 */
export const namesLoopback = (host: string) =>
	LOOPBACK_NAMES.has(host.toLowerCase());

export const decideConnection = (
	target: { readonly host: string; readonly port: number },
	facts: ConnectionFacts,
): ProxyDecision<SessionNetworkRefusalReason> => {
	if (!namesLoopback(target.host)) return { _tag: "Public" };
	const refuse = (reason: SessionNetworkRefusalReason) =>
		({ _tag: "Refuse", reason }) as const;
	if (
		target.port === facts.daemonPort ||
		(facts.live?.server.pid ?? facts.listenerPid) === facts.daemonPid
	)
		return refuse("conduit-port");
	if (facts.live !== undefined)
		return { _tag: "Connect", address: facts.live.host };
	if (facts.owner === undefined) return refuse("not-session-server");
	return refuse(
		facts.owner === facts.sessionId ? "server-stopped" : "other-session-server",
	);
};

/** A URL's host as the proxy hands it over: IPv6 without brackets. */
const hostOf = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, "$1");

const SESSION_SITES = new Set(["same-origin", "same-site", "none"]);

/**
 * Whether one request to a session Server may go: a top-level navigation
 * (`Sec-Fetch-Dest: document`), or a request a session Server's page made,
 * shown by `Sec-Fetch-Site` or else by the initiating origin, read only then.
 */
export const decideRequest = <E, R>(
	request: {
		readonly dest: string | undefined;
		readonly site: string | undefined;
	},
	initiatorIsSessionServer: Effect.Effect<boolean, E, R>,
): Effect.Effect<SessionNetworkRefusalReason | undefined, E, R> =>
	request.dest === "document" || SESSION_SITES.has(request.site ?? "")
		? Effect.succeed(undefined)
		: initiatorIsSessionServer.pipe(
				Effect.map((served) => (served ? undefined : "public-initiator")),
			);

const header = (value: string | ReadonlyArray<string> | undefined) =>
	typeof value === "string" ? value : undefined;

/**
 * The proxy adapter: reads the Run Ledger and the port's listener for a
 * loopback connection, the only kind whose decision reads them, and asks the
 * decision. A connection to a Server asks the request rule of each request.
 */
const sessionProxyPolicy = (sessionId: string) =>
	Effect.gen(function* () {
		const activity = yield* SessionActivityTag;
		const subprocess = yield* Subprocess;
		const config = yield* DaemonConfigRefTag;
		/** The URL's origin is one of this session's live Servers. */
		const servedBySession = (url: string | undefined) => {
			const page =
				url !== undefined && URL.canParse(url) ? new URL(url) : undefined;
			if (
				page === undefined ||
				!["http:", "https:"].includes(page.protocol) ||
				!namesLoopback(hostOf(page))
			)
				return Effect.succeed(false);
			const port = Number(page.port || (page.protocol === "https:" ? 443 : 80));
			return liveServerOn(activity, sessionId, port).pipe(
				Effect.map((live) => live !== undefined),
				Effect.provideService(Subprocess, subprocess),
			);
		};
		const policy: ProxyPolicy<SessionNetworkRefusalReason> = (target) =>
			Effect.gen(function* () {
				const loopback = namesLoopback(target.host);
				const live = loopback
					? yield* liveServerOn(activity, sessionId, target.port)
					: undefined;
				const listener =
					loopback && live === undefined
						? yield* listenerOn(target.port).pipe(
								Effect.orElseSucceed(() => undefined),
							)
						: undefined;
				const decision = decideConnection(target, {
					sessionId,
					daemonPort: (yield* Ref.get(config)).port,
					daemonPid: process.pid,
					owner: activity.background.ports().get(target.port),
					live,
					listenerPid: listener?.server.pid,
				});
				return decision._tag === "Connect"
					? {
							...decision,
							// Each request makes its own upstream connection, so each one
							// checks the Server still holds the port, as the connection did.
							requests: (headers: IncomingHttpHeaders) =>
								liveServerOn(activity, sessionId, target.port).pipe(
									Effect.flatMap((still) =>
										still?.host === decision.address
											? decideRequest(
													{
														dest: header(headers["sec-fetch-dest"]),
														site: header(headers["sec-fetch-site"]),
													},
													// A navigation carries no Origin; its Referer names the page.
													servedBySession(
														header(headers.origin) ?? header(headers.referer),
													),
												)
											: Effect.succeed("server-stopped" as const),
									),
									Effect.provideService(Subprocess, subprocess),
								),
						}
					: decision;
			}).pipe(Effect.provideService(Subprocess, subprocess));
		return { policy, servedBySession };
	});

/** HTTPS and WSS to a loopback name: what the proxy cannot read. */
const secureLoopback = (url: URL) =>
	(url.protocol === "https:" || url.protocol === "wss:") &&
	namesLoopback(hostOf(url));

const targetOf = (url: string) => {
	const parsed = new URL(url);
	return { host: hostOf(parsed), port: Number(parsed.port || 443) };
};

/**
 * Leases a Session Browser Context: a tab context behind its own proxy, which
 * reaches the public internet and this session's live Servers, and reports
 * every refusal with its host and reason.
 */
export const leaseSessionBrowserContext = (
	sessionId: string,
): Effect.Effect<
	PageBrowserLease<SessionNetworkRefusalReason>,
	PageBrowserInstalling | PageBrowserUnavailable | PageBrowserCrashed,
	Scope.Scope | PageBrowser | SessionActivityTag | DaemonConfigRefTag
> =>
	Effect.gen(function* () {
		const browser = yield* PageBrowser;
		const { policy, servedBySession } = yield* sessionProxyPolicy(sessionId);
		const lease = yield* browser.lease(policy);
		type Refusal = PublicProxyRefusal<
			PublicProxyRefusalReason | SessionNetworkRefusalReason
		>;
		const refusals = yield* Effect.acquireRelease(
			PubSub.dropping<Refusal>(PAGE_PROXY_MAX_QUEUED_REFUSALS),
			PubSub.shutdown,
		);
		const fromProxy = yield* lease.refusals;
		yield* Effect.forkScoped(
			PubSub.take(fromProxy).pipe(
				Effect.flatMap((refusal) => PubSub.publish(refusals, refusal)),
				Effect.forever,
			),
		);
		// The request hook: the proxy reads plain HTTP itself, so this sees
		// only HTTPS and WSS to a Server, where the page asking is known.
		const run = yield* FiberSet.makeRuntimePromise();
		const refused = (url: string, page: Page | undefined, document: boolean) =>
			run(
				decideRequest(
					{ dest: document ? "document" : undefined, site: undefined },
					servedBySession(page?.mainFrame().url()),
				).pipe(
					Effect.tap((reason) =>
						reason === undefined
							? Effect.void
							: PubSub.publish(refusals, { ...targetOf(url), reason }),
					),
				),
			);
		const frameOf = (request: Request) => {
			try {
				return request.frame();
			} catch {
				// A service worker's request, or a frame not made yet.
				return undefined;
			}
		};
		// Each settles or fails only as the tab or its lease closes.
		const ignoreClosed = () => undefined;
		const hookRequest = (route: Route, request: Request) => {
			const frame = frameOf(request);
			const document =
				request.isNavigationRequest() && frame?.parentFrame() === null;
			return refused(request.url(), frame?.page(), document)
				.then((reason) =>
					reason === undefined
						? route.fallback()
						: route.abort("blockedbyclient"),
				)
				.catch(ignoreClosed);
		};
		const hookWebSocket = (page: Page) => (socket: WebSocketRoute) =>
			refused(socket.url(), page, false)
				.then(async (reason) => {
					if (reason === undefined) socket.connectToServer();
					else await socket.close();
				})
				.catch(ignoreClosed);
		yield* Effect.tryPromise({
			try: () => lease.context.route(secureLoopback, hookRequest),
			catch: () => new PageBrowserCrashed(),
		});
		lease.context.on("page", (page) => {
			page
				.routeWebSocket(secureLoopback, hookWebSocket(page))
				.catch(ignoreClosed);
		});
		return { ...lease, refusals: PubSub.subscribe(refusals) };
	});
