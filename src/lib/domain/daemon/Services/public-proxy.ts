// Per-launch public-only SOCKS5 proxy (conduit-test-1h0n3.4). Every Page
// Browser launch gets one, so a page can reach the public internet and
// nothing on the host or its networks. Every tab lease gets its own, whose
// caller's policy decides each connection (conduit-test-6zn97.2).
//
// Ported from t3code's apps/server/src/htmlRender/publicProxy.ts:
//
// MIT License
//
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
import { promises as dns, type LookupAddress } from "node:dns";
import {
	createServer as createHttpServer,
	request as httpRequest,
	type IncomingHttpHeaders,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import {
	connect,
	createServer,
	isIP,
	type LookupFunction,
	type Server,
	type Socket,
	SocketAddress,
} from "node:net";
import { networkInterfaces } from "node:os";
import {
	createSecureContext,
	TLSSocket,
	connect as tlsConnect,
} from "node:tls";
import { Effect, FiberSet, Match, PubSub, type Scope } from "effect";
import {
	PAGE_PROXY_MAX_EARLY_BYTES,
	PAGE_PROXY_MAX_KNOWN_REFUSALS,
	PAGE_PROXY_MAX_PINNED_HOSTS,
	PAGE_PROXY_MAX_QUEUED_REFUSALS,
} from "../../../contracts/page-constants.js";
import {
	type AddressRefusalReason,
	classifyAddress,
	type Ipv4Embedding,
} from "./public-address.js";

export type HostLookup = (
	host: string,
) => Promise<ReadonlyArray<LookupAddress>>;

export type PublicProxyRefusalReason =
	| AddressRefusalReason
	| "dns-failed"
	| "unsupported-request";

export type PublicProxyRefusal<
	Reason extends string = PublicProxyRefusalReason,
> = {
	readonly host: string;
	readonly port: number;
	readonly reason: Reason;
	/** The resolved address that was refused, for address refusals. */
	readonly address?: string;
	readonly via?: Ipv4Embedding;
};

type Endpoint = { readonly host: string; readonly port: number };

/** The newest decision per endpoint, for the newest refused endpoints. */
const newestRefusals = <Refusal>() => {
	const refused = new Map<string, Refusal>();
	const keyOf = ({ host, port }: Endpoint) => `${host}:${port}`;
	return {
		allow: (endpoint: Endpoint) => refused.delete(keyOf(endpoint)),
		refuse: (endpoint: Endpoint, refusal: Refusal) => {
			refused.delete(keyOf(endpoint));
			refused.set(keyOf(endpoint), refusal);
			for (const oldest of refused.keys()) {
				if (refused.size <= PAGE_PROXY_MAX_KNOWN_REFUSALS) return;
				refused.delete(oldest);
			}
		},
		of: (endpoint: Endpoint) => refused.get(keyOf(endpoint)),
	};
};

export type PublicProxy<Reason extends string = PublicProxyRefusalReason> = {
	readonly port: number;
	/** Refusals from the moment of subscribing, each with its named reason. */
	readonly refusals: Effect.Effect<
		PubSub.Subscription<PublicProxyRefusal<Reason>>,
		never,
		Scope.Scope
	>;
	/**
	 * Why the newest connection to an endpoint was refused; undefined if it was
	 * let through. Set before the browser hears of it, so the reason is there
	 * once a load fails.
	 */
	readonly refusalOf: (
		endpoint: Endpoint,
	) => PublicProxyRefusal<Reason> | undefined;
};

/**
 * A policy's answer for one connection: the public rules, an address the
 * policy vouches for (connected to as is), or a refusal with its reason.
 */
export type ProxyDecision<Reason extends string> =
	| { readonly _tag: "Public" }
	| {
			readonly _tag: "Connect";
			readonly address: string;
			/**
			 * When set, every HTTP/1.1 request and WebSocket upgrade on the
			 * connection is asked once connected and before a byte is sent, and a
			 * reason refuses that request alone.
			 * TLS is opened with the proxy's certificate and read the same way.
			 */
			readonly requests?: RequestCheck<Reason> | undefined;
	  }
	| { readonly _tag: "Refuse"; readonly reason: Reason };

export type RequestCheck<Reason extends string> = (
	headers: IncomingHttpHeaders,
) => Effect.Effect<Reason | undefined>;

/** Decides each connection from the host and port the page asked for. */
export type ProxyPolicy<Reason extends string> = (target: {
	readonly host: string;
	readonly port: number;
}) => Effect.Effect<ProxyDecision<Reason>>;

// SOCKS5 replies (RFC 1928 section 6).
const REPLY = {
	succeeded: 0,
	notAllowedByRuleset: 2,
	hostUnreachable: 4,
	connectionRefused: 5,
	commandNotSupported: 7,
} as const;

/** A TLS record's first byte: a handshake. */
const TLS_HANDSHAKE = 0x16;

/** Per connection, so the proxy forwards them only by what it reads. */
const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

const endToEnd = (raw: ReadonlyArray<string>) =>
	raw.flatMap((value, index) =>
		index % 2 === 0 && !HOP_BY_HOP.has(value.toLowerCase())
			? [value, raw[index + 1] ?? ""]
			: [],
	);

const reply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);

