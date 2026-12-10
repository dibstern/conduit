// What a Browser Tab may reach (conduit-test-6zn97.4): the public internet,
// and this session's own live Servers by a literal loopback host. One pure
// decision; the tab's proxy listener feeds it the Run Ledger and listener facts.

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
	| "not-session-server";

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

/**
 * The proxy adapter: reads the Run Ledger and the port's listener for a
 * loopback connection, the only kind whose decision reads them, and asks the decision.
 */
const sessionProxyPolicy = (sessionId: string) =>
	Effect.gen(function* () {
		const activity = yield* SessionActivityTag;
		const subprocess = yield* Subprocess;
		const config = yield* DaemonConfigRefTag;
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
				return decideConnection(target, {
					sessionId,
					daemonPort: (yield* Ref.get(config)).port,
					daemonPid: process.pid,
					owner: activity.background.ports().get(target.port),
					live,
					listenerPid: listener?.server.pid,
				});
			}).pipe(Effect.provideService(Subprocess, subprocess));
		return policy;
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
