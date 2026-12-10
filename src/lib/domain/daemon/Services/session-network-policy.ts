// What a Browser Tab may reach (conduit-test-6zn97.4): the public internet,
// and this session's own live Servers by a literal loopback host, asked by a
// top-level navigation or by a page a session Server served. Two pure rules;
// the tab's proxy listener and, for HTTPS, its request hook feed them facts.

import type { IncomingHttpHeaders } from "node:http";
import { Effect, FiberSet, PubSub, Ref, type Scope } from "effect";
import type { Route } from "playwright-core";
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

/** The port of a page URL a session Server could have served: http or https on a loopback name. */
export const sessionServerPort = (url: string | undefined) => {
	const page =
		url !== undefined && URL.canParse(url) ? new URL(url) : undefined;
	if (
		page === undefined ||
		!["http:", "https:"].includes(page.protocol) ||
		!namesLoopback(hostOf(page))
	)
		return undefined;
	return Number(page.port || (page.protocol === "https:" ? 443 : 80));
};

/** What the session policy reads about a loopback port. */
export type SessionReads = {
	/** This session's Server on the port while its listener matches the ledger's ServerKey. */
	readonly live: (
		port: number,
	) => Effect.Effect<
		{ readonly server: ServerKey; readonly host: string } | undefined
	>;
	readonly listenerPid: (port: number) => Effect.Effect<number | undefined>;
	readonly owner: (port: number) => string | undefined;
	readonly daemonPort: Effect.Effect<number>;
	readonly daemonPid: number;
};

/**
 * The session's connection policy over its reads, which it makes only for a
 * loopback connection, the only kind whose decision reads them. A connection
 * to a Server asks the request rule of each request.
 */
export const sessionPolicy = (sessionId: string, reads: SessionReads) => {
	/** The URL's origin is one of this session's live Servers. */
	const servedBySession = (url: string | undefined) => {
		const port = sessionServerPort(url);
		return port === undefined
			? Effect.succeed(false)
			: reads.live(port).pipe(Effect.map((live) => live !== undefined));
	};
	// Each request makes its own upstream connection, so each one checks the
	// Server still holds the port, as the connection did.
	const requests =
		(port: number, address: string) => (headers: IncomingHttpHeaders) =>
			reads.live(port).pipe(
				Effect.flatMap((still) =>
					still?.host === address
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
			);
	const policy: ProxyPolicy<SessionNetworkRefusalReason> = (target) =>
		Effect.gen(function* () {
			if (!namesLoopback(target.host)) return { _tag: "Public" } as const;
			const live = yield* reads.live(target.port);
			// The listener scan is slow, so the owner is read after it.
			const listenerPid =
				live === undefined ? yield* reads.listenerPid(target.port) : undefined;
			const decision = decideConnection(target, {
				sessionId,
				daemonPort: yield* reads.daemonPort,
				daemonPid: reads.daemonPid,
				owner: reads.owner(target.port),
				live,
				listenerPid,
			});
			return decision._tag === "Connect"
				? { ...decision, requests: requests(target.port, decision.address) }
				: decision;
		});
	return { policy, servedBySession };
};

/** The proxy adapter: the session policy over the Run Ledger, the port's listener and the daemon's config. */
const sessionProxyPolicy = (sessionId: string) =>
	Effect.gen(function* () {
		const activity = yield* SessionActivityTag;
		const subprocess = yield* Subprocess;
		const config = yield* DaemonConfigRefTag;
		return sessionPolicy(sessionId, {
			live: (port) =>
				liveServerOn(activity, sessionId, port).pipe(
					Effect.provideService(Subprocess, subprocess),
				),
			listenerPid: (port) =>
				listenerOn(port).pipe(
					Effect.map((listener) => listener?.server.pid),
					Effect.orElseSucceed(() => undefined),
					Effect.provideService(Subprocess, subprocess),
				),
			owner: (port) => activity.background.ports().get(port),
			daemonPort: Ref.get(config).pipe(Effect.map(({ port }) => port)),
			daemonPid: process.pid,
		});
	});

/** HTTPS and WSS to a loopback name: what the proxy cannot read. */
export const secureLoopback = (url: URL) =>
	(url.protocol === "https:" || url.protocol === "wss:") &&
	namesLoopback(hostOf(url));

const targetOf = (url: string) => {
	const parsed = new URL(url);
	return { host: hostOf(parsed), port: Number(parsed.port || 443) };
};

/**
 * The HTTPS request hook, where the page asking is known: `check` applies the
 * request rule, and each refusal is reported with its host and reason. Each
 * hook settles or fails only as the tab or its lease closes.
 */
export const secureRequestHooks = (
	check: (request: {
		readonly dest: "document" | undefined;
		readonly pageUrl: string | undefined;
	}) => Promise<SessionNetworkRefusalReason | undefined>,
	report: (refusal: {
		readonly host: string;
		readonly port: number;
		readonly reason: SessionNetworkRefusalReason;
	}) => void,
) => {
	const refused = (
		url: string,
		pageUrl: string | undefined,
		document: boolean,
	) =>
		check({ dest: document ? "document" : undefined, pageUrl }).then(
			(reason) => {
				if (reason !== undefined) report({ ...targetOf(url), reason });
				return reason;
			},
		);
	const ignoreClosed = () => undefined;
	type MainFrameOf = { mainFrame(): { url(): string } };
	return {
		request: (
			route: Pick<Route, "fallback" | "abort">,
			request: {
				url(): string;
				isNavigationRequest(): boolean;
				frame(): { parentFrame(): unknown; page(): MainFrameOf };
			},
		) => {
			const frame = (() => {
				try {
					return request.frame();
				} catch {
					// A service worker's request, or a frame not made yet.
					return undefined;
				}
			})();
			const document =
				request.isNavigationRequest() && frame?.parentFrame() === null;
			return refused(request.url(), frame?.page().mainFrame().url(), document)
				.then((reason) =>
					reason === undefined
						? route.fallback()
						: route.abort("blockedbyclient"),
				)
				.catch(ignoreClosed);
		},
		webSocket:
			(page: MainFrameOf) =>
			(socket: {
				url(): string;
				connectToServer(): unknown;
				close(): Promise<void>;
			}) =>
				refused(socket.url(), page.mainFrame().url(), false)
					.then(async (reason) => {
						if (reason === undefined) socket.connectToServer();
						else await socket.close();
					})
					.catch(ignoreClosed),
	};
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
		const hooks = secureRequestHooks(
			({ dest, pageUrl }) =>
				run(decideRequest({ dest, site: undefined }, servedBySession(pageUrl))),
			(refusal) => PubSub.publishUnsafe(refusals, refusal),
		);
		yield* Effect.tryPromise({
			try: () => lease.context.route(secureLoopback, hooks.request),
			catch: () => new PageBrowserCrashed(),
		});
		lease.context.on("page", (page) => {
			page
				.routeWebSocket(secureLoopback, hooks.webSocket(page))
				.catch(() => undefined);
		});
		return { ...lease, refusals: PubSub.subscribe(refusals) };
	});