const answer = (client: Socket, code: number) => {
	if (!client.destroyed) client.end(reply(code), () => client.destroy());
};

type SocksRequest = {
	readonly command: number;
	readonly host: string;
	readonly port: number;
	readonly rest: Buffer;
};

/** "short" until the whole request is in; undefined when it is malformed. */
const readRequest = (data: Buffer): SocksRequest | "short" | undefined => {
	if (data.length < 5) return "short";
	if (data[0] !== 5 || data[2] !== 0) return undefined;
	const type = data[3];
	const nameLength = data[4] ?? 0;
	const end =
		type === 1 ? 10 : type === 3 ? 7 + nameLength : type === 4 ? 22 : -1;
	if (end === -1) return undefined;
	if (data.length < end) return "short";
	const host =
		type === 1
			? [...data.subarray(4, 8)].join(".")
			: type === 3
				? data.subarray(5, 5 + nameLength).toString("latin1")
				: // Compressed, so a refusal names ::1 rather than 0:0:0:0:0:0:0:1.
					new SocketAddress({
						address: Array.from({ length: 8 }, (_, index) =>
							data.readUInt16BE(4 + index * 2).toString(16),
						).join(":"),
						family: "ipv6",
					}).address;
	return {
		command: data[1] ?? 0,
		host,
		port: data.readUInt16BE(end - 2),
		rest: data.subarray(end),
	};
};

/** Answers `connect`'s lookup with the checked addresses alone. */
const checkedLookup =
	(
		first: LookupAddress,
		addresses: ReadonlyArray<LookupAddress>,
	): LookupFunction =>
	(_host, options, callback) =>
		options.all
			? callback(null, [...addresses])
			: callback(null, first.address, first.family);

/** Joins the browser to the first of `addresses` that answers, then answers the SOCKS request. */
const forward = (
	client: Socket,
	target: Target,
	addresses: ReadonlyArray<LookupAddress>,
	early: ReadonlyArray<Buffer>,
	track: (socket: Socket) => Socket,
) => {
	const [first] = addresses;
	if (first === undefined) return;
	client.pause();
	let connected = false;
	// Every checked address is tried, so a broken IPv6 route cannot block IPv4.
	const upstream = track(
		connect({
			host: target.host,
			port: target.port,
			autoSelectFamily: true,
			lookup: checkedLookup(first, addresses),
		}),
	);
	upstream.once("connect", () => {
		connected = true;
		client.write(reply(REPLY.succeeded));
		for (const chunk of early) upstream.write(chunk);
		upstream.pipe(client);
		client.pipe(upstream);
	});
	upstream.once("error", (error) => {
		if (connected) return;
		const refused = "code" in error && error.code === "ECONNREFUSED";
		answer(client, refused ? REPLY.connectionRefused : REPLY.hostUnreachable);
	});
	upstream.on("close", () => {
		if (connected) client.destroy();
	});
	client.on("close", () => upstream.destroy());
};

type Target = { readonly host: string; readonly port: number };

/**
 * Connects to `target` for `browser` and sends nothing; undefined when it
 * cannot. Whoever listens as it connects has the connection, so a check made
 * after it, not before, says who that is. It closes with `browser`.
 */
export const dial = (target: Target, browser: Socket) =>
	new Promise<Socket | undefined>((resolve) => {
		const socket = connect({ host: target.host, port: target.port });
		const left = () => socket.destroy();
		browser.once("close", left);
		socket.on("error", () => socket.destroy());
		socket.once("connect", () => resolve(socket));
		socket.once("close", () => {
			browser.off("close", left);
			resolve(undefined);
		});
		if (browser.destroyed) left();
	});

