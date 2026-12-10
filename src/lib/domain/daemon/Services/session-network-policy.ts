// What a Browser Tab may reach (conduit-test-6zn97.4): the public internet,
// and this session's own live Servers by a literal loopback host, asked by a
// top-level navigation or by a page a session Server served. Two pure rules;
// the tab's proxy feeds them facts, opening HTTPS to a Server to read it
// (conduit-test-6zn97.25).

import type { IncomingHttpHeaders } from "node:http";
import { Effect, Ref, type Scope } from "effect";
import type { ServerKey } from "../../../provider/run-ledger/run-ledger-model.js";
import { listenerOn } from "../../persistence/Services/port-watcher.js";
import { DaemonConfigRefTag } from "./daemon-config-ref.js";
import {
	PageBrowser,
	type PageBrowserCrashed,
	type PageBrowserInstalling,
	type PageBrowserLease,
} from "./page-browser.js";
import type { PageBrowserUnavailable } from "./page-browser-install.js";
import type { ProxyDecision, ProxyPolicy } from "./public-proxy.js";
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
	return policy;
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
		return yield* browser.lease(yield* sessionProxyPolicy(sessionId));
	});
