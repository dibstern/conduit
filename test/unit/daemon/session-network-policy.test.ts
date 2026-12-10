// Isolated tests for the session network policy's per-connection decision
// (conduit-test-6zn97.4). Written before the decision.
//
// Ways the decision could fail, each covered below:
//  1. A stale ServerKey: the ledger lists the Server but its listener is gone
//     or no longer matches, and the decision still connects.
//  2. A reused port: another process took the port after the Server exited.
//     The shared live-Server read reports no live Server, same as 1.
//  3. A host name that resolves to loopback is treated as a Server host.
//     Only the literal names reach Servers; a name takes the public rules,
//     which resolve it and refuse a loopback answer.
//  4. IPv6 loopback forms: ::1 is a Server host, as the proxy hands it over
//     compressed; mapped or other spellings take the public rules.
//  5. Case: LOCALHOST misses the literal match and falls to the public rules.
//  6. Conduit's own ports: the daemon's HTTP port, or a listener in the
//     daemon's process (Preview Gate and page proxies), is connected to
//     because a session marked it or because nothing lists it.
//  7. Another session's Server is connected to, or refused with the wrong reason.
//  8. The decision connects to the host the tab named rather than the address
//     the live-Server read found.
//
// Ways the request rule could fail, each covered below:
//  9. A public page's subresource, iframe or WebSocket (dest other than
//     document, site cross-site) goes through.
// 10. A missing Sec-Fetch-Site or Sec-Fetch-Dest is read as allowed.
// 11. A top-level navigation or a session Server's own request is refused.
// 12. The initiator read runs when the headers already settle it, costing a
//     listener lookup per request, or its answer is ignored when they don't.
//
// Ways the policy over its reads could fail, each covered below:
// 13. A page no Server could serve (no URL, a non-http scheme, a public or
//     non-literal loopback host) reads as a session Server's page.
// 14. A Server's default port is misread (http 80, https 443, [::1]).
// 15. A public host reads the ledger or the listener, or is not Public.
// 16. The listener is read although a live Server answered, or not read
//     when none did, so conduit's own listener is not refused; or the owner
//     is read before the slow listener scan, so a refusal names a stale owner.
// 17. A Connect lacks the request check, so its plain HTTP goes unread.
// 18. A request on a connection whose Server stopped, or now answers on
//     another address, still goes (a reused port behind a keep-alive tunnel).
// 19. A navigation's Referer is ignored when it has no Origin, or the
//     Referer wins over the Origin.
//
// Ways the HTTPS request hook could fail, each covered below:
// 20. HTTP, WS or a public HTTPS URL is hooked, or HTTPS/WSS to a loopback
//     name is not.
// 21. A sub-frame navigation or a fetch counts as a top-level navigation.
// 22. A request with no frame (a service worker's) throws instead of being
//     checked with no page.
// 23. A refused request goes on, or goes unreported or without its host and
//     port; an allowed one is aborted.
// 24. A route or socket closed under the check rejects unhandled.

import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
	type ConnectionFacts,
	decideConnection,
	decideRequest,
	type SessionReads,
	secureLoopback,
	secureRequestHooks,
	sessionPolicy,
	sessionServerPort,
} from "../../../src/lib/domain/daemon/Services/session-network-policy.js";

const DAEMON_PID = 4242;
const server = { pid: 900, startedAt: 1_000, port: 5173 };
const facts = (over: Partial<ConnectionFacts> = {}): ConnectionFacts => ({
	sessionId: "ses_a",
	daemonPort: 2633,
	daemonPid: DAEMON_PID,
	owner: undefined,
	live: undefined,
	listenerPid: undefined,
	...over,
});
const live = facts({
	owner: "ses_a",
	live: { server, host: "127.0.0.1" },
});