/**
 * The connection to the Server, over TLS when the browser's side is. The
 * Server's own certificate goes unchecked: the policy already named who holds
 * the port, by its ServerKey, and a dev server's is often self-signed.
 */
const likeBrowser = (
	browser: Socket,
	upstream: Socket,
	track: (socket: Socket) => Socket,
) =>
	browser instanceof TLSSocket
		? track(
				tlsConnect({
					socket: upstream,
					ALPNProtocols: ["http/1.1"],
					rejectUnauthorized: false,
				}),
			)
		: upstream;

/** Sends `first` to `upstream`, and joins the two sockets until either closes. */
const splice = (
	socket: Socket,
	upstream: Socket,
	first: ReadonlyArray<string | Buffer>,
) => {
	for (const chunk of first) upstream.write(chunk);
	upstream.pipe(socket);
	socket.pipe(upstream);
	upstream.on("close", () => socket.destroy());
	socket.on("close", () => upstream.destroy());
};

/** An upgrade request's head as the browser sent it, for the Server to answer. */
const upgradeHead = (request: IncomingMessage) => {
	const lines = [`${request.method} ${request.url} HTTP/1.1`];
	for (let index = 0; index < request.rawHeaders.length; index += 2)
		lines.push(
			`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}`,
		);
	return `${lines.join("\r\n")}\r\n\r\n`;
};

/** One checked request on its own connection to the Server, and its answer back. */
const relay = (
	connection: Socket,
	request: IncomingMessage,
	response: ServerResponse,
) => {
	const upstream = httpRequest(
		{
			createConnection: () => connection,
			method: request.method,
			path: request.url,
			headers: endToEnd(request.rawHeaders),
		},
		(answer) => {
			response.writeHead(
				answer.statusCode ?? 502,
				answer.statusMessage,
				endToEnd(answer.rawHeaders),
			);
			// A Server that stops mid-body ends the browser's response too.
			answer.on("error", () => response.destroy());
			answer.pipe(response);
		},
	);
	response.on("close", () => upstream.destroy());
	upstream.on("error", () => {
		if (response.headersSent) response.destroy();
		else response.writeHead(502).end();
	});
	request.pipe(upstream);
};

interface Inspection<Reason> {
	readonly check: (headers: IncomingHttpHeaders) => Promise<Reason | undefined>;
	readonly report: (reason: Reason) => void;
	readonly track: (socket: Socket) => Socket;
}

/**
 * The Server's connection for one request, "refused" by the check, or
 * undefined when none could be made. It connects before the check reads who
 * holds the port, so a process that takes the port around the check gets at
 * most an empty connection.
 */
const admit = async <Reason>(
	{ socket: browser, headers }: IncomingMessage,
	target: Target,
	{ check, report, track }: Inspection<Reason>,
) => {
	const upstream = await dial(target, browser);
	let vouched = false;
	try {
		const reason = await check(headers);
		if (reason !== undefined) {
			report(reason);
			return "refused";
		}
		vouched = true;
	} finally {
		if (!vouched) upstream?.destroy();
	}
	return upstream === undefined || upstream.destroyed
		? undefined
		: likeBrowser(browser, upstream, track);
};

/**
 * A vouched connection whose requests `check` reads, each answered by the
 * Server over its own upstream connection, or 403 with its reason reported.
 * It answers the SOCKS request at once. TLS is opened with `certificate`,
 * so its requests are read the same way, or closed without one.
 */
const inspect = <Reason>(
	client: Socket,
	target: Target,
	early: ReadonlyArray<Buffer>,
	inspection: Inspection<Reason>,
	certificate: { readonly key: string; readonly cert: string } | undefined,
) => {
	client.write(reply(REPLY.succeeded));
	const http = createHttpServer((request, response) => {
		admit(request, target, inspection).then(
			(upstream) => {
				if (upstream === undefined) response.writeHead(502).end();
				else if (upstream === "refused")
					response
						.writeHead(403, { "content-type": "text/plain" })
						.end("conduit refused this request\n");
				else relay(upstream, request, response);
			},
			() => response.destroy(),
		);
	});
	http.on(
		"upgrade",
		(request: IncomingMessage, socket: Socket, head: Buffer) => {
			socket.pause();
			admit(request, target, inspection).then(
				(upstream) => {
					if (socket.destroyed) return;
					if (upstream === undefined) socket.destroy();
					else if (upstream === "refused")
						socket.end(
							"HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
						);
					else splice(socket, upstream, [upgradeHead(request), head]);
				},
				() => socket.destroy(),
			);
		},
	);
	http.on("clientError", (_error, socket) => socket.destroy());
	const begin = (head: Buffer) => {
		client.pause();
		client.unshift(head);
		if (head[0] !== TLS_HANDSHAKE) {
			http.emit("connection", client);
			client.resume();
		} else if (certificate === undefined) client.destroy();
		// The TLS socket reads the handshake unshifted above.
		else
			http.emit(
				"connection",
				inspection.track(
					new TLSSocket(client, {
						isServer: true,
						secureContext: createSecureContext(certificate),
					}),
				),
			);
	};
	const held = Buffer.concat(early);
	if (held.length > 0) begin(held);
	else client.once("data", begin);
};

