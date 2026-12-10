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

import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
	type ConnectionFacts,
	decideConnection,
	decideRequest,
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