describe("decideConnection", () => {
	it.each([
		"localhost",
		"127.0.0.1",
		"::1",
		"LocalHost",
	])("connects %s to this session's live Server at the address the read found (4, 5, 8)", (host) => {
		expect(
			decideConnection(
				{ host, port: 5173 },
				facts({ owner: "ses_a", live: { server, host: "::1" } }),
			),
		).toEqual({ _tag: "Connect", address: "::1" });
	});

	it.each([
		"example.com",
		"localtest.me",
		"127.0.0.2",
		"::ffff:127.0.0.1",
		"0:0:0:0:0:0:0:1",
		"169.254.169.254",
		"192.168.1.10",
	])("leaves %s to the public rules (3, 4)", (host) => {
		expect(decideConnection({ host, port: 5173 }, live)).toEqual({
			_tag: "Public",
		});
	});

	it("refuses this session's listed Server whose listener is gone or replaced (1, 2)", () => {
		expect(
			decideConnection(
				{ host: "localhost", port: 5173 },
				facts({ owner: "ses_a", listenerPid: 901 }),
			),
		).toEqual({ _tag: "Refuse", reason: "server-stopped" });
	});

	it("refuses another session's Server (7)", () => {
		expect(
			decideConnection(
				{ host: "127.0.0.1", port: 5173 },
				facts({ owner: "ses_b", listenerPid: server.pid }),
			),
		).toEqual({ _tag: "Refuse", reason: "other-session-server" });
	});

	it("refuses a loopback port no session lists", () => {
		expect(
			decideConnection(
				{ host: "localhost", port: 9999 },
				facts({ listenerPid: 77 }),
			),
		).toEqual({ _tag: "Refuse", reason: "not-session-server" });
	});

	it.each([
		[
			"the daemon's port, even listed live",
			{ host: "localhost", port: 2633 },
			facts({
				owner: "ses_a",
				live: { server: { ...server, port: 2633 }, host: "127.0.0.1" },
			}),
		],
		[
			"a listed Server in the daemon's process",
			{ host: "localhost", port: 5173 },
			facts({
				owner: "ses_a",
				live: { server: { ...server, pid: DAEMON_PID }, host: "127.0.0.1" },
			}),
		],
		[
			"an unlisted listener in the daemon's process",
			{ host: "::1", port: 61000 },
			facts({ listenerPid: DAEMON_PID }),
		],
	] as const)("refuses %s as conduit's own (6)", (_, target, given) => {
		expect(decideConnection(target, given)).toEqual({
			_tag: "Refuse",
			reason: "conduit-port",
		});
	});
});

describe("decideRequest", () => {
	/** The rule's answer, and whether it read the initiator. */
	const decide = (
		request: { dest?: string; site?: string },
		initiatorIsSessionServer: boolean,
	) => {
		let read = false;
		const reason = Effect.runSync(
			decideRequest(
				{ dest: request.dest, site: request.site },
				Effect.sync(() => {
					read = true;
					return initiatorIsSessionServer;
				}),
			),
		);
		return { reason, read };
	};

	it.each([
		[
			"a top-level navigation from a public page",
			{ dest: "document", site: "cross-site" },
		],
		["a navigation the Driver typed", { dest: "document", site: "none" }],
		["the Server's own fetch", { dest: "empty", site: "same-origin" }],
		[
			"another session-Server port's WebSocket",
			{ dest: "websocket", site: "same-site" },
		],
	] as const)("allows %s without reading the initiator (11, 12)", (_, request) => {
		expect(decide(request, false)).toEqual({ reason: undefined, read: false });
	});

	it.each([
		["a public page's fetch", { dest: "empty", site: "cross-site" }],
		["a public page's iframe", { dest: "iframe", site: "cross-site" }],
		["a public page's WebSocket", { dest: "websocket", site: "cross-site" }],
		["a request without Sec-Fetch headers", {}],
		["a request with only Sec-Fetch-Dest: iframe", { dest: "iframe" }],
	] as const)("refuses %s from a public initiator (9, 10)", (_, request) => {
		expect(decide(request, false)).toEqual({
			reason: "public-initiator",
			read: true,
		});
	});

	it("allows a cross-site request whose initiator is a session Server (12)", () => {
		expect(decide({ dest: "empty", site: "cross-site" }, true)).toEqual({
			reason: undefined,
			read: true,
		});
	});
});

describe("sessionServerPort", () => {
	it.each([
		["no URL", undefined],
		["an unparsable URL", "not a url"],
		["about:blank", "about:blank"],
		["a file", "file:///etc/hosts"],
		["a public page", "https://example.com/"],
		["a non-literal loopback", "http://127.0.0.2:5173/"],
	])("reads %s as no session Server's page (13)", (_, url) => {
		expect(sessionServerPort(url)).toBeUndefined();
	});

	it.each([
		["http://localhost:5173/a", 5173],
		["http://127.0.0.1/", 80],
		["https://LOCALHOST/", 443],
		["https://[::1]:8443/", 8443],
	])("reads %s as port %i (14)", (url, port) => {
		expect(sessionServerPort(url)).toBe(port);
	});
});