const systemLookup: HostLookup = (host) =>
	dns.lookup(host, { all: true, order: "verbatim" });

const hostAddresses = () =>
	Object.values(networkInterfaces()).flatMap((entries) =>
		(entries ?? []).map((entry) => entry.address),
	);

/**
 * Starts a SOCKS5 proxy on 127.0.0.1 that only CONNECTs to public addresses.
 * Each host name is resolved once and pinned for the proxy's life, and the
 * proxy connects only to the addresses it checked, so a name cannot answer
 * public for the check and private for the connection. A `policy` decides
 * each connection first; without one, every connection takes the public
 * rules. A vouched connection whose requests the policy reads opens TLS
 * with `certificate`, or closes without one. Closing the scope closes every
 * connection.
 */
export const publicProxy = <Reason extends string = never>({
	lookup = systemLookup,
	ownAddresses = hostAddresses,
	policy = () => Effect.succeed({ _tag: "Public" }),
	certificate,
}: {
	readonly lookup?: HostLookup;
	readonly ownAddresses?: () => ReadonlyArray<string>;
	readonly policy?: ProxyPolicy<Reason>;
	readonly certificate?:
		| { readonly key: string; readonly cert: string }
		| undefined;
} = {}): Effect.Effect<
	PublicProxy<PublicProxyRefusalReason | Reason>,
	Error,
	Scope.Scope