describe("sessionPolicy", () => {
	const key = { pid: 900, startedAt: 1_000, port: 5173 };
	/** Reads where `live` maps a port to its Server's address; records each read. */
	const policyOver = (live: Map<number, string>, listener?: number) => {
		const read: string[] = [];
		const reads: SessionReads = {
			live: (port) =>
				Effect.sync(() => {
					read.push(`live ${port}`);
					const host = live.get(port);
					return host === undefined
						? undefined
						: { server: { ...key, port }, host };
				}),
			listenerPid: (port) =>
				Effect.sync(() => {
					read.push(`listener ${port}`);
					return listener;
				}),
			owner: (port) => (live.has(port) ? "ses_a" : undefined),
			daemonPort: Effect.succeed(2633),
			daemonPid: DAEMON_PID,
		};
		return { read, ...sessionPolicy("ses_a", reads) };
	};

	it("leaves a public host to the public rules without reading anything (15)", () => {
		const { policy, read } = policyOver(new Map());
		expect(Effect.runSync(policy({ host: "example.com", port: 443 }))).toEqual({
			_tag: "Public",
		});
		expect(read).toEqual([]);
	});

	it("refuses conduit's own listener on an unlisted port, read only then (16)", () => {
		const { policy, read } = policyOver(new Map(), DAEMON_PID);
		expect(Effect.runSync(policy({ host: "localhost", port: 9000 }))).toEqual({
			_tag: "Refuse",
			reason: "conduit-port",
		});
		expect(read).toEqual(["live 9000", "listener 9000"]);
	});

	it("connects a live Server with a check on each request (16, 17, 18)", () => {
		const live = new Map([[5173, "127.0.0.1"]]);
		const { policy, read } = policyOver(live);
		const decision = Effect.runSync(policy({ host: "localhost", port: 5173 }));
		expect(read).toEqual(["live 5173"]);
		if (decision._tag !== "Connect" || decision.requests === undefined)
			throw new Error(`expected a checked Connect, got ${decision._tag}`);
		const { requests } = decision;
		const navigation = { "sec-fetch-dest": "document" };
		expect(Effect.runSync(requests(navigation))).toBeUndefined();
		live.set(5173, "::1");
		expect(Effect.runSync(requests(navigation))).toBe("server-stopped");
		live.delete(5173);
		expect(Effect.runSync(requests(navigation))).toBe("server-stopped");
	});

	it.each([
		[
			"an Origin that is a live Server",
			{ origin: "http://localhost:5173" },
			undefined,
		],
		[
			"a Referer that is a live Server",
			{ referer: "http://127.0.0.1:5173/p" },
			undefined,
		],
		["a public Origin", { origin: "https://example.com" }, "public-initiator"],
		[
			"a public Origin over a Server's Referer",
			{ origin: "https://example.com", referer: "http://localhost:5173/" },
			"public-initiator",
		],
		[
			"an Origin on a port no Server holds",
			{ origin: "http://localhost:9000" },
			"public-initiator",
		],
		["no initiator", {}, "public-initiator"],
	] as const)("answers a cross-site request from %s (19)", (_, initiator, reason) => {
		const { policy } = policyOver(new Map([[5173, "127.0.0.1"]]));
		const decision = Effect.runSync(policy({ host: "127.0.0.1", port: 5173 }));
		if (decision._tag !== "Connect" || decision.requests === undefined)
			throw new Error(`expected a checked Connect, got ${decision._tag}`);
		expect(
			Effect.runSync(
				decision.requests({ "sec-fetch-site": "cross-site", ...initiator }),
			),
		).toBe(reason);
	});

	it("reads the owner after the listener scan (16)", () => {
		const owners = new Map<number, string>();
		const { policy } = sessionPolicy("ses_a", {
			live: () => Effect.succeed(undefined),
			listenerPid: (port) =>
				Effect.sync(() => {
					owners.set(port, "ses_b");
					return 77;
				}),
			owner: (port) => owners.get(port),
			daemonPort: Effect.succeed(2633),
			daemonPid: DAEMON_PID,
		});
		expect(Effect.runSync(policy({ host: "localhost", port: 3000 }))).toEqual({
			_tag: "Refuse",
			reason: "other-session-server",
		});
	});

	it("passes a refusal through without a request check", () => {
		const { policy } = policyOver(new Map());
		expect(Effect.runSync(policy({ host: "::1", port: 9000 }))).toEqual({
			_tag: "Refuse",
			reason: "not-session-server",
		});
	});
});

describe("secureLoopback", () => {
	it.each([
		["https://localhost:5173/", true],
		["wss://[::1]:5173/", true],
		["http://localhost:5173/", false],
		["ws://127.0.0.1:5173/", false],
		["https://example.com/", false],
	])("hooks %s: %s (20)", (url, hooked) => {
		expect(secureLoopback(new URL(url))).toBe(hooked);
	});
});

describe("secureRequestHooks", () => {
	type Check = Parameters<typeof secureRequestHooks>[0];
	/** Hooks whose check refuses a request unless `allow` passes it; records checks, reports and outcomes. */
	const hooksOver = (allow: (request: Parameters<Check>[0]) => boolean) => {
		const checked: Parameters<Check>[0][] = [];
		const reported: unknown[] = [];
		const outcomes: string[] = [];
		const hooks = secureRequestHooks(
			async (request) => {
				checked.push(request);
				return allow(request) ? undefined : "public-initiator";
			},
			(refusal) => reported.push(refusal),
		);
		const route = (closed = false) => ({
			fallback: async () => {
				if (closed) throw new Error("route closed");
				outcomes.push("fallback");
			},
			abort: async (code?: string) => {
				if (closed) throw new Error("route closed");
				outcomes.push(`abort ${code}`);
			},
		});
		return { hooks, checked, reported, outcomes, route };
	};
	const page = { mainFrame: () => ({ url: () => "https://example.com/" }) };
	const request = (
		over: {
			url?: string;
			navigation?: boolean;
			parent?: unknown;
			frameless?: boolean;
		} = {},
	) => ({
		url: () => over.url ?? "https://localhost/api",
		isNavigationRequest: () => over.navigation ?? false,
		frame: () => {
			if (over.frameless) throw new Error("service worker");
			return { parentFrame: () => over.parent ?? null, page: () => page };
		},
	});

	it("passes a top-level navigation and refuses a sub-frame's (21, 23)", async () => {
		const { hooks, checked, reported, outcomes, route } = hooksOver(
			(request) => request.dest === "document",
		);
		await hooks.request(route(), request({ navigation: true }));
		await hooks.request(
			route(),
			request({
				url: "https://127.0.0.1:8443/f",
				navigation: true,
				parent: page,
			}),
		);
		expect(checked).toEqual([
			{ dest: "document", pageUrl: "https://example.com/" },
			{ dest: undefined, pageUrl: "https://example.com/" },
		]);
		expect(outcomes).toEqual(["fallback", "abort blockedbyclient"]);
		expect(reported).toEqual([
			{ host: "127.0.0.1", port: 8443, reason: "public-initiator" },
		]);
	});

	it("checks a request with no frame with no page, and reports its default port (22, 23)", async () => {
		const { hooks, checked, reported, outcomes, route } = hooksOver(
			() => false,
		);
		await hooks.request(route(), request({ frameless: true }));
		expect(checked).toEqual([{ dest: undefined, pageUrl: undefined }]);
		expect(outcomes).toEqual(["abort blockedbyclient"]);
		expect(reported).toEqual([
			{ host: "localhost", port: 443, reason: "public-initiator" },
		]);
	});

	it("settles when the route closed under the check (24)", async () => {
		const { hooks, route } = hooksOver(() => true);
		await expect(
			hooks.request(route(true), request()),
		).resolves.toBeUndefined();
	});

	it("connects an allowed WebSocket and closes a refused one (23, 24)", async () => {
		const outcomes: string[] = [];
		const socket = (url: string, closed = false) => ({
			url: () => url,
			connectToServer: () => {
				outcomes.push(`connect ${url}`);
			},
			close: async () => {
				if (closed) throw new Error("socket closed");
				outcomes.push(`close ${url}`);
			},
		});
		const { hooks, checked, reported } = hooksOver(
			(request) => request.pageUrl === "https://localhost:5173/",
		);
		const served = {
			mainFrame: () => ({ url: () => "https://localhost:5173/" }),
		};
		await hooks.webSocket(served)(socket("wss://localhost:5173/ws"));
		await hooks.webSocket(page)(socket("wss://[::1]:5173/ws"));
		await expect(
			hooks.webSocket(page)(socket("wss://localhost:5173/x", true)),
		).resolves.toBeUndefined();
		expect(checked.map(({ dest }) => dest)).toEqual([
			undefined,
			undefined,
			undefined,
		]);
		expect(outcomes).toEqual([
			"connect wss://localhost:5173/ws",
			"close wss://[::1]:5173/ws",
		]);
		expect(reported).toEqual([
			{ host: "::1", port: 5173, reason: "public-initiator" },
			{ host: "localhost", port: 5173, reason: "public-initiator" },
		]);
	});
});