> =>
	Effect.gen(function* () {
		type Refusal = Omit<
			PublicProxyRefusal<PublicProxyRefusalReason | Reason>,
			"host" | "port"
		>;
		/**
		 * `host` is what to connect to. Node skips `lookup` for an IP literal, so
		 * a vouched address is the host itself, never the one the page asked for.
		 */
		type Route =
			| {
					readonly host: string;
					readonly addresses: ReadonlyArray<LookupAddress>;
					readonly requests?: RequestCheck<Reason> | undefined;
			  }
			| { readonly code: number; readonly refusal: Refusal };
		const refusals = yield* Effect.acquireRelease(
			PubSub.dropping<PublicProxyRefusal<PublicProxyRefusalReason | Reason>>(
				PAGE_PROXY_MAX_QUEUED_REFUSALS,
			),
			PubSub.shutdown,
		);
		const newest =
			newestRefusals<PublicProxyRefusal<PublicProxyRefusalReason | Reason>>();
		const decide = yield* FiberSet.makeRuntimePromise();
		const pins = new Map<string, Promise<ReadonlyArray<LookupAddress>>>();

		const resolve = (host: string): Promise<ReadonlyArray<LookupAddress>> => {
			const family = isIP(host);
			if (family !== 0) return Promise.resolve([{ address: host, family }]);
			const key = host.toLowerCase();
			const pinned = pins.get(key);
			if (pinned !== undefined) return pinned;
			if (pins.size >= PAGE_PROXY_MAX_PINNED_HOSTS) {
				const [oldest] = pins.keys();
				if (oldest !== undefined) pins.delete(oldest);
			}
			const resolution = Promise.resolve()
				.then(() => lookup(host))
				.then((addresses) => {
					if (addresses.length === 0) throw new Error(`${host} has no address`);
					return addresses;
				});
			pins.set(key, resolution);
			// A failed lookup is not pinned, so a later request can try again.
			resolution.catch(() => {
				if (pins.get(key) === resolution) pins.delete(key);
			});
			return resolution;
		};

		const sockets = new Set<Socket>();
		const track = (socket: Socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			socket.on("error", () => socket.destroy());
			return socket;
		};

		/** The public rules: every address the host resolves to must be public. */
		const publicRoute = (host: string): Promise<Route> =>
			resolve(host).then(
				(addresses) => {
					const own = ownAddresses();
					for (const { address } of addresses) {
						const verdict = classifyAddress(address, own);
						if (verdict.allowed) continue;
						const { allowed: _, ...why } = verdict;
						return {
							code: REPLY.notAllowedByRuleset,
							refusal: { ...why, address },
						};
					}
					return { host, addresses };
				},
				() => ({
					code: REPLY.hostUnreachable,
					refusal: { reason: "dns-failed" },
				}),
			);

		const route = (host: string, port: number): Promise<Route> =>
			decide(policy({ host, port })).then((decision): Promise<Route> | Route =>
				Match.valueTags(decision, {
					Public: () => publicRoute(host),
					Connect: ({ address, requests }) => ({
						host: address,
						addresses: [{ address, family: isIP(address) }],
						requests,
					}),
					Refuse: ({ reason }) => ({
						code: REPLY.notAllowedByRuleset,
						refusal: { reason },
					}),
				}),
			);

		const handle = (client: Socket, request: SocksRequest) => {
			const { host, port } = request;
			const report = (refusal: Refusal) =>
				PubSub.publishUnsafe(refusals, { host, port, ...refusal });
			const refuse = (code: number, refusal: Refusal) => {
				report(refusal);
				answer(client, code);
			};
			if (request.command !== 1 || port === 0) {
				return refuse(REPLY.commandNotSupported, {
					reason: "unsupported-request",
				});
			}
			const early = [request.rest];
			let earlyBytes = request.rest.length;
			const holdEarly = (chunk: Buffer) => {
				earlyBytes += chunk.length;
				if (earlyBytes > PAGE_PROXY_MAX_EARLY_BYTES) client.destroy();
				else early.push(chunk);
			};
			client.on("data", holdEarly);
			void route(host, port).then(
				(next) => {
					client.off("data", holdEarly);
					if ("refusal" in next) {
						newest.refuse(request, { host, port, ...next.refusal });
						return refuse(next.code, next.refusal);
					}
					newest.allow(request);
					if (client.destroyed) return;
					const target = { host: next.host, port };
					const { requests } = next;
					if (requests === undefined)
						forward(client, target, next.addresses, early, track);
					else
						inspect(
							client,
							target,
							early,
							{
								check: (headers) => decide(requests(headers)),
								report: (reason) => report({ reason }),
								track,
							},
							certificate,
						);
				},
				// The policy was interrupted: the proxy is closing.
				() => client.destroy(),
			);
		};

		const greetAndRead = (client: Socket) => {
			track(client);
			let data = Buffer.alloc(0);
			let greeted = false;
			const onData = (chunk: Buffer) => {
				data = Buffer.concat([data, chunk]);
				if (!greeted) {
					const methods = data[1];
					if (methods === undefined || data.length < 2 + methods) return;
					// Only "no authentication" is offered; the port is loopback-only.
					if (data[0] !== 5 || !data.subarray(2, 2 + methods).includes(0)) {
						client.end(Buffer.from([5, 0xff]));
						return;
					}
					data = data.subarray(2 + methods);
					greeted = true;
					client.write(Buffer.from([5, 0]));
				}
				const request = readRequest(data);
				if (request === "short") return;
				client.off("data", onData);
				if (request === undefined) answer(client, REPLY.commandNotSupported);
				else handle(client, request);
			};
			client.on("data", onData);
		};

		const port = yield* Effect.acquireRelease(
			Effect.callback<
				{ readonly server: Server; readonly port: number },
				Error
			>((resume) => {
				const server = createServer(greetAndRead);
				let listening = false;
				server.on("error", (error) => {
					if (!listening) resume(Effect.fail(error));
				});
				server.listen(0, "127.0.0.1", () => {
					listening = true;
					const address = server.address();
					if (typeof address === "object" && address !== null) {
						resume(Effect.succeed({ server, port: address.port }));
						return;
					}
					server.close();
					resume(Effect.fail(new Error("public proxy has no TCP port")));
				});
			}),
			({ server }) =>
				Effect.callback<void>((resume) => {
					for (const socket of sockets) socket.destroy();
					server.close(() => resume(Effect.void));
				}),
		).pipe(Effect.map(({ port }) => port));

		return {
			port,
			refusals: PubSub.subscribe(refusals),
			refusalOf: newest.of,
		};
	});
